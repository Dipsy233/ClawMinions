import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { OpenAIAdapter } from '../../src/adapters/llm/index.js';
import { LlmRunner } from '../../src/runners/llm-loop/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { fixtureRunner } from '../helpers/fixture-runner.js';
import type { ChatMessage, JsonObject, ModelAdapter, ModelConfig, ModelRequest, RunnerContext, RuntimeEvent } from '../../src/core/types/index.js';

function makeChatHistory(pairs: number, body = 'x'.repeat(200)): ChatMessage[] {
  const out: ChatMessage[] = [{ role: 'user', content: 'initial goal', source: { id: 'm0', from: 'user' } }];
  for (let i = 0; i < pairs; i++) {
    out.push({ role: 'assistant', content: `step-${i}: ${body}` });
    out.push({ role: 'user', content: `reply-${i}: ${body}` });
  }
  return out;
}

test('OpenAIAdapter caps own exponential backoff at maxRetryDelayMs and only aborts early on oversized server Retry-After', async t => {
  let mode: 'backoff' | 'retry-after' = 'backoff';
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    if (mode === 'backoff') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'temporary overload' } }));
      return;
    }
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' });
    res.end(JSON.stringify({ error: { message: 'rate limited' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const adapter = new OpenAIAdapter(
    { m: { model: 'demo', baseUrl, stream: false } },
    { maxRetries: 3, retryBaseDelayMs: 40, maxRetryDelayMs: 25 },
  );

  // 1. Own backoff exceeds maxRetryDelayMs -> must be capped and run all 1 + 3 attempts (never throw "server asked to wait").
  const delays: number[] = [];
  await assert.rejects(
    () => adapter.complete({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      capabilities: [],
      onRetry: info => delays.push(info.delayMs),
    }),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /\[4 attempts\]/);
      assert.doesNotMatch(err.message, /server asked to wait/);
      return true;
    },
  );
  assert.equal(hits, 4);
  assert.equal(delays.length, 3);
  assert.ok(delays.every(d => d <= 25), `expected all delays <= 25, got ${delays.join(',')}`);

  // 2. Explicit server Retry-After > maxRetryDelayMs -> aborts immediately on attempt 1.
  mode = 'retry-after';
  hits = 0;
  await assert.rejects(
    () => adapter.complete({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      capabilities: [],
    }),
    /server asked to wait 120s, above maxRetryDelayMs/,
  );
  assert.equal(hits, 1);
});

test('summary requests disable thinkingLevel/custom thinkingField without raising the planned ceiling', async t => {
  const bodies: JsonObject[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw) as JsonObject);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'concise summary' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const models: Record<string, ModelConfig> = {
    thinker: {
      model: 'demo-think',
      baseUrl,
      stream: false,
      thinkingLevel: 'high',
      thinkingField: 'custom_think',
      maxTokens: 16_000,
      requestOptions: { custom_think: 'high', reasoning_effort: 'high' },
    },
  };
  const adapter = new OpenAIAdapter(models);
  await adapter.complete({
    model: 'thinker',
    messages: [{ role: 'user', content: 'summarize' }],
    capabilities: [],
    summaryTokens: 1024,
  });
  assert.equal(bodies.length, 1);
  const body = bodies[0]!;
  assert.equal(body.custom_think, undefined);
  assert.equal(body.reasoning_effort, undefined);
  assert.equal(body.thinking, undefined);
  assert.equal(body.max_tokens, 1024);
});

