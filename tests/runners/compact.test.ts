import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadClawEnvironment,
} from '../../src/backend/index.js';
import { loadConfig, parseCompactConfig } from '../../src/config/schema.js';
import { Runtime } from '../../src/core/runtime/index.js';
import { OpenAIAdapter } from '../../src/adapters/llm/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { LlmRunner } from '../../src/runners/llm-loop/index.js';
import { fixtureRunner } from '../helpers/fixture-runner.js';
import { compactLimits, messageTokens, planCompact, restoreCompact, textTokens } from '../../src/runners/llm-loop/compact.js';
import type { ChatMessage, JsonObject, ModelRequest, RunnerContext, RuntimeEvent } from '../../src/core/types/index.js';

const usage = { inputTokens: 10, outputTokens: 2, totalTokens: 12 };
const reply = (content: string) => ({ message: { role: 'assistant' as const, content }, usage });
function history(count = 30): ChatMessage[] {
  return [{ role: 'user', content: 'original delegation', source: { id: 'first', from: 'parent' } },
    ...Array.from({ length: count }, (_, i) => ({ role: 'assistant' as const, content: `step-${i}:` + '甲'.repeat(1000) }))];
}
function context(messages = history()): RunnerContext {
  return {
    minion: { id: 'a', model: 'm', name: 'one', instructions: 'work', capabilities: [], status: 'running', history: messages },
    history: messages, messages: [{ id: 'next', from: 'user', content: 'continue', timestamp: 'now', to: 'a' }],
    workspace: '.', signal: new AbortController().signal, capabilities: [], invoke: async () => ({}), emit: () => {},
  };
}

test('compact.json defaults, field-level project overrides, strict validation and explicit config isolation', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-compact-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const globalDir = join(workspace, 'home');
  const projectDir = join(workspace, '.clawminions');
  const load = () => loadClawEnvironment({ workspace, globalDir });
  const defaults = { enabled: true, thresholdPercent: 90, maxRequests: 0 };
  assert.deepEqual((await load()).compact, defaults);
  const file = join(globalDir, 'compact.json');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), defaults);
  await writeFile(file, '{"enabled":false,"thresholdPercent":75,"maxRequests":40}');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, 'compact.json'), '{// project\n"enabled":true,"maxRequests":0,}');
  assert.deepEqual((await load()).compact, { ...defaults, thresholdPercent: 75 });
  await writeFile(join(projectDir, 'compact.json'), '{"maxRequests":-2}');
  await assert.rejects(load(), /compact.json.*maxRequests/);
  const single = join(workspace, 'single.json');
  await writeFile(single, JSON.stringify({ defaultModel: 'm', models: { m: { model: 'm' } }, compact: { maxRequests: 12 } }));
  assert.deepEqual((await loadConfig(single)).compact, { maxRequests: 12 });
  for (const bad of [null, [], { enabled: 1 }, { thresholdPercent: 0 }, { thresholdPercent: 101 }, { maxRequests: 1.5 }, { typo: 9 }]) {
    assert.throws(() => parseCompactConfig(bad), /compact/);
  }
});

test('automatic compact uses 90 percent by default and respects custom thresholds and the master switch', async () => {
  assert.equal(compactLimits(256000).trigger, 230400);
  for (const [compact, expected] of [[{}, false], [{ thresholdPercent: 80 }, true], [{ enabled: false, maxRequests: 1, thresholdPercent: 80 }, false]] as const) {
    const ctx = context(history(27));
    const result = await new LlmRunner({ contextWindowTokens: () => 32000, complete: async () => reply('done') }, { compact, maxSteps: 1 }).run(ctx);
    assert.equal(!!result.compact, expected);
  }
  let calls = 0;
  const failed = await new LlmRunner({ complete: async () => { calls++; throw new Error('context_length_exceeded'); } },
    { compact: { enabled: false }, maxSteps: 2 }).run(context());
  assert.match(failed.error!, /context_length/);
  assert.equal(calls, 1);
});

