import test from 'node:test';
import assert from 'node:assert/strict';
import { Runtime } from '../src/core/runtime/index.js';
import { LlmRunner } from '../src/runners/llm-loop/index.js';
import { createOrgCapabilities } from '../src/capabilities/org/index.js';
import type { JsonObject, Message, MinionSpec, ModelAdapter, Runner, RunnerContext } from '../src/core/types/index.js';

// Failure, budget and pause semantics. Names/models are arbitrary fixtures, not roles.
const capabilities = createOrgCapabilities({ capture: async () => 's1', restore: async () => {}, diff: async () => '' });
const all = capabilities.map(({ name }) => ({ name, delegable: true }));
const only = (...names: string[]) => names.map(name => ({ name, delegable: true }));
const spec = (name: string, extra: Partial<MinionSpec> = {}): MinionSpec => ({ name, instructions: 'fixture', model: 'm', capabilities: all, initialMessage: 'begin', ...extra });
const make = (run: Runner['run'], extra: Partial<ConstructorParameters<typeof Runtime>[0]> = {}) =>
  new Runtime({ workspace: process.cwd(), runner: { run }, capabilities, ...extra });
const said = (ctx: RunnerContext, pattern: RegExp): boolean => ctx.messages.some(m => pattern.test(m.content));

test('failed child keeps its history, sleeps until messaged, and only its manager is told', async () => {
  let runtime: Runtime;
  const wakes = new Map<string, number>();
  const seen = new Map<string, Message[]>();
  let leafId = '';
  runtime = make(async ctx => {
    const name = ctx.minion.name;
    const n = (wakes.get(name) ?? 0) + 1; wakes.set(name, n);
    seen.set(name, [...(seen.get(name) ?? []), ...ctx.messages]);
    if (name === 'root') { if (n === 1) await runtime.spawn(ctx.minion.id, spec('mid', { capabilities: only('org.spawn', 'org.send', 'org.complete') })); return {}; }
    if (name === 'mid') {
      if (n === 1) { leafId = (await runtime.spawn(ctx.minion.id, spec('leaf', { capabilities: only('org.send') }))).id; return {}; }
      if (said(ctx, /failed: Model HTTP 524/)) {
        assert.equal(runtime.get(leafId).status, 'failed'); assert.match(runtime.get(leafId).lastError ?? '', /524/);
        assert.equal(wakes.get('leaf'), 1, 'failed minion is not rescheduled on its own');
        runtime.send(ctx.minion.id, leafId, 'retry please');
      }
      if (said(ctx, /^done$/)) runtime.complete(ctx.minion.id, 'delivered');
      return {};
    }
    if (n === 1) return { error: 'Model HTTP 524 origin timeout [3 attempts]', history: [{ role: 'assistant', content: 'partial work' }] };
    assert.ok(ctx.history.some(m => m.content === 'partial work'), 'history from the failed wake is kept');
    assert.ok(said(ctx, /retry please/));
    runtime.send(ctx.minion.id, ctx.minion.parentId!, 'done');
    return {};
  });
  await runtime.start(spec('root'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(wakes.get('leaf'), 2);
  assert.ok(!(seen.get('root') ?? []).some(m => /failed/.test(m.content)), 'initial minion is not bothered by a delegated failure');
  assert.equal(runtime.get(leafId).lastError, undefined, 'next successful wake clears the error');
});

test('throwing runner hands messages back in order, dead-letters after repeated failures, retire returns the rest', async () => {
  let runtime: Runtime;
  let state: JsonObject = {};
  let childId = '';
  let childWakes = 0;
  const orders: string[][] = [];
  let retired: unknown;
  runtime = make(async ctx => {
    if (ctx.minion.name === 'child') { childWakes++; orders.push(ctx.messages.map(m => m.content)); throw new Error('runner crashed'); }
    if (!childId) { childId = (await runtime.spawn(ctx.minion.id, spec('child', { capabilities: [], initialMessage: 'job-1' }))).id; return {}; }
    if (said(ctx, /failed: runner crashed/)) {
      if (childWakes < 3) runtime.send(ctx.minion.id, childId, `nudge-${childWakes}`);
      else {
        const [retire] = capabilities.filter(c => c.name === 'org.retire');
        retired = await retire!.execute({ targetId: childId }, { minionId: ctx.minion.id, workspace: '', signal: ctx.signal, runtime, emit: () => {} });
        runtime.complete(ctx.minion.id, 'gave up honestly');
      }
    }
    return {};
  }, { persistState: s => { state = s; } });
  await runtime.start(spec('root'));
  assert.equal((await runtime.run()).status, 'completed');
  assert.deepEqual(orders, [['job-1'], ['job-1', 'nudge-1'], ['job-1', 'nudge-1', 'nudge-2']]);
  const letters = state.deadLetters as Array<{ content: string; reason: string }>;
  assert.deepEqual(letters.map(l => l.content), ['job-1', 'nudge-1', 'nudge-2']);
  assert.match(letters[0]!.reason, /3 failed wakes/); assert.match(letters[1]!.reason, /retired/);
  assert.deepEqual((retired as any).undelivered.map((m: any) => m.content), ['nudge-1', 'nudge-2']);
});

test('token budget warns first, then drains: in-flight sends are queued, no new wakes or spawns start', async () => {
  let runtime: Runtime;
  let state: JsonObject = {};
  const rootMessages: string[] = [];
  let rootWakes = 0;
  let warned!: () => void;
  const rootSawWarning = new Promise<void>(resolve => { warned = resolve; });
  runtime = make(async ctx => {
    if (ctx.minion.name === 'root') {
      rootWakes++;
      rootMessages.push(...ctx.messages.map(m => m.content));
      if (rootWakes === 1) {
        ctx.emit({ type: 'model.complete', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } });
        await runtime.spawn(ctx.minion.id, spec('worker', { capabilities: only('org.send', 'org.spawn'), initialMessage: 'work' }));
      } else warned();
      return {};
    }
    await rootSawWarning;
    ctx.emit({ type: 'model.complete', usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 } });
    assert.equal(ctx.yieldRequested?.(), 'maxTokens');
    await ctx.invoke('org.send', { toId: ctx.minion.parentId!, content: 'result in out.md' });
    await assert.rejects(ctx.invoke('org.spawn', { name: 'late', instructions: 'x', model: 'm', capabilities: [] }), /budget/i);
    return {};
  }, { limits: { maxTokens: 100, warnTokens: 50 }, persistState: s => { state = s; } });
  await runtime.start(spec('root'));
  const result = await runtime.run();
  assert.equal(result.status, 'stopped'); assert.equal(result.reason, 'maxTokens'); assert.equal(result.usage.totalTokens, 110);
  assert.ok(rootMessages.some(m => /Token budget notice: 60 of 100/.test(m)), 'initial minion was warned before the limit');
  assert.equal(rootWakes, 2, 'no new wake after the limit');
  assert.ok((state.queuedMessages as any[]).some(m => m.content === 'result in out.md'), 'drained send is kept, not skipped');
  assert.equal(runtime.list().length, 2);
});

