import test from 'node:test';
import assert from 'node:assert/strict';
import { ConcurrencyModelAdapter, ModelRequestError, OpenAIAdapter, RequestConcurrencyQueue } from '../../src/adapters/llm/index.js';
import type { ChatMessage, JsonObject, ModelRequest, RunnerContext, RuntimeEvent } from '../../src/core/types/index.js';
import { LlmRunner } from '../../src/runners/llm-loop/index.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}
const request = (extra: Partial<ModelRequest> = {}): ModelRequest => ({
  model: 'm', messages: [{ role: 'user', content: 'hello' }], capabilities: [], ...extra,
});
const success = () => Response.json({
  choices: [{ message: { role: 'assistant', content: 'fresh answer' } }],
  usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
});
const transient = () => new Response('', { status: 503, headers: { 'retry-after-ms': '50' } });
function context(model = 'a'): RunnerContext {
  const history: ChatMessage[] = [
    { role: 'user', content: 'original goal' },
    { role: 'assistant', content: 'earlier work '.repeat(1000) },
    { role: 'user', content: 'continue work' },
    { role: 'assistant', content: 'retained tail' },
  ];
  return {
    minion: { id: model, name: model, model, instructions: 'work', history, capabilities: [], status: 'running' },
    history, messages: [], capabilities: [], workspace: '.', signal: new AbortController().signal,
    invoke: async () => ({}), emit: () => {},
  };
}

test('dispatch checks run at the innermost slot on every attempt without refreshing the wire or cache key', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bodies: string[] = [];
  const retried = deferred();
  const queued = deferred();
  // Decorators suppress nested UI queue callbacks; observe the actual inner queue instead.
  const queue = new class extends RequestConcurrencyQueue {
    override acquire(...[signal, onQueued]: Parameters<RequestConcurrencyQueue['acquire']>) {
      return super.acquire(signal, info => { onQueued?.(info); queued.resolve(); });
    }
  }(1);
  const inner = new ConcurrencyModelAdapter(new OpenAIAdapter({ m: { model: 'fixture', stream: false } }, {
    maxRetries: 1, fetch: async (_url, init) => {
      bodies.push(String(init?.body));
      return bodies.length === 1 ? transient() : success();
    },
  }), { queue });
  const adapter = new ConcurrencyModelAdapter(inner, { maxConcurrent: 1 });
  const release = await queue.acquire();
  t.after(release);
  let checks = 0;
  let preflights = 0;
  const req = request({ cacheKey: 'stable-cache-key',
    checkDispatch: () => { checks++; },
    beforeDispatch: () => { preflights++; req.messages.push({ role: 'user', content: 'queued mail' }); },
    onRetry: () => { req.messages.push({ role: 'user', content: 'too late' }); retried.resolve(); },
  });
  const pending = adapter.complete(req);
  await queued.promise;
  assert.equal(queue.getPending(), 1, 'the request reached the blocked innermost decorator');
  assert.equal(adapter.getQueue().getActive(), 1, 'the outer slot is already held');
  assert.equal(checks, 0);
  assert.equal(preflights, 0);
  release();
  await retried.promise;
  assert.equal(checks, 1);
  t.mock.timers.tick(50);
  assert.equal((await pending).attempts, 2);
  assert.equal(checks, 2);
  assert.equal(preflights, 1);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.match(bodies[0]!, /queued mail/);
  assert.match(bodies[0]!, /stable-cache-key/);
  assert.doesNotMatch(bodies[0]!, /too late/);
  assert.equal(inner.getQueue().getActive(), 0);
  assert.equal(adapter.getQueue().getActive(), 0);
});

test('a retryable dispatch rejection is not itself retried, on the first attempt or after backoff', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let sends = 0;
  let checks = 0;
  const stopped = new ModelRequestError('budget exhausted', undefined, true);
  const retried = deferred();
  const adapter = new ConcurrencyModelAdapter(new OpenAIAdapter({ m: { model: 'fixture', stream: false } }, {
    maxRetries: 3, fetch: async () => { sends++; return transient(); },
  }), { maxConcurrent: 1 });
  await assert.rejects(adapter.complete(request({ checkDispatch: () => { throw stopped; } })), e => e === stopped);
  assert.equal(sends, 0);
  const pending = adapter.complete(request({
    checkDispatch: () => { if (++checks > 1) throw stopped; }, onRetry: retried.resolve,
  }));
  const rejected = assert.rejects(pending, e => e === stopped);
  await retried.promise;
  t.mock.timers.tick(50);
  await rejected;
  assert.equal(sends, 1);
  assert.equal(checks, 2);
  assert.equal(adapter.getQueue().getActive(), 0);
  assert.equal(adapter.getQueue().getPending(), 0);
});