test('per-member request threshold works without a window and resets across wakes excluding retained history', async () => {
  const events: RuntimeEvent[] = [];
  const runner = new LlmRunner({ complete: async req => {
    if (req.summaryTokens) {
      req.onDelta?.({ kind: 'text', text: 'compact ' });
      req.onDelta?.({ kind: 'text', text: 'summary' });
    }
    return reply(req.summaryTokens ? 'summary' : '答'.repeat(3000));
  } }, { maxSteps: 1, compact: { maxRequests: 3 } });
  const ctx = context(history(2));
  ctx.history[1]!.content = '文'.repeat(9000);
  ctx.history[2]!.content = '文'.repeat(5000);
  ctx.emit = event => events.push(event);
  for (const expected of [0, 1, 1, 1, 2]) {
    const result = await runner.run(ctx);
    assert.equal(events.filter(e => e.type === 'context.compact' && e.data?.reason === 'requests' && e.data.applied).length, expected);
    ctx.history = result.history!;
    ctx.minion = { ...ctx.minion, history: ctx.history, compact: result.compact ? structuredClone(result.compact) : undefined };
  }
  const compactEvents = events.filter(event => event.data?.purpose === 'compact');
  assert.equal(compactEvents.filter(event => event.type === 'model.start').length, 2);
  assert.equal(compactEvents.filter(event => event.type === 'model.delta').map(event => event.data?.delta).join(''), 'compact summarycompact summary');
  assert.equal(compactEvents.filter(event => event.type === 'model.complete').length, 2);
  assert.equal((await runner.run(context(history(2)))).compact, undefined);
  assert.equal((await new LlmRunner({ complete: async () => reply('done') }, { maxSteps: 1 }).run(context())).compact, undefined);
});

test('256K deep compact releases most of the window, preserves mail, does not consume maxSteps and reuses a frozen prefix', async t => {
  const ctx = context(history(232));
  ctx.history.splice(3, 0, { role: 'user', content: 'user correction', source: { id: 'c', from: 'user' } });
  const events: RuntimeEvent[] = [];
  ctx.emit = event => events.push(event);
  const requests: ModelRequest[] = [];
  const summary = '摘要'.repeat(2000);
  const runner = new LlmRunner({ contextWindowTokens: () => 256_000, complete: async req => {
    requests.push(req);
    return reply(req.summaryTokens ? summary : 'done');
  } }, { maxSteps: 1 });
  ctx.drainMessages = () => [{ id: 'later', from: 'peer', content: 'new mail', timestamp: 'now', to: 'a' }];
  const result = await runner.run(ctx);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.summaryTokens, 4096);
  assert.deepEqual(requests[0]!.capabilities, []);
  assert.equal(result.text, 'done');
  assert.equal(result.usage?.totalTokens, 24);
  assert.equal(events.filter(e => e.type === 'model.complete' && e.data?.purpose === 'compact').length, 1);
  const data = events.find(e => e.type === 'context.compact')!.data!;
  t.diagnostic(`256K estimated tokens: ${data.before} -> ${data.after}`);
  assert.ok(Number(data.before) >= 230400 && Number(data.after) < 30000);
  const wire = requests[1]!.messages;
  assert.ok(messageTokens(wire) < 30000);
  assert.equal(wire[1]!.content, 'original delegation');
  assert.equal(wire[2]!.content, 'user correction');
  assert.ok(wire[3]!.content!.includes(summary));
  assert.ok(wire.at(-1)!.content!.includes('new mail'));
  assert.ok(!wire.some(m => m.content?.startsWith('step-0:')));
  assert.equal(result.history![1]!.content, ctx.history[1]!.content);
  assert.ok(!result.history!.some(m => m.content?.includes(summary)));
  const next = context(result.history!);
  next.minion = { ...next.minion, compact: JSON.parse(JSON.stringify(result.compact)) };
  await runner.run(next);
  assert.equal(requests.length, 3);
  // The sole business step ran after compaction; the prefix stays clean across wakes.
  assert.equal(result.yieldReason, 'max_steps');
  assert.deepEqual(requests[2]!.messages.slice(0, wire.length - 1), wire.slice(0, -1));
  assert.ok(!requests[2]!.messages[wire.length - 1]!.content!.includes('[Runtime status]'));
  assert.ok(requests[2]!.messages[wire.length - 1]!.content!.includes('new mail'));
});

