import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ConcurrencyModelAdapter,
  ModelRequestError,
  OpenAIAdapter,
  ProviderCooldownGate,
} from '../../../src/adapters/llm/index.js';
import type { ModelAdapter, ModelRequest, ModelResponse } from '../../../src/core/types/index.js';

const okResponse = (text = 'ok'): ModelResponse => ({
  message: { role: 'assistant', content: text },
  usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
});

const req = (model: string, extra: Partial<ModelRequest> = {}): ModelRequest => ({
  model,
  messages: [{ role: 'user', content: 'hi' }],
  capabilities: [],
  ...extra,
});

test('ConcurrencyModelAdapter enforces global FIFO queue, hot-reloads limit, and cancels queued waiters cleanly', async () => {
  let inflight = 0;
  let peakInflight = 0;
  const started: string[] = [];
  const gates: Array<() => void> = [];

  const inner: ModelAdapter = {
    contextWindowTokens: m => (m === 'm1' ? 128_000 : undefined),
    outputReserveTokens: m => (m === 'm1' ? 4096 : undefined),
    async complete(r) {
      inflight++;
      peakInflight = Math.max(peakInflight, inflight);
      const label = r.messages[0]?.content ?? r.model;
      started.push(label);
      await new Promise<void>(resolve => { gates.push(resolve); });
      inflight--;
      return okResponse(label);
    },
  };

  const adapter = new ConcurrencyModelAdapter(inner, { maxConcurrent: 2 });
  assert.equal(adapter.contextWindowTokens('m1'), 128_000);
  assert.equal(adapter.outputReserveTokens('m1'), 4096);

  const queuedLabels: Array<{ label: string; position: number }> = [];
  const acquiredLabels: string[] = [];
  const fire = (label: string, signal?: AbortSignal) => adapter.complete(req('m1', {
    messages: [{ role: 'user', content: label }],
    signal,
    onQueued: info => queuedLabels.push({ label, position: info.position }),
    onAcquired: () => acquiredLabels.push(label),
  }));

  const p1 = fire('r1');
  const p2 = fire('r2');
  const ac3 = new AbortController();
  const p3 = fire('r3-cancel', ac3.signal);
  const p4 = fire('r4');
  const p5 = fire('r5');

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(peakInflight, 2);
  assert.deepEqual(started, ['r1', 'r2']);
  assert.deepEqual(queuedLabels, [
    { label: 'r3-cancel', position: 1 },
    { label: 'r4', position: 2 },
    { label: 'r5', position: 3 },
  ]);

  // Cancel queued r3 before it acquires a slot — must reject immediately without leaking slots
  ac3.abort(new Error('cancelled-waiter'));
  await assert.rejects(p3, /cancelled-waiter/);

  // Hot-raise limit from 2 -> 4 immediately drains r4 and r5 in FIFO order
  adapter.setMaxConcurrent(4);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['r1', 'r2', 'r4', 'r5']);
  assert.deepEqual(acquiredLabels, ['r4', 'r5']);

  while (gates.length) gates.shift()!();
  const results = await Promise.all([p1, p2, p4, p5]);
  assert.deepEqual(results.map(r => r.message.content), ['r1', 'r2', 'r4', 'r5']);
  assert.equal(adapter.getQueue().getActive(), 0);
  assert.equal(adapter.getQueue().getPending(), 0);
});

test('a failing queue notification cannot claim a slot after the request has rejected', async () => {
  const adapter = new ConcurrencyModelAdapter({ complete: async () => okResponse() }, { maxConcurrent: 1 });
  const queue = adapter.getQueue();
  const release = await queue.acquire();
  const failure = new Error('queue listener failed');
  await assert.rejects(adapter.complete(req('m', {
    signal: new AbortController().signal,
    onQueued: () => { throw failure; },
  })), error => error === failure);
  assert.equal(queue.getPending(), 0);
  release();
  assert.equal(queue.getActive(), 0);
  assert.equal((await adapter.complete(req('m'))).message.content, 'ok');
});