test('resume wakes minions whose work was interrupted by a user question', async () => {
  let runtime: Runtime;
  const childMessages: string[][] = [];
  let rootWakes = 0;
  runtime = make(async ctx => {
    if (ctx.minion.name === 'child') {
      childMessages.push(ctx.messages.map(m => m.content));
      if (childMessages.length === 1) {
        runtime.send(ctx.minion.id, ctx.minion.parentId!, 'need a decision');
        await new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }));
        return {};
      }
      runtime.send(ctx.minion.id, ctx.minion.parentId!, 'done');
      return {};
    }
    rootWakes++;
    if (rootWakes === 1) await runtime.spawn(ctx.minion.id, spec('child', { capabilities: only('org.send') }));
    else if (said(ctx, /need a decision/)) runtime.askUser(ctx.minion.id, 'Which option?');
    else if (said(ctx, /^done$/)) runtime.complete(ctx.minion.id, 'ok');
    return {};
  });
  await runtime.start(spec('root'));
  assert.equal((await runtime.run()).status, 'waiting');
  assert.equal((await runtime.resume('option B')).status, 'completed');
  assert.equal(childMessages.length, 2);
  assert.match(childMessages[1]!.join('\n'), /interrupted while the user was asked/);
});

test('retiring a minion mid-wake returns the work it was holding', async () => {
  let runtime: Runtime;
  let retired: any;
  runtime = make(async ctx => {
    if (ctx.minion.name === 'slow') {
      runtime.send(ctx.minion.id, ctx.minion.parentId!, 'started');
      await new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }));
      return { history: [{ role: 'assistant', content: 'stale' }] };
    }
    if (said(ctx, /^started$/)) {
      const slow = runtime.list().find(m => m.name === 'slow')!;
      retired = await runtime.retire(ctx.minion.id, slow.id);
      runtime.complete(ctx.minion.id, 'reassigned');
    } else await runtime.spawn(ctx.minion.id, spec('slow', { capabilities: only('org.send'), initialMessage: 'translate chapter 3' }));
    return {};
  });
  await runtime.start(spec('root'));
  assert.equal((await runtime.run()).status, 'completed');
  assert.deepEqual(retired.inProgress.map((m: Message) => m.content), ['translate chapter 3']);
  assert.deepEqual(retired.undelivered, []);
  assert.ok(!runtime.list().find(m => m.name === 'slow')!.history.some(m => m.content === 'stale'), 'stale wake result is discarded');
});