test('256K tool history compresses once after light folding and keeps the latest results paired', async t => {
  const raw = history(0);
  for (let i = 0; i < 800; i++) {
    raw.push({ role: 'assistant', content: null, toolCalls: [{ id: `r${i}`, name: 'workspace.read', arguments: `{"path":"file-${i}"}` }] },
      { role: 'tool', toolCallId: `r${i}`, content: 'abc'.repeat(500) });
  }
  const ctx = context(raw);
  const requests: ModelRequest[] = [];
  ctx.emit = e => { if (e.type === 'context.compact') t.diagnostic(`tool-heavy estimated tokens ${e.data!.before} -> ${e.data!.after}`); };
  const result = await new LlmRunner({ contextWindowTokens: () => 256000, complete: async request => {
    requests.push(request);
    return reply(request.summaryTokens ? 'file observations' : 'done');
  } }, { maxSteps: 1 }).run(ctx);
  assert.equal(requests.length, 2);
  assert.ok(messageTokens(requests[0]!.messages) + 4096 < 256000);
  assert.ok(messageTokens(requests[1]!.messages) < 30000);
  const wire = requests[1]!.messages;
  for (const [i, message] of wire.entries()) {
    if (message.role === 'tool') assert.equal(message.toolCallId, wire[i - 1]!.toolCalls![0]!.id);
  }
  assert.equal(wire.at(-2)!.toolCallId, 'r799');
  assert.deepEqual(result.history!.slice(raw.length).map(m => m.role), ['user', 'assistant', 'user']);
  assert.equal(result.yieldReason, 'max_steps');
});

test('overflow compaction estimates the same folded tail and runtime status as the next business request', async () => {
  const raw = history(15);
  raw.push({ role: 'assistant', content: null, toolCalls: [{ id: 'large', name: 'read', arguments: '{}' }] },
    { role: 'tool', content: '文'.repeat(5000), toolCallId: 'large' }, ...history(1).slice(1));
  const ctx = context(raw);
  ctx.budgetStatus = () => 'remaining token budget: 9000';
  let compact: RuntimeEvent | undefined;
  ctx.emit = event => { if (event.type === 'context.compact') compact = event; };
  const normal: ModelRequest[] = [];
  await new LlmRunner({ contextWindowTokens: () => 32000, complete: async req => {
    if (req.summaryTokens) return reply('summary');
    normal.push(req);
    if (normal.length === 1) throw new Error('context_length_exceeded');
    return reply('done');
  } }, { maxSteps: 2 }).run(ctx);
  assert.equal(compact?.data?.reason, 'overflow');
  assert.equal(compact?.data?.applied, true);
  const next = normal[1]!;
  assert.match(next.messages.find(m => m.toolCallId === 'large')!.content!, /folded/);
  assert.match(next.messages.at(-1)!.content!, /remaining token budget/);
  assert.equal(compact?.data?.after, messageTokens(next.messages) + textTokens(JSON.stringify(next.capabilities)));
});

test('incremental summaries use only new history, keep complete tool groups and reject changed snapshots', () => {
  const raw = history(22);
  raw.push({ role: 'assistant', content: null, toolCalls: ['x', 'y'].map(id => ({ id, name: 'read', arguments: '{}' })) },
    { role: 'tool', content: 'a'.repeat(10000), toolCallId: 'x' }, { role: 'tool', content: 'b'.repeat(10000), toolCallId: 'y' });
  const plan = planCompact(raw, undefined, 32000)!;
  assert.equal(raw[plan.end]?.role, 'assistant');
  assert.equal(raw[plan.end]?.toolCalls?.length, 2);
  const state = plan.commit('previous work');
  raw.push(...history(28).slice(1));
  const next = planCompact(raw, state, 32000)!;
  assert.ok(next.end > plan.end);
  assert.match(next.messages[1]!.content!, /previous work/);
  assert.doesNotMatch(next.messages[1]!.content!, /original delegation/);
  assert.equal(restoreCompact(raw, state), state);
  raw[1]!.content = 'replaced';
  assert.equal(restoreCompact(raw, state), undefined);
  assert.deepEqual(compactLimits(32000, 8192), { trigger: 23808, recent: 4096, summary: 1024 });
});