test('ConcurrencyModelAdapter shares per-provider 429 cooldown across aliases on the same provider without blocking other providers', async () => {
  const providerStartTimes: Record<string, number[]> = { shared: [], other: [] };
  let firstRateLimited = false;

  const inner: ModelAdapter = {
    async complete(r) {
      const now = Date.now();
      const bucket = r.model.startsWith('other') ? 'other' : 'shared';
      providerStartTimes[bucket]!.push(now);
      if (r.model === 'alias-a' && !firstRateLimited) {
        firstRateLimited = true;
        throw new ModelRequestError('Model HTTP 429 Too Many Requests', 429, true, 1, 90, undefined, undefined, undefined, 'rate_limit');
      }
      return okResponse(r.model);
    },
  };

  const adapter = new ConcurrencyModelAdapter(inner, {
    maxConcurrent: 4,
    cooldownMaxMs: 500,
    resolveProviderKey: model => (model.startsWith('other') ? 'provider-other' : 'provider-shared'),
  });

  const t0 = Date.now();
  await assert.rejects(adapter.complete(req('alias-a')), /429/);

  // Immediately fire a second alias sharing provider-shared AND an alias on provider-other
  const [resOther, resShared] = await Promise.all([
    adapter.complete(req('other-fast')),
    adapter.complete(req('alias-b')),
  ]);
  assert.equal(resOther.message.content, 'other-fast');
  assert.equal(resShared.message.content, 'alias-b');

  const otherElapsed = providerStartTimes.other![0]! - t0;
  const sharedRetryElapsed = providerStartTimes.shared![1]! - providerStartTimes.shared![0]!;
  assert.ok(otherElapsed < 60, `unrelated provider should not wait on shared cooldown (elapsed ${otherElapsed}ms)`);
  assert.ok(sharedRetryElapsed >= 70, `same-provider peer must honor 429 cooldown (elapsed ${sharedRetryElapsed}ms)`);
});

test('built-in 429 backoff frees the global slot and rechecks shared cooldown for peers and retries', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const started: string[] = [];
  const hooks: string[] = [];
  const adapter = new ConcurrencyModelAdapter(new OpenAIAdapter({
    a: { model: 'a' }, peer: { model: 'peer' }, b: { model: 'b', baseUrl: 'https://b.invalid' },
  }, {
    maxRetries: 1,
    fetch: async (_url, init) => {
      started.push(JSON.parse(String(init?.body)).model);
      if (started.length === 1) return new Response('', { status: 429, headers: { 'retry-after-ms': '50' } });
      return Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' } }] });
    },
  }), { maxConcurrent: 1, resolveProviderKey: model => model === 'b' ? 'other' : 'shared' });

  const results = Promise.all(['a', 'peer', 'b'].map(model => adapter.complete(req(model, {
    beforeDispatch: () => hooks.push(model),
  }))));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['a', 'b']);
  assert.deepEqual(hooks, ['a', 'b']);
  assert.equal(adapter.getQueue().getActive(), 0);
  assert.equal(adapter.getCooldownGate().remainingMs('shared'), 50);

  // A concurrent 429 extends the gate beyond the original request's own backoff.
  adapter.getCooldownGate().record('shared', 100);
  t.mock.timers.tick(50);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['a', 'b']);
  assert.equal(adapter.getQueue().getActive(), 0);
  t.mock.timers.tick(50);
  const [a] = await results;
  assert.equal(a!.attempts, 2);
  assert.deepEqual(started.slice(2).sort(), ['a', 'peer']);
  assert.deepEqual(hooks, ['a', 'b', 'peer']);
  assert.equal(adapter.getQueue().getActive(), 0);
});