test('LlmRunner allows compaction during soft budget warning, applies valid byCount summary, and hot-reloads setMaxSteps', async () => {
  const events: RuntimeEvent[] = [];
  const seenRequests: ModelRequest[] = [];
  const adapter: ModelAdapter = {
    contextWindowTokens: () => 32_000,
    outputReserveTokens: () => 4096,
    async complete(req) {
      seenRequests.push(req);
      if (req.summaryTokens !== undefined) {
        return {
          message: { role: 'assistant', content: 'Very concise summary that still applies under byCount.' + ' '.repeat(10) },
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        };
      }
      return {
        message: { role: 'assistant', content: null },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };

  const runner = new LlmRunner(adapter, {
    maxSteps: 1,
    compact: { enabled: true, maxRequests: 2 },
  });
  runner.setMaxSteps(2);

  // Exceed compactLimits(32_000).recent (4096 tokens) so planCompact has a non-empty prefix to summarize.
  const hist = makeChatHistory(20, 'x'.repeat(1200));
  const ctx: RunnerContext = {
    minion: { id: 'minion-0', name: 'root', instructions: 'go', model: 'm', capabilities: [], status: 'running', history: hist },
    messages: [{ id: 'm-new', from: 'user', to: 'minion-0', content: 'proceed', timestamp: new Date().toISOString() }],
    history: hist,
    capabilities: [],
    workspace: process.cwd(),
    signal: new AbortController().signal,
    invoke: async () => ({}),
    emit: ev => events.push(ev),
    budgetStatus: () => 'Budget warning: 82% used',
  };

  const res = await runner.run(ctx);
  assert.equal(res.text, undefined);
  assert.equal(res.yieldReason, 'max_steps');
  assert.equal(seenRequests.filter(r => r.summaryTokens === undefined).length, 2);
  assert.ok(res.compact, 'byCount compaction must still apply during soft budget warning');
  const compactEv = events.find(e => e.type === 'context.compact');
  assert.ok(compactEv);
  assert.equal(compactEv.data?.applied, true);
  assert.equal(compactEv.data?.reason, 'requests');
  assert.equal(seenRequests.filter(r => r.summaryTokens !== undefined).length, 1);

  // Confirm setMaxSteps takes effect and rejects negative values.
  assert.throws(() => runner.setMaxSteps(-1), /nonnegative integer/);
});

test('Runtime.updateConfig(syncAllModels) persists and emits minion.configured, and hydrate migrates invalid aliases to defaultModel', async () => {
  const persisted: JsonObject[] = [];
  const configuredEvents: RuntimeEvent[] = [];
  const caps = createOrgCapabilities();
  const runtime = new Runtime({
    workspace: process.cwd(),
    capabilities: caps,
    validModels: ['old-a', 'old-b'],
    defaultModel: 'old-a',
    persistState: state => { persisted.push(structuredClone(state)); },
    telemetry: { emit: ev => { if (ev.type === 'minion.configured') configuredEvents.push(ev); } },
    runner: { run: async () => ({ text: 'ok' }) },
  });

  const root = await runtime.start({
    name: 'root',
    model: 'old-a',
    instructions: 'lead',
    capabilities: caps.map(c => ({ name: c.name, delegable: true })),
    initialMessage: 'hi',
  });
  await runtime.spawn(root.id, {
    name: 'worker',
    model: 'old-b',
    instructions: 'work',
    capabilities: [],
    start: 'standby',
  });
  const retired = await runtime.spawn(root.id, {
    name: 'retired-worker',
    model: 'old-b',
    instructions: 'done',
    capabilities: [],
    start: 'standby',
  });
  await runtime.retire(root.id, retired.id);

  persisted.length = 0;
  configuredEvents.length = 0;
  runtime.updateConfig({ validModels: ['new-main'], defaultModel: 'new-main', syncAllModels: true });
  await new Promise(r => setImmediate(r));

  assert.equal(runtime.get('root').model, 'new-main');
  assert.equal(runtime.get('worker').model, 'new-main');
  assert.equal(runtime.get(retired.id).model, 'old-b', 'retired minion keeps historical model');
  assert.equal(configuredEvents.length, 2);
  assert.ok(persisted.length >= 1, 'updateConfig must trigger persistence when models change');

  // Hydrate snapshot containing stale alias -> migrates live minions to options.defaultModel.
  const staleSnapshot = persisted.at(-1)!;
  const minions = (staleSnapshot.minions as Array<Record<string, unknown>>);
  minions.find(m => m.name === 'root')!.model = 'removed-provider-alias';
  minions.find(m => m.name === 'worker')!.model = 'removed-provider-alias';
  const hydrated = Runtime.hydrate(staleSnapshot, {
    workspace: process.cwd(),
    capabilities: caps,
    validModels: ['fresh-alias'],
    defaultModel: 'fresh-alias',
    runner: { run: async () => ({ text: 'ok' }) },
  });
  assert.equal(hydrated.get('root').model, 'fresh-alias');
  assert.equal(hydrated.get('worker').model, 'fresh-alias');
  assert.equal(hydrated.get(retired.id).model, 'old-b');
});

test('wait settlement never forwards long private prose, even as a clipped summary', async () => {
  const capabilities = createOrgCapabilities();
  const events: RuntimeEvent[] = [];
  const waiterInputs: ChatMessage[][] = [];
  const privateText = 'PRIVATE_WORKER_NOTE '.repeat(500);
  const runtime = new Runtime({
    workspace: process.cwd(), capabilities,
    telemetry: { emit: event => events.push(event) },
    runner: fixtureRunner({ async complete(request) {
      const system = request.messages[0]!.content ?? '';
      if (system.includes('Current actor: lead')) {
        return { message: { role: 'assistant', content: null, toolCalls: [{
          id: 'team', name: 'hire', arguments: JSON.stringify({ stepBack: true, members: [
            { name: 'worker', model: 'm', instructions: 'work', capabilities: ['sleep'] },
            { name: 'waiter', model: 'm', instructions: 'observe', waitFor: ['worker'], contacts: ['user'], capabilities: ['send', 'sleep'] },
          ] }),
        }] } };
      }
      const isWaiter = system.includes('Current actor: waiter');
      if (isWaiter) waiterInputs.push(request.messages);
      const toolCalls = [{ id: 'sleep', name: 'sleep', arguments: '{}' }];
      if (isWaiter) toolCalls.unshift({ id: 'report', name: 'send', arguments: '{"to":"user","content":"observed"}' });
      return { message: { role: 'assistant', content: isWaiter ? null : privateText, toolCalls } };
    } }),
  });
  await runtime.start({ name: 'lead', model: 'm', instructions: 'delegate',
    capabilities: capabilities.map(c => ({ name: c.name, delegable: true })) });
  const result = await runtime.run();
  assert.equal(result.status, 'completed', result.reason);
  assert.equal(result.output, 'observed');
  const workerId = runtime.get('worker').id;
  const waiterId = runtime.get('waiter').id;
  assert.ok(events.some(e => e.type === 'model.message' && e.minionId === workerId && e.data?.content === privateText));
  const settled = events.find(e => e.type === 'wait.settled' && e.minionId === waiterId);
  assert.deepEqual(settled?.data?.settledBy, [workerId]);
  assert.equal(waiterInputs.length, 1);
  assert.doesNotMatch(JSON.stringify([settled, waiterInputs]), /PRIVATE_WORKER_NOTE/);
});