test('summary failures, unexpected calls, cancellation, soft budget and step limits preserve raw history', async () => {
  for (const mode of ['throw', 'tools', 'empty', 'cancel', 'warn', 'limit', 'spent']) {
    const ctx = context();
    const controller = new AbortController();
    ctx.signal = controller.signal;
    let calls = 0;
    if (mode === 'warn') ctx.budgetStatus = () => 'low';
    if (mode === 'spent') ctx.yieldRequested = () => calls ? 'maxTokens' : undefined;
    const result = await new LlmRunner({ contextWindowTokens: () => 32000, complete: async request => {
      calls++;
      if (!request.summaryTokens) return reply('normal');
      if (mode === 'throw') throw Object.assign(new Error('truncated'), { kind: 'length', usage });
      if (mode === 'cancel') controller.abort();
      if (mode === 'tools') return { message: { ...reply('bad').message, toolCalls: [{ id: 'bad', name: 'no', arguments: '{}' }] }, usage };
      return reply(mode === 'empty' ? ' ' : 'summary');
    } }, { maxSteps: 1 }).run(ctx);
    // Soft budget warning (warn) and tight maxSteps (limit=1) still allow compaction because compaction does not consume business maxSteps.
    assert.equal(calls, ['throw', 'tools', 'empty', 'warn', 'limit'].includes(mode) ? 2 : 1, mode);
    assert.equal(result.usage!.totalTokens, calls * 12);
    assert.equal(result.history![1]!.content, ctx.history[1]!.content);
    assert.equal(!!result.compact, ['spent', 'warn', 'limit'].includes(mode), mode);
    assert.equal(result.text, ['spent', 'cancel'].includes(mode) ? undefined : 'normal');
  }
});

test('compact waiting for a model slot respects a newly exhausted budget without reporting a model failure', async () => {
  const ctx = context();
  const events: RuntimeEvent[] = [];
  ctx.emit = e => { events.push(e); };
  let exhausted = false;
  ctx.yieldRequested = () => exhausted ? 'maxTokens' : undefined;
  const result = await new LlmRunner({ contextWindowTokens: () => 32000, complete: async request => {
    exhausted = true;
    request.beforeDispatch?.();
    return reply('must not dispatch');
  } }, { maxSteps: 1 }).run(ctx);
  assert.equal(result.yieldReason, 'maxTokens');
  assert.equal(result.usage?.totalTokens, 0);
  assert.equal(result.compact, undefined);
  assert.equal(events.some(e => e.type === 'model.error'), false);
});

test('manual compact cannot spend exhausted token or turn budgets, including at model dispatch', async () => {
  const events: RuntimeEvent[] = [];
  let attempts = 0;
  let dispatched = 0;
  const root = { ...context(history(3)).minion, status: 'idle' };
  const runtime = Runtime.hydrate({ rootId: root.id, minions: [root], status: 'stopped', turns: 1, usage }, {
    workspace: '.', capabilities: [], limits: { maxTokens: usage.totalTokens },
    telemetry: { emit: e => { events.push(e); } },
    runner: new LlmRunner({ complete: async request => {
      attempts++;
      // The budget shrinks while this summary waits for a slot.
      runtime.updateConfig({ limits: { maxTokens: usage.totalTokens } });
      request.beforeDispatch?.();
      dispatched++;
      return reply('must not dispatch');
    } }),
  });
  const compact = () => runtime.compactMinion(root.id, { resumeAfter: true });
  assert.equal((await compact()).reason, 'budget_exhausted');
  runtime.updateConfig({ limits: { maxTokens: 100, maxTurns: 1 } });
  assert.equal((await compact()).reason, 'budget_exhausted');
  assert.equal(attempts, 0);
  runtime.updateConfig({ limits: { maxTurns: 2 } });
  const result = await compact();
  assert.equal(attempts, 1);
  assert.equal(dispatched, 0);
  assert.equal(result.reason, 'budget_exhausted');
  assert.equal(result.resumed, false);
  assert.equal(runtime.get(root.id).compact, undefined);
  assert.equal((await runtime.run()).usage.totalTokens, usage.totalTokens);
  assert.equal(events.some(e => e.type === 'model.error'), false);
});