test('deadlock notice lists members with their last reply or error', async () => {
  let runtime: Runtime;
  let notice = '';
  runtime = make(async ctx => {
    if (ctx.minion.name === 'waiter') return { text: 'Waiting for data.json from the fetcher' };
    const deadlock = ctx.messages.find(m => /All minions are idle/.test(m.content));
    if (deadlock) { notice = deadlock.content; runtime.complete(ctx.minion.id, 'partial'); }
    else await runtime.spawn(ctx.minion.id, spec('waiter', { capabilities: [] }));
    return {};
  });
  await runtime.start(spec('root'));
  assert.equal((await runtime.run()).status, 'completed');
  assert.match(notice, /Members:\n- minion-1 "waiter" idle; last reply: Waiting for data\.json/);
});

test('LlmRunner sees budget warning on the next step within the same wake', async () => {
  let step = 0;
  let sawWarning = false;
  const adapter: ModelAdapter = {
    async complete(req) {
      step++;
      if (step === 1) {
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'c1', name: 'org.list', arguments: '{}' }] },
          usage: { inputTokens: 60, outputTokens: 25, totalTokens: 85 },
        };
      }
      sawWarning = req.messages.some(m => m.role === 'user' && /Token budget notice: 85 of 100/.test(m.content ?? ''));
      return {
        message: { role: 'assistant', content: null, toolCalls: [{ id: 'c2', name: 'org.complete', arguments: JSON.stringify({ output: 'wrapped up' }) }] },
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      };
    },
  };
  const runtime = new Runtime({ workspace: process.cwd(), runner: new LlmRunner(adapter), capabilities, limits: { maxTokens: 100, warnTokens: 80 } });
  await runtime.start(spec('root'));
  const result = await runtime.run();
  assert.equal(sawWarning, true, 'model must receive budget.warning before step 2 in the same wake');
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'wrapped up');
});