test('preflight and initial encoding failures never send HTTP or retry', async () => {
  let sends = 0;
  const circular: JsonObject = {};
  circular.self = circular;
  const adapter = new ConcurrencyModelAdapter(new OpenAIAdapter({ m: {
    model: 'fixture', stream: false, requestOptions: { fixture: circular },
  } }, { maxRetries: 3, fetch: async () => { sends++; return success(); } }), { maxConcurrent: 1 });
  const stopped = new ModelRequestError('preflight stopped', undefined, true);
  await assert.rejects(adapter.complete(request({ beforeDispatch: () => { throw stopped; } })), e => e === stopped);
  await assert.rejects(adapter.complete(request()), /circular/i);
  assert.equal(sends, 0);
  assert.equal(adapter.getQueue().getActive(), 0);
});

test('opaque adapters are checked only after acquisition and receive neither dispatch hook', async () => {
  const calls: string[] = [];
  const queued = deferred();
  const adapter = new ConcurrencyModelAdapter({ async complete(req) {
    assert.equal(req.checkDispatch, undefined);
    assert.equal(req.beforeDispatch, undefined);
    calls.push('inner');
    return { message: { role: 'assistant', content: 'ok' }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  } }, { maxConcurrent: 1 });
  const release = await adapter.getQueue().acquire();
  const pending = adapter.complete(request({ onQueued: queued.resolve,
    checkDispatch: () => { calls.push('gate'); throw new Error('maxTokens'); },
  }));
  const rejected = assert.rejects(pending, /maxTokens/);
  await queued.promise;
  assert.deepEqual(calls, []);
  release();
  await rejected;
  assert.deepEqual(calls, ['gate']);
  await adapter.complete(request({ checkDispatch: () => { calls.push('gate'); }, beforeDispatch: () => { calls.push('preflight'); } }));
  assert.deepEqual(calls, ['gate', 'gate', 'preflight', 'inner']);
  assert.equal(adapter.getQueue().getActive(), 0);
});

test('a gate-triggered cancellation stops built-in and opaque adapters before preflight or dispatch', async () => {
  let checks = 0;
  let preflights = 0;
  let sends = 0;
  const adapters = [
    new ConcurrencyModelAdapter(new OpenAIAdapter({ m: { model: 'fixture', stream: false } }, {
      fetch: async () => { sends++; return success(); },
    }), { maxConcurrent: 1 }),
    new ConcurrencyModelAdapter({ async complete() { sends++; assert.fail('cancelled opaque request must not dispatch'); } }, { maxConcurrent: 1 }),
  ];
  for (const adapter of adapters) {
    const controller = new AbortController();
    const stopped = new Error('gate cancelled');
    await assert.rejects(adapter.complete(request({ signal: controller.signal,
      checkDispatch: () => { checks++; controller.abort(stopped); },
      beforeDispatch: () => { preflights++; },
    })), e => e === stopped);
    assert.equal(adapter.getQueue().getActive(), 0);
  }
  assert.equal(checks, 2);
  assert.equal(preflights, 0);
  assert.equal(sends, 0);
});

for (const purpose of ['ordinary', 'compact'] as const) {
  test(`${purpose}: another concurrent completion can exhaust the budget while a request backs off`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const retried = deferred();
    const sends: string[] = [];
    let exhausted = false;
    const events: RuntimeEvent[] = [];
    const adapter = new ConcurrencyModelAdapter(new OpenAIAdapter({
      a: { model: 'a', stream: false }, b: { model: 'b', stream: false },
    }, { maxRetries: 2, fetch: async (_url, init) => {
      const model = (JSON.parse(String(init?.body)) as { model: string }).model;
      sends.push(model);
      return model === 'a' ? transient() : success();
    } }), { maxConcurrent: 1 });
    const runner = new LlmRunner(adapter, { maxSteps: 1, compact: { enabled: false } });
    const a = context('a');
    a.yieldRequested = () => exhausted ? 'maxTokens' : undefined;
    a.emit = event => { events.push(event); if (event.type === 'model.retry') retried.resolve(); };
    const pending = purpose === 'ordinary' ? runner.run(a) : runner.compact(a);
    await retried.promise;
    const b = context('b');
    b.emit = event => { if (event.type === 'model.complete') exhausted = true; };
    await runner.run(b);
    assert.equal(exhausted, true);
    assert.deepEqual(sends, ['a', 'b']);
    t.mock.timers.tick(50);
    const result = await pending;
    assert.equal('yieldReason' in result ? result.yieldReason : 'reason' in result ? result.reason : undefined, 'maxTokens');
    assert.deepEqual(sends, ['a', 'b'], 'no HTTP retry after the shared budget is spent');
    assert.equal(events.filter(e => e.type === 'model.retry').length, 1);
    assert.equal(events.some(e => e.type === 'model.error'), false);
    assert.equal(adapter.getQueue().getActive(), 0);
    assert.equal(adapter.getQueue().getPending(), 0);
  });
}