test('manual compact charges reported usage once even on throw or cancellation, falling back to result usage', async () => {
  for (const mode of ['throw', 'throwOnly', 'stop', 'result', 'complete']) {
    const root = { ...context(history(3)).minion, status: 'idle' };
    const runtime = Runtime.hydrate({ rootId: root.id, minions: [root], status: 'stopped' }, {
      workspace: '.', capabilities: [], limits: { maxTokens: usage.totalTokens },
      runner: {
        async run() { throw new Error('unexpected retry'); },
        async compact(ctx) {
          if (mode !== 'result' && mode !== 'throwOnly') {
            ctx.emit({ type: mode === 'throw' ? 'model.error' : 'model.complete', usage });
            assert.equal(ctx.yieldRequested?.(), 'budget_exhausted');
          }
          if (mode.startsWith('throw')) throw Object.assign(new Error('failed after billing'), { usage });
          if (mode === 'stop') runtime.stopMinion(root.id);
          return { applied: false, compact: null, usage };
        },
      },
    });
    const request = runtime.compactMinion(root.id, { resumeAfter: true });
    if (mode.startsWith('throw')) await assert.rejects(request, /failed after billing/);
    else assert.equal((await request).resumed, false);
    assert.equal((await runtime.run()).usage.totalTokens, usage.totalTokens, mode);
    assert.equal((await runtime.compactMinion(root.id)).reason, 'budget_exhausted');
  }
});

test('provider pauses are billed but cannot replace the previous summary in manual or automatic compaction', async () => {
  const raw = history(14);
  const previous = planCompact(raw, undefined, 32000)!.commit('trusted summary');
  raw.push(...history(16).slice(1));
  const ctx = context(raw);
  ctx.minion = { ...ctx.minion, compact: previous };
  const runner = new LlmRunner({ complete: async req => req.summaryTokens
    ? { ...reply('partial summary'), continuation: true } : reply('business') }, { maxSteps: 1, compact: { maxRequests: 1 } });
  const manual = await runner.compact(ctx);
  assert.equal(manual.reason, 'summary_failed');
  assert.deepEqual(manual.compact, previous);
  assert.equal(manual.usage?.totalTokens, usage.totalTokens);
  const automatic = await runner.run(ctx);
  assert.deepEqual(automatic.compact, previous);
  assert.equal(automatic.usage?.totalTokens, 2 * usage.totalTokens);
});

test('automatic compact does not consume business maxSteps quota across multi-step tool wakes', async () => {
  const ctx = context(history(30));
  ctx.capabilities = [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} }, readOnly: true }];
  let invoked = 0;
  ctx.invoke = async () => { invoked++; return { ok: true }; };
  let summaryCalls = 0;
  let businessCalls = 0;
  const runner = new LlmRunner({
    contextWindowTokens: () => 32_000,
    complete: async req => {
      if (req.summaryTokens) {
        summaryCalls++;
        return reply('compact summary');
      }
      businessCalls++;
      assert.equal(req.messages[req.replayFrom!]?.source?.id, 'next', 'replay excludes compact prefix and retained old wake');
      if (businessCalls === 1) {
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'tc-1', name: 'read', arguments: '{}' }] },
          usage,
        };
      }
      return reply('two full business steps completed');
    },
  }, { maxSteps: 2 });

  const result = await runner.run(ctx);
  assert.equal(summaryCalls, 1, 'auto compaction must run once');
  assert.equal(businessCalls, 2, 'member must still get all 2 business model steps under maxSteps:2');
  assert.equal(invoked, 1);
  assert.equal(result.yieldReason, 'max_steps', 'quota is reached only after both business steps');
  assert.equal(result.text, 'two full business steps completed');
  assert.equal(Boolean(result.compact), true);
});