test('built-in 503 retries rejoin the live FIFO queue and can be cancelled while queued', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const adapter = new ConcurrencyModelAdapter(new OpenAIAdapter({ m: { model: 'm' } }, {
    maxRetries: 1,
    fetch: async () => {
      calls++;
      return new Response('', { status: 503, headers: { 'retry-after-ms': '50' } });
    },
  }), { maxConcurrent: 1 });
  const ac = new AbortController();
  const queued: number[] = [];
  const response = adapter.complete(req('m', { signal: ac.signal, onQueued: info => queued.push(info.position) }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapter.getQueue().getActive(), 0);
  const release = await adapter.getQueue().acquire();
  t.mock.timers.tick(50);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(queued, [1]);
  ac.abort(new Error('cancel retry'));
  await assert.rejects(response, /cancel retry/);
  assert.equal(calls, 1);
  assert.equal(adapter.getQueue().getPending(), 0);
  assert.equal(adapter.getQueue().getActive(), 1);
  release();
  assert.equal(adapter.getQueue().getActive(), 0);
});

test('beforeDispatch runs once at the innermost slot, and retries reuse the first wire body', async () => {
  const bodies: string[] = [];
  let release!: () => void;
  const busy = new Promise<void>(resolve => { release = resolve; });
  const adapter = new ConcurrencyModelAdapter(new OpenAIAdapter({ m: { model: 'fixture' } }, {
    maxConcurrent: 1, maxRetries: 1, retryBaseDelayMs: 1,
    fetch: async (_url, init) => {
      bodies.push(String(init?.body));
      if (bodies.length === 1) await busy;
      if (bodies.length === 2) return new Response('', { status: 503 });
      return Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' } }] });
    },
  }), { maxConcurrent: 2 });
  const first = adapter.complete(req('m'));
  const second = req('m');
  let hooks = 0;
  second.beforeDispatch = () => {
    hooks++;
    second.messages.push({ role: 'user', content: 'mail received while queued' });
  };
  second.onRetry = () => { second.messages.push({ role: 'user', content: 'too late' }); };
  const pending = adapter.complete(second);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bodies.length, 1);
  assert.equal(hooks, 0);
  release();
  await first;
  const result = await pending;
  assert.equal(hooks, 1);
  assert.equal(result.attempts, 2);
  assert.match(bodies[1]!, /mail received while queued/);
  assert.equal(bodies[1], bodies[2]);
  assert.equal(result.requestBytes, Buffer.byteLength(bodies[1]!));
  const stopped = new ModelRequestError('budget exhausted', undefined, true);
  await assert.rejects(adapter.complete(req('m', { beforeDispatch: () => { throw stopped; } })), error => error === stopped);
  assert.equal(bodies.length, 3);
  assert.equal(adapter.getQueue().getActive(), 0);
});

test('plugin adapters receive updated messages only after queue acquisition; hook failures release slots', async () => {
  const adapter = new ConcurrencyModelAdapter({
    async complete(request) {
      assert.equal(request.beforeDispatch, undefined);
      return okResponse(request.messages.at(-1)?.content ?? '');
    },
  }, { maxConcurrent: 1 });
  const release = await adapter.getQueue().acquire();
  const queued = req('plugin');
  queued.beforeDispatch = () => queued.messages.push({ role: 'user', content: 'new message' });
  const response = adapter.complete(queued);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queued.messages.length, 1);
  release();
  assert.equal((await response).message.content, 'new message');
  await assert.rejects(adapter.complete(req('plugin', { beforeDispatch: () => { throw new Error('cancel'); } })), /cancel/);
  assert.equal(adapter.getQueue().getActive(), 0);
});

test('ProviderCooldownGate honors AbortSignal and bounds recorded cooldown to cooldownMaxMs', async () => {
  const gate = new ProviderCooldownGate(200);
  gate.record('p1', 10_000);
  assert.ok(gate.remainingMs('p1') <= 200 && gate.remainingMs('p1') > 0);

  const ac = new AbortController();
  const waitPromise = gate.wait('p1', ac.signal);
  ac.abort(new Error('abort-cooldown'));
  await assert.rejects(waitPromise, /abort-cooldown/);

  gate.clear('p1');
  assert.equal(gate.remainingMs('p1'), 0);
});