test('LlmRunner checkpoints completed steps mid-wake and injects live teamSummary when teammates exist', async () => {
  let step = 0;
  let persistedMidWake = 0;
  let sawTeamSummary = false;
  let latestState: any = null;
  const adapter: ModelAdapter = {
    async complete(req) {
      step++;
      if (step === 1) {
        return {
          message: {
            role: 'assistant',
            content: 'spawning helper',
            toolCalls: [{ id: 's1', name: 'org.spawn', arguments: JSON.stringify({ name: 'helper', model: 'm', instructions: 'help', capabilities: ['org.send'], initialMessage: 'hi' }) }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (req.messages[0]?.content?.includes('Current actor: initial')) {
        // Flush pending microtasks so Runtime's serialized persistState callback completes, matching async I/O.
        await new Promise(resolve => setImmediate(resolve));
        persistedMidWake = latestState?.minions?.[0]?.history?.length ?? 0;
        sawTeamSummary = /Live teammates:.*helper/.test(req.messages[0]?.content ?? '');
        assert.match(req.messages[0]?.content ?? '', /Delegable capabilities:.*org\.spawn/);
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'done', name: 'org.complete', arguments: JSON.stringify({ output: 'ok' }) }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return { message: { role: 'assistant', content: 'helper idle' }, usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } };
    },
  };
  const runtime = new Runtime({
    workspace: process.cwd(),
    runner: new LlmRunner(adapter),
    capabilities,
    persistState: state => { latestState = state; },
  });
  await runtime.start(spec('initial'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.ok(persistedMidWake >= 3, `expected mid-wake checkpointed history >= 3 messages, got ${persistedMidWake}`);
  assert.equal(sawTeamSummary, true, 'expected Live teammates summary in step 2 system prompt');
});

test('org.wait batches fan-in reports into one coordinator wake and org.send(yield:true) skips trailing model step', async () => {
  const requestsByActor = new Map<string, number>();
  let rootSecondWakeMessages: string[] = [];
  const adapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      const actor = sys.match(/Current actor: (\S+)/)?.[1] ?? 'unknown';
      const n = (requestsByActor.get(actor) ?? 0) + 1;
      requestsByActor.set(actor, n);
      if (actor === 'initial' && n === 1) {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [
              { id: 'sp1', name: 'org.spawn', arguments: JSON.stringify({ name: 'w1', model: 'm', instructions: 'do 1', capabilities: ['org.send'], initialMessage: 'go 1' }) },
              { id: 'sp2', name: 'org.spawn', arguments: JSON.stringify({ name: 'w2', model: 'm', instructions: 'do 2', capabilities: ['org.send'], initialMessage: 'go 2' }) },
              { id: 'wt', name: 'org.wait', arguments: '{}' },
            ],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (actor === 'w1' || actor === 'w2') {
        if (actor === 'w2') await new Promise(resolve => setTimeout(resolve, 15));
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: `send-${actor}`, name: 'org.send', arguments: JSON.stringify({ toId: 'minion-0', content: `${actor} done`, yield: true }) }],
          },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      if (actor === 'initial' && n === 2) {
        rootSecondWakeMessages = req.messages.filter(m => m.role === 'user').map(m => m.content ?? '');
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'done', name: 'org.complete', arguments: JSON.stringify({ output: 'all batched' }) }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      throw new Error(`Unexpected extra model request for ${actor} (#${n})`);
    },
  };
  const runtime = new Runtime({ workspace: process.cwd(), runner: new LlmRunner(adapter), capabilities });
  await runtime.start(spec('initial'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'all batched');
  // Coordinator needed only 2 requests total (spawn+wait, then complete); each worker needed only 1 (send+yield).
  assert.equal(requestsByActor.get('initial'), 2);
  assert.equal(requestsByActor.get('w1'), 1);
  assert.equal(requestsByActor.get('w2'), 1);
  assert.ok(rootSecondWakeMessages.some(m => m.includes('w1 done')) && rootSecondWakeMessages.some(m => m.includes('w2 done')));
});

test('budget.warning alerts active worker without prematurely breaking coordinator org.wait', async () => {
  let rootWakes = 0;
  let workerSawWarning = false;
  let rootSawWarning = false;
  let workerSteps = 0;
  const adapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      if (sys.includes('Current actor: initial')) {
        rootWakes++;
        if (rootWakes === 1) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                { id: 'sp', name: 'org.spawn', arguments: JSON.stringify({ name: 'w1', model: 'm', instructions: 'work', capabilities: ['org.list', 'org.send'], initialMessage: 'go' }) },
                { id: 'wt', name: 'org.wait', arguments: '{}' },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        rootSawWarning = req.messages.some(m => m.role === 'user' && /Token budget notice/.test(m.content ?? ''));
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'done', name: 'org.complete', arguments: JSON.stringify({ output: 'ok' }) }] },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      workerSteps++;
      if (workerSteps === 1) {
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'l1', name: 'org.list', arguments: '{}' }] },
          usage: { inputTokens: 60, outputTokens: 10, totalTokens: 70 },
        };
      }
      workerSawWarning = req.messages.some(m => m.role === 'user' && /Token budget notice/.test(m.content ?? ''));
      return {
        message: { role: 'assistant', content: null, toolCalls: [{ id: 's1', name: 'org.send', arguments: JSON.stringify({ toId: 'minion-0', content: 'done', yield: true }) }] },
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      };
    },
  };
  const runtime = new Runtime({ workspace: process.cwd(), runner: new LlmRunner(adapter), capabilities, limits: { maxTokens: 100, warnTokens: 80 } });
  await runtime.start(spec('initial'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(rootWakes, 2, 'coordinator must only wake once after worker finishes, not prematurely on budget.warning');
  assert.equal(workerSawWarning, true);
  assert.equal(rootSawWarning, true);
});