test('unknown window recovers once from overflow and never repeats unchanged input on summary failure', async () => {
  for (const success of [true, false]) {
    const requests: ModelRequest[] = [];
    const events: RuntimeEvent[] = [];
    const ctx = context();
    ctx.emit = event => { events.push(event); };
    const result = await new LlmRunner({ complete: async request => {
      requests.push(request);
      if (requests.length === 1) throw new Error('context_length_exceeded');
      return reply(request.summaryTokens ? (success ? 'summary' : '') : 'recovered');
    } }, { maxSteps: 2 }).run(ctx);
    assert.equal(events.find(event => event.type === 'context.compact')?.data?.reason, 'overflow');
    assert.equal(requests.length, success ? 3 : 2);
    if (success) assert.equal(result.text, 'recovered');
    else assert.match(result.error!, /context_length/);
  }
});

test('runtime persists compact state across hydrate and clears it with history reset', async () => {
  let snapshot: JsonObject = {};
  const capabilities = [...createOrgCapabilities(), { name: 'restore', aliases: ['org.restore'], description: '', parameters: {}, execute: async () => ({}) }];
  const requests: ModelRequest[] = [];
  const runner = fixtureRunner({ contextWindowTokens: () => 32000, complete: async req => {
    requests.push(req);
    return req.summaryTokens ? reply('saved summary') : {
      message: { role: 'assistant', content: null, toolCalls: [{ id: 'ask', name: 'send', arguments: '{"to":"user","content":"continue?"}' }, { id: 'sleep', name: 'sleep', arguments: '{}' }] }, usage,
    };
  } });
  const runtime = new Runtime({ workspace: '.', capabilities, persistState: state => { snapshot = state; },
    runner: { run: ctx => runner.run({ ...ctx, history: history() }) } });
  await runtime.start({ name: 'one', instructions: 'work', model: 'm', capabilities: ['send', 'sleep', 'restore', 'members'].map(name => ({ name, delegable: true })) });
  assert.equal((await runtime.run()).status, 'completed');
  assert.equal(runtime.getUserMessages()[0]?.content, 'continue?');
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests[0]!.messages), /Contacts: user/);
  assert.match(requests[1]!.messages.at(-1)!.content!, /^Contacts: user$/m);
  assert.doesNotMatch(JSON.stringify(snapshot), /Contacts: user/);
  let checked = false;
  const resumed = Runtime.hydrate(JSON.parse(JSON.stringify(snapshot)), { workspace: '.', capabilities, runner: { async run(ctx) {
    const id = ctx.minion.id;
    if (!checked) {
      assert.equal(restoreCompact(ctx.history, ctx.minion.compact)?.summary, 'saved summary');
      assert.doesNotMatch(JSON.stringify(await ctx.invoke('members', { id })), /saved summary/);
      checked = true;
      resumed.resetHistory(id, id, 'retry');
      return { history: ctx.history, compact: ctx.minion.compact };
    }
    assert.equal(ctx.minion.compact, undefined);
    assert.equal(ctx.history.length, 0);
    await ctx.invoke('send', { to: 'user', content: 'done' });
    await ctx.invoke('sleep', {});
    return {};
  } } });
  assert.equal((await resumed.continueRun('yes')).status, 'completed');
  assert.ok(checked);
  assert.equal(resumed.list()[0]!.compact, undefined);
});

const compactReply = {
  choices: [{ message: { role: 'assistant', content: 'ok' } }],
  output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
  content: [{ type: 'text', text: 'ok' }],
  candidates: [{ content: { parts: [{ text: 'ok' }] } }],
};

test('Compact sends the planned ceiling or a tighter model/transport cap on all protocols', async () => {
  for (const [contextWindowTokens, maxTokens, native, expected] of [
    [32000, 8192, 8192, 1024], [96000, 8192, 8192, 1920], [32000, 512, 8192, 512], [32000, 8192, 768, 768],
  ] as const) {
    for (const [protocol, field, requestOptions] of [
      ['openai-chat', 'max_completion_tokens', { max_completion_tokens: native }],
      ['openai-responses', 'max_output_tokens', { max_output_tokens: native }],
      ['anthropic-messages', 'max_tokens', { max_tokens: native }],
      ['google-gemini', 'maxOutputTokens', { generationConfig: { maxOutputTokens: native, thinkingConfig: { thinkingBudget: 4096 } } }],
    ] as const) {
      const original = structuredClone(requestOptions);
      let body: JsonObject = {};
      const adapter = new OpenAIAdapter({ m: {
        model: 'm', protocol, stream: false, contextWindowTokens, maxTokens, requestOptions, thinkingLevel: 'high',
      } }, { fetch: async (_, init) => {
        body = JSON.parse(String(init!.body));
        return Response.json(compactReply);
      } });
      const result = await new LlmRunner(adapter).compact(context(history(2)));
      assert.equal(result.applied, true, protocol);
      const generation = body.generationConfig as JsonObject | undefined;
      assert.equal((generation ?? body)[field], expected, protocol);
      if (field === 'max_completion_tokens') assert.equal(body.max_tokens, undefined);
      assert.equal(body.thinking ?? body.reasoning_effort ?? body.reasoning ?? generation?.thinkingConfig, undefined, protocol);
      assert.deepEqual(requestOptions, original);
    }
  }
});

test('all four HTTP protocols bound summary outputs independently of ordinary model requests', async t => {
  const bodies: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(compactReply));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  for (const protocol of ['openai-chat', 'openai-responses', 'anthropic-messages', 'google-gemini'] as const) {
    const adapter = new OpenAIAdapter({ m: { protocol, model: 'm', baseUrl, stream: false, maxTokens: 8192, thinkingLevel: 'high' } });
    for (const summaryTokens of [1024, undefined]) {
      const capabilities = [{ name: 'read', description: 'Read a file', parameters: { type: 'object' } }];
      await adapter.complete({ model: 'm', messages: [{ role: 'user', content: 'hi' }], capabilities, summaryTokens });
      const body = bodies.at(-1);
      const reserve = protocol === 'anthropic-messages' ? 12288 : 8192;
      assert.equal(adapter.outputReserveTokens('m'), reserve);
      const expectedMax = summaryTokens ?? reserve;
      assert.equal(body.max_tokens ?? body.max_output_tokens ?? body.generationConfig?.maxOutputTokens, expectedMax);
      if (summaryTokens) {
        assert.equal(body.tools, undefined);
        assert.equal(body.thinking ?? body.reasoning_effort ?? body.reasoning ?? body.generationConfig?.thinkingConfig, undefined);
      } else {
        assert.equal(body.tools.length, 1);
      }
    }
  }
});

test('window compaction skips a paid summary when the retained user and system text cannot fit', async () => {
  for (const role of ['system', 'user'] as const) {
    const messages = history(10);
    messages.splice(1, 0, { role, content: '留'.repeat(12000) });
    const calls: ModelRequest[] = [];
    const runner = new LlmRunner({ contextWindowTokens: () => 32000, complete: async req => {
      calls.push(req);
      return reply(req.summaryTokens ? 'summary' : 'normal');
    } }, { compact: { thresholdPercent: 50 }, maxSteps: 1 });
    const result = await runner.run(context(messages));
    assert.equal(calls.length, 1, role);
    assert.equal(result.text, 'normal');
    assert.equal(result.compact, undefined);
  }
});
