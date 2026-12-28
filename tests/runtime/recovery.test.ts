import test from 'node:test';
import assert from 'node:assert/strict';
import { Runtime } from '../../src/core/runtime/index.js';
import { LlmRunner } from '../../src/runners/llm-loop/index.js';
import { fixtureRunner } from './fixture-runner.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import type { JsonObject, Message, MinionSpec, ModelAdapter, Runner, RunnerContext, RuntimeEvent } from '../../src/core/types/index.js';

// Failure, budget and pause semantics. Names/models are arbitrary fixtures, not roles.
// Local RuntimePort test stubs for optional pause-on-question / hard-complete Runtime methods.
const legacyRuntimePortCaps = [
  {
    name: 'org.ask_user',
    description: 'Pause and ask user',
    parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    execute: async (args: JsonObject, ctx: import('../../src/core/types/index.js').CapabilityContext) => {
      ctx.runtime.askUser(ctx.minionId, String(args.question ?? ''));
      return { waiting: true };
    },
  },
  {
    name: 'org.complete',
    description: 'Complete run',
    parameters: { type: 'object', properties: { output: { type: 'string' } }, required: ['output'] },
    execute: async (args: JsonObject, ctx: import('../../src/core/types/index.js').CapabilityContext) => {
      ctx.runtime.complete(ctx.minionId, String(args.output ?? ''));
      return { completed: true };
    },
  },
];
const capabilities = [
  ...createOrgCapabilities({ capture: async () => 's1', restore: async () => {}, diff: async () => '' }),
  ...legacyRuntimePortCaps,
];
const all = capabilities.map(({ name }) => ({ name, delegable: true }));
const only = (...names: string[]) => [...new Set([...names, 'sleep'])].map(name => ({ name, delegable: true }));
const spec = (name: string, extra: Partial<MinionSpec> = {}): MinionSpec => ({ name, instructions: 'fixture', model: 'm', capabilities: all, initialMessage: 'begin', ...extra });
const make = (run: Runner['run'], extra: Partial<ConstructorParameters<typeof Runtime>[0]> = {}) =>
  new Runtime({ workspace: process.cwd(), runner: { async run(ctx) {
    const result = await run(ctx);
    // Direct Runner fixtures model one complete wake unless they fail, abort, or explicitly sleep.
    if (!ctx.signal.aborted && result.error === undefined && !ctx.sleepRequested?.() && !ctx.yieldRequested?.()
      && ctx.capabilities.some(capability => capability.name === 'sleep')) {
      await ctx.invoke('sleep', {});
    }
    return result;
  } }, capabilities, ...extra });
const said = (ctx: RunnerContext, pattern: RegExp): boolean => ctx.messages.some(m => pattern.test(m.content));
// Model inputs that a fixture has processed before askUser/complete aborts in-flight wakes.
const acknowledge = (ctx: RunnerContext) => ctx.checkpoint!([
  ...ctx.history,
  ...ctx.messages.map(({ id, from, content }) => ({ role: 'user' as const, content, source: { id, from } })),
]);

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
        const [retire] = capabilities.filter(c => c.name === 'retire');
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

  runtime = make(async ctx => {
    if (ctx.minion.name === 'root') {
      rootWakes++;
      rootMessages.push(...ctx.messages.map(m => m.content));
      if (rootWakes === 1) {
        ctx.emit({ type: 'model.complete', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } });
        rootMessages.push(...ctx.drainMessages!().map(m => m.content));
        await runtime.spawn(ctx.minion.id, spec('worker', { capabilities: only('org.send', 'org.spawn'), initialMessage: 'work' }));
      }
      return {};
    }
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
  assert.equal(rootWakes, 1, 'no new wake after the limit');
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
        acknowledge(ctx);
        runtime.send(ctx.minion.id, ctx.minion.parentId!, 'need a decision');
        await new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }));
        return {};
      }
      runtime.send(ctx.minion.id, ctx.minion.parentId!, 'done');
      return {};
    }
    rootWakes++;
    if (rootWakes === 1) await runtime.spawn(ctx.minion.id, spec('child', { capabilities: only('org.send') }));
    else if (said(ctx, /need a decision/)) {
      acknowledge(ctx);
      runtime.askUser(ctx.minion.id, 'Which option?');
    }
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

test('recovery for a paused member lists the member without leaking prose or prescribing delivery', async () => {
  let notice = '';
  const runtime: Runtime = new Runtime({ workspace: '.', capabilities, runner: { async run(ctx) {
    if (ctx.minion.name === 'waiter') return { text: 'Waiting for data.json from the fetcher', yieldReason: 'max_steps' };
    const deadlock = ctx.messages.find(m => m.from === 'system' && m.content.includes('unresolved'));
    if (deadlock) {
      notice = deadlock.content;
      await runtime.retire(ctx.minion.id, 'waiter');
    } else await runtime.spawn(ctx.minion.id, spec('waiter', { capabilities: only('sleep') }));
    await ctx.invoke('sleep', {});
    return {};
  } } });
  await runtime.start(spec('root'));
  assert.equal((await runtime.run()).status, 'completed');
  assert.match(notice, /Members:\n- waiter \(idle\)/);
  assert.doesNotMatch(notice, /Waiting for data\.json|reply to "user"/i);
  assert.deepEqual(runtime.getUserMessages(), []);
});

test('LlmRunner sees budget warning on the next step within the same wake', async () => {
  let step = 0;
  let sawWarning = false;
  const adapter: ModelAdapter = {
    async complete(req) {
      step++;
      if (step === 1) {
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'c1', name: 'members', arguments: '{}' }] },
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
  const runtime = new Runtime({ workspace: process.cwd(), runner: fixtureRunner(adapter), capabilities, limits: { maxTokens: 100, warnTokens: 80 } });
  await runtime.start(spec('root'));
  const result = await runtime.run();
  assert.equal(sawWarning, true, 'model must receive budget.warning before step 2 in the same wake');
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'wrapped up');
});

test('LlmRunner checkpoints completed steps mid-wake, keeps system prompt stable across steps, and attaches live teamSummary at wire tail', async () => {
  let step = 0;
  let persistedMidWake = 0;
  let sawTeamSummaryAtTail = false;
  let step1System = '';
  let step2System = '';
  let latestState: any = null;
  const adapter: ModelAdapter = {
    async complete(req) {
      step++;
      if (step === 1) {
        step1System = req.messages[0]?.content ?? '';
        return {
          message: {
            role: 'assistant',
            content: 'spawning helper',
            toolCalls: [{ id: 's1', name: 'spawn', arguments: JSON.stringify({ name: 'helper', model: 'm', instructions: 'help', capabilities: ['org.send', 'sleep'], initialMessage: 'hi' }) }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (req.messages[0]?.content?.includes('Current actor: initial')) {
        // Flush pending microtasks so Runtime's serialized persistState callback completes, matching async I/O.
        await new Promise(resolve => setImmediate(resolve));
        persistedMidWake = latestState?.minions?.[0]?.history?.length ?? 0;
        step2System = req.messages[0]?.content ?? '';
        sawTeamSummaryAtTail = /Live teammates:.*helper/.test(req.messages.at(-1)?.content ?? '');
        assert.match(step2System, /Delegable capabilities:.*spawn/);
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'done', name: 'org.complete', arguments: JSON.stringify({ output: 'ok' }) }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return { message: { role: 'assistant', content: 'helper idle', toolCalls: [{ id: 'sleep-helper', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } };
    },
  };
  const runtime = new Runtime({
    workspace: process.cwd(),
    runner: fixtureRunner(adapter),
    capabilities,
    persistState: state => { latestState = state; },
  });
  await runtime.start(spec('initial'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.ok(persistedMidWake >= 3, `expected mid-wake checkpointed history >= 3 messages, got ${persistedMidWake}`);
  assert.equal(step2System, step1System, 'system prompt must stay byte-identical across steps for KV prefix caching');
  assert.equal(sawTeamSummaryAtTail, true, 'expected Live teammates summary at the tail wire message');
});

test('org.wait batches explicit reports into one coordinator wake and sleep skips trailing model step', async () => {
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
              { id: 'sp1', name: 'spawn', arguments: JSON.stringify({ name: 'w1', model: 'm', instructions: 'do 1', capabilities: ['org.send', 'sleep'], initialMessage: 'go 1' }) },
              { id: 'sp2', name: 'spawn', arguments: JSON.stringify({ name: 'w2', model: 'm', instructions: 'do 2', capabilities: ['org.send', 'sleep'], initialMessage: 'go 2' }) },
              { id: 'wt', name: 'wait', arguments: '{}' },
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
            toolCalls: [{ id: `send-${actor}`, name: 'send', arguments: JSON.stringify({ toId: 'minion-0', content: `${actor} done` }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }],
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
  const runtime = new Runtime({ workspace: process.cwd(), runner: fixtureRunner(adapter), capabilities });
  await runtime.start(spec('initial'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'all batched');
  // Coordinator needed only 2 requests total (spawn+wait, then complete); each worker needed only 1 (send+sleep).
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
                { id: 'sp', name: 'spawn', arguments: JSON.stringify({ name: 'w1', model: 'm', instructions: 'work', capabilities: ['org.list', 'org.send', 'sleep'], initialMessage: 'go' }) },
                { id: 'wt', name: 'wait', arguments: '{}' },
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
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'l1', name: 'members', arguments: '{}' }] },
          usage: { inputTokens: 60, outputTokens: 10, totalTokens: 70 },
        };
      }
      workerSawWarning = req.messages.some(m => m.role === 'user' && /Token budget notice/.test(m.content ?? ''));
      assert.ok(req.messages.every(m => !/without extra checks/i.test(m.content ?? '')), 'budget notices must not nudge models to skip verification');
      return {
        message: { role: 'assistant', content: null, toolCalls: [{ id: 's1', name: 'send', arguments: JSON.stringify({ toId: 'minion-0', content: 'done' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }] },
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      };
    },
  };
  const runtime = new Runtime({ workspace: process.cwd(), runner: fixtureRunner(adapter), capabilities, limits: { maxTokens: 100, warnTokens: 80 } });
  await runtime.start(spec('initial'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(rootWakes, 2, 'coordinator must only wake once after worker finishes, not prematurely on budget.warning');
  assert.equal(workerSawWarning, true);
  assert.equal(rootSawWarning, true);

  // Part 2: If a worker explicitly sleeps on the exact step warnTokens fires,
  // its unread transientNotice must be dropped so it goes idle and settles downstream waitFor immediately.
  let finisherCalls = 0;
  const finishAdapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      if (sys.includes('Current actor: root2')) {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 'team-1',
              name: 'spawn_team',
              arguments: JSON.stringify({
                stepBack: true,
                members: [
                  { name: 'writer', model: 'm', instructions: 'write', capabilities: ['org.send', 'sleep'] },
                  { name: 'verifier', model: 'm', instructions: 'verify', waitFor: ['writer'], capabilities: ['send', 'sleep'], contacts: ['user'] },
                ],
              }),
            }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (sys.includes('Current actor: writer')) {
        finisherCalls++;
        // Crosses warnTokens (80) on the sleep step.
        return {
          message: { role: 'assistant', content: 'draft ready', toolCalls: [{ id: 'sleep-writer', name: 'sleep', arguments: '{}' }] },
          usage: { inputTokens: 60, outputTokens: 10, totalTokens: 70 },
        };
      }
      return {
        message: { role: 'assistant', content: null, toolCalls: [
          { id: 'ok', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'settled cleanly' }) },
          { id: 'sleep-verifier', name: 'sleep', arguments: '{}' },
        ] },
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      };
    },
  };
  const rt2 = new Runtime({ workspace: process.cwd(), runner: fixtureRunner(finishAdapter), capabilities, limits: { maxTokens: 120, warnTokens: 80 } });
  await rt2.start(spec('root2'));
  const res2 = await rt2.run();
  assert.equal(res2.status, 'completed');
  assert.equal(res2.output, 'settled cleanly');
  assert.equal(finisherCalls, 1, 'finished worker must go idle instead of re-waking on transient budget notice');
});

test('recursive 3-level org.wait keeps root asleep while sub-lead is waiting on leaf workers, and propagates availableModels', async () => {
  let rootWakes = 0;
  let leadWakes = 0;
  let leadSawModels = false;
  let leadStatusDuringWait = '';
  let runtime!: Runtime;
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
                {
                  id: 'sp-lead',
                  name: 'spawn',
                  arguments: JSON.stringify({
                    name: 'lead',
                    model: 'primary',
                    instructions: 'manage workers',
                    capabilities: [
                      { name: 'spawn', delegable: false },
                      { name: 'wait', delegable: false },
                      { name: 'send', delegable: true },
                      { name: 'sleep', delegable: true },
                    ],
                    initialMessage: 'run team',
                  }),
                },
                { id: 'wt-root', name: 'wait', arguments: '{}' },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        assert.ok(req.messages.some(m => m.role === 'user' && /lead summary: w1\+w2 done/.test(m.content ?? '')), 'root must wake only after lead reports final summary');
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'done', name: 'org.complete', arguments: JSON.stringify({ output: '3-level ok' }) }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (sys.includes('Current actor: lead')) {
        leadWakes++;
        if (leadWakes === 1) {
          leadSawModels = /Available model aliases: primary, fast/.test(sys);
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                { id: 'sp-w1', name: 'spawn', arguments: JSON.stringify({ name: 'w1', model: 'fast', instructions: 'leaf 1', capabilities: ['org.send', 'sleep'], initialMessage: 'do 1' }) },
                { id: 'sp-w2', name: 'spawn', arguments: JSON.stringify({ name: 'w2', model: 'fast', instructions: 'leaf 2', capabilities: ['org.send', 'sleep'], initialMessage: 'do 2' }) },
                { id: 'wt-lead', name: 'wait', arguments: '{}' },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'lead-report', name: 'send', arguments: JSON.stringify({ toId: 'minion-0', content: 'lead summary: w1+w2 done' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (sys.includes('Current actor: w1') || sys.includes('Current actor: w2')) {
        await new Promise(resolve => setTimeout(resolve, 15));
        const lead = runtime.list().find(m => m.name === 'lead')!;
        if (!leadStatusDuringWait) leadStatusDuringWait = lead.status;
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'w-rep', name: 'send', arguments: JSON.stringify({ toId: 'minion-1', content: 'leaf ok' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }] },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      throw new Error(`Unexpected actor: ${sys.slice(0, 80)}`);
    },
  };
  runtime = new Runtime({ workspace: process.cwd(), runner: fixtureRunner(adapter), capabilities, validModels: ['primary', 'fast'] });
  await runtime.start(spec('initial', { model: 'primary' }));
  // Unknown model alias fails fast without consuming a minion slot.
  await assert.rejects(runtime.spawn(runtime.rootId, spec('bad', { model: 'nonexistent' })), /Unknown model alias "nonexistent"/);
  assert.equal(runtime.list().length, 1);
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, '3-level ok');
  assert.equal(rootWakes, 2, 'root must not wake prematurely when sub-lead enters org.wait');
  assert.equal(leadWakes, 2);
  assert.equal(leadSawModels, true, 'recursively delegated sub-lead must see Available model aliases');
  assert.equal(leadStatusDuringWait, 'waiting', 'sub-lead must report status=waiting while awaiting its workers');
});

test('org.wait reports wake status without private replies and resolves unique names for peer wiring', async () => {
  let rootWakes = 0;
  let rootSecondMessages: string[] = [];
  let peerBReceivedFromA = false;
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
                // Spawn leaf-no-send WITHOUT org.send, and two peers wired by unique name in the exact same turn!
                { id: 'sp-leaf', name: 'spawn', arguments: JSON.stringify({ name: 'solo-leaf', model: 'm', instructions: 'analyze', capabilities: ['sleep'], initialMessage: 'check X' }) },
                { id: 'sp-team', name: 'spawn_team', arguments: JSON.stringify({ members: [
                  { name: 'peer-a', model: 'm', instructions: 'notify peer-b', capabilities: ['org.send', 'sleep'], initialMessage: 'ping peer-b' },
                  { name: 'peer-b', model: 'm', instructions: 'wait for peer-a', capabilities: ['org.send', 'sleep'], contacts: ['peer-a'], waitFor: ['peer-a'], initialMessage: 'stand by' },
                ] }) },
                { id: 'wt', name: 'wait', arguments: JSON.stringify({ minionIds: ['solo-leaf', 'peer-b'] }) },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        rootSecondMessages = req.messages.filter(m => m.role === 'user').map(m => m.content ?? '');
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'done', name: 'org.complete', arguments: JSON.stringify({ output: 'merged' }) }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (sys.includes('Current actor: solo-leaf')) {
        const longReply = 'Detailed leaf findings: ' + 'X'.repeat(300) + ' END_MARKER';
        return { message: { role: 'assistant', content: longReply, toolCalls: [{ id: 'sleep-leaf', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
      }
      if (sys.includes('Current actor: peer-a')) {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'pa-send', name: 'send', arguments: JSON.stringify({ toId: 'peer-b', content: 'from-peer-a' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }],
          },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      if (sys.includes('Current actor: peer-b')) {
        const allUser = req.messages.filter(m => m.role === 'user').map(m => m.content ?? '').join('\n');
        peerBReceivedFromA = allUser.includes('from-peer-a');
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'pb-send', name: 'send', arguments: JSON.stringify({ toId: 'initial', content: 'peer-b got from-peer-a' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }],
          },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      throw new Error(`Unexpected actor: ${sys.slice(0, 80)}`);
    },
  };
  const runtime = new Runtime({ workspace: process.cwd(), runner: fixtureRunner(adapter), capabilities });
  await runtime.start(spec('initial'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(peerBReceivedFromA, true, 'same-turn contacts:["peer-a"] and toId:"peer-b" name resolution must work');
  const joined = rootSecondMessages.join('\n');
  assert.doesNotMatch(joined, /Detailed leaf findings:|END_MARKER/, 'wait must not deliver private prose');
  assert.match(joined, /peer-b got from-peer-a/, 'direct org.send message from peer-b must also be present');
  assert.doesNotMatch(joined, /peer-b.*no final reply/, 'peer-b already sent via org.send and must not be duplicated');

  // One producer, one active waiter, and two later consumers separated by a restart.
  let saved: JsonObject = {};
  const team = make(async ctx => {
    if (ctx.minion.name === 'source') { await ctx.invoke('sleep', {}); return { text: 'single result' }; }
    if (team.list().length === 1) {
      const members = ['source', 'early', 'late'].map(name => ({
        name, model: 'm', instructions: name, ...(name === 'source' ? {} : { start: 'standby' }),
      }));
      await assert.rejects(ctx.invoke('spawn_team', { members, sharedCapabilities: ['retire'] }), /not delegable/);
      assert.equal(team.list().length, 1);
      await ctx.invoke('spawn_team', { members, sharedCapabilities: ['wait', 'wait', 'send', 'sleep'] });
      assert.ok(team.list().slice(1).every(m => m.capabilities.length === 3 && m.capabilities.every(c => !c.delegable)));
      const wait = await ctx.invoke('wait', { minionIds: ['source'] }) as { waiting: boolean };
      if (!wait.waiting) team.askUser(ctx.minion.id, 'continue?');
    } else {
      assert.ok(ctx.messages.some(m => m.metadata?.waitCompletion === true || /Wait (completed|already satisfied)/.test(m.content)));
      assert.equal(team.wait(ctx.minion.id, ['source']).waiting, false);
      const early = team.list().find(m => m.name === 'early')!;
      assert.equal(team.wait(early.id, ['source']).settled?.[0]?.name, 'source');
      team.askUser(ctx.minion.id, 'continue?');
    }
    return {};
  }, { persistState: state => { saved = state; } });
  await team.start(spec('root', { capabilities: only('org.spawn_team', 'org.wait', 'org.send', 'org.ask_user', 'org.complete') }));
  const teamResult = await team.run();
  assert.equal(teamResult.status, 'waiting', JSON.stringify(team.list().map(m => ({ name: m.name, error: m.lastError }))));
  const resumed = Runtime.hydrate(JSON.parse(JSON.stringify(saved)), {
    workspace: process.cwd(), capabilities, runner: { async run(ctx) {
      const consume = (name: string) => resumed.wait(resumed.list().find(m => m.name === name)!.id, ['source']).settled;
      for (const name of ['root', 'early', 'late']) {
        const settled = consume(name);
        assert.equal(settled?.[0]?.name, 'source');
        assert.ok(!('reply' in settled![0]!), 'status queries never replay private prose');
      }
      resumed.complete(ctx.minion.id, 'replayed once');
      return {};
    } },
  });
  assert.equal((await resumed.continueRun('yes')).output, 'replayed once');
});

test('Runtime.hydrate + continueRun resumes waiting clarification, stopped token-budget, and completed multi-turn follow-up', async () => {
  // 1) Waiting run (delegated ask_user) hydrated into a fresh Runtime instance.
  let savedWaiting: JsonObject = {};
  const r1 = make(async ctx => {
    if (ctx.minion.name === 'root') {
      await r1.spawn(ctx.minion.id, spec('asker', { capabilities: only('org.ask_user', 'org.complete'), initialMessage: 'clarify' }));
      return {};
    }
    r1.askUser(ctx.minion.id, 'Output language?');
    return { history: [{ role: 'assistant', content: 'Asked user.' }] };
  }, { persistState: s => { savedWaiting = s; } });
  await r1.start(spec('root'));
  assert.equal((await r1.run()).status, 'waiting');
  assert.equal(savedWaiting.askingActor, 'minion-1');

  let hydratedWait!: Runtime;
  hydratedWait = Runtime.hydrate(savedWaiting, {
    workspace: process.cwd(), capabilities,
    runner: {
      run: async ctx => {
        assert.equal(ctx.minion.name, 'asker');
        assert.ok(ctx.history.some(m => m.content === 'Asked user.'));
        assert.ok(ctx.messages.some(m => m.content === 'Chinese'));
        hydratedWait.complete(ctx.minion.id, 'done in Chinese');
        return {};
      },
    },
  });
  const waitingLimits = hydratedWait.getLimits();
  await assert.rejects(hydratedWait.continueRun('Chinese', { targetId: 'minion-1', maxTokens: 200 }), /waiting for user input; use resume/);
  await assert.rejects(hydratedWait.continueRun('Chinese', { targetIds: ['minion-1', hydratedWait.rootId] }), /waiting for user input; use resume/);
  assert.deepEqual(hydratedWait.getLimits(), waitingLimits, 'targeted messages must not alter a pending question pause');
  const waitDone = await hydratedWait.continueRun('Chinese');
  assert.equal(waitDone.status, 'completed');
  assert.equal(waitDone.output, 'done in Chinese');

  // 2) Stopped run (maxTokens) hydrated with higher maxTokens override.
  let savedStopped: JsonObject = {};
  const r2 = make(async ctx => {
    ctx.emit({ type: 'model.complete', usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } });
    return { text: 'halfway done' };
  }, { limits: { maxTokens: 50 }, persistState: s => { savedStopped = s; } });
  await r2.start(spec('root'));
  const stopped = await r2.run();
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.reason, 'maxTokens');

  let hydratedStop!: Runtime;
  hydratedStop = Runtime.hydrate(savedStopped, {
    workspace: process.cwd(), capabilities,
    runner: {
      run: async ctx => {
        assert.ok(ctx.history.some(m => m.content === 'halfway done'));
        hydratedStop.complete(ctx.minion.id, 'finished after budget bump');
        return {};
      },
    },
  });
  await assert.rejects(hydratedStop.continueRun(), /Token budget already exhausted/);
  const stopDone = await hydratedStop.continueRun(undefined, { maxTokens: 500 });
  assert.equal(stopDone.status, 'completed');
  assert.equal(stopDone.output, 'finished after budget bump');

  // 3) Completed run hydrated for multi-turn follow-up preserving history and teammates.
  let savedCompleted: JsonObject = {};
  const r3 = make(async ctx => {
    if (ctx.minion.name === 'root') {
      await ctx.invoke('send', { to: 'user', content: 'v1 delivered' });
      return { text: 'v1 delivered' };
    }
    return {};
  }, { persistState: s => { savedCompleted = s; } });
  await r3.start(spec('root'));
  assert.equal((await r3.run()).status, 'completed');

  let hydratedFollowup!: Runtime;
  hydratedFollowup = Runtime.hydrate(savedCompleted, {
    workspace: process.cwd(), capabilities,
    runner: {
      run: async ctx => {
        assert.ok(ctx.history.some(m => m.content === 'v1 delivered'));
        assert.ok(ctx.messages.some(m => m.content === 'Shorten section 2'));
        hydratedFollowup.complete(ctx.minion.id, 'v2 delivered');
        return {};
      },
    },
  });
  await assert.rejects(hydratedFollowup.continueRun(), /requires a follow-up/i);
  const followup = await hydratedFollowup.continueRun('Shorten section 2');
  assert.equal(followup.status, 'completed');
  assert.equal(followup.output, 'v2 delivered');
});

test('autonomous team via org.spawn waitFor lets root step back while downstream deliverer auto-wakes and calls org.complete', async () => {
  const requestsByActor = new Map<string, number>();
  let delivererPrompt = '';
  let delivererTail = '';
  let armed!: () => void;
  const waitArmed = new Promise<void>(resolve => { armed = resolve; });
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
              { id: 'sp1', name: 'spawn', arguments: JSON.stringify({ name: 'worker-a', model: 'm', instructions: 'Handle A', capabilities: ['sleep'], initialMessage: 'do A' }) },
              { id: 'sp2', name: 'spawn', arguments: JSON.stringify({ name: 'worker-b', model: 'm', instructions: 'Handle B', capabilities: ['sleep'], initialMessage: 'do B' }) },
              { id: 'sp3', name: 'spawn', arguments: JSON.stringify({ name: 'deliverer', model: 'm', instructions: 'Integrate and deliver', capabilities: ['org.send', 'org.complete', 'sleep'], contacts: ['worker-a', 'worker-b'], waitFor: ['worker-a', 'worker-b'], initialMessage: 'Verify A & B and deliver.' }) },
            ],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (actor === 'initial' && n === 2) {
        // All three spawns have returned: B can finish without racing wait setup.
        armed();
        return { message: { role: 'assistant', content: 'Team assembled; stepping back.', toolCalls: [{ id: 'sleep-root', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
      }
      if (actor === 'worker-a') {
        return { message: { role: 'assistant', content: 'A finished cleanly', toolCalls: [{ id: 'sleep-a', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } };
      }
      if (actor === 'worker-b') {
        await waitArmed;
        return { message: { role: 'assistant', content: 'B finished cleanly', toolCalls: [{ id: 'sleep-b', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } };
      }
      if (actor === 'deliverer' && n === 1) {
        delivererPrompt = req.messages.filter(m => m.role === 'user').map(m => m.content ?? '').join('\n---\n');
        delivererTail = req.messages.at(-1)?.content ?? '';
        assert.match(sys, /Manager: initial/);
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'done', name: 'org.complete', arguments: JSON.stringify({ output: 'delivered by team' }) }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      throw new Error(`Unexpected request for ${actor} (#${n})`);
    },
  };
  const runtime = new Runtime({
    workspace: process.cwd(),
    runner: fixtureRunner(adapter),
    capabilities,
    touchedFiles: id => (id === 'minion-1' ? ['a.txt'] : id === 'minion-2' ? ['b.txt'] : []),
  });
  await runtime.start(spec('initial'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'delivered by team');
  // Root never woke again after assembling the team.
  assert.equal(requestsByActor.get('initial'), 2);
  assert.equal(requestsByActor.get('deliverer'), 1);
  assert.match(delivererPrompt, /Verify A & B and deliver/);
  assert.match(delivererPrompt, /Wait completed \(2 targets satisfied\)/);
  assert.doesNotMatch(delivererPrompt, /A finished cleanly|B finished cleanly/, 'private prose must not become a wait receipt');
  assert.match(delivererTail, /worker-a.*contact/);
});

test('org.spawn start:"standby" stays idle at 0 tokens until messaged, and rejects initialMessage without waitFor', async () => {
  const woken: string[] = [];
  let runtime!: Runtime;
  runtime = make(async ctx => {
    woken.push(ctx.minion.name);
    if (ctx.minion.name === 'root') {
      await assert.rejects(
        runtime.spawn(ctx.minion.id, { name: 'bad', model: 'm', instructions: 'x', capabilities: [], start: 'standby', initialMessage: 'hi' }),
        /initialMessage cannot be combined with start:"standby"/,
      );
      const helper = await runtime.spawn(ctx.minion.id, { name: 'on-call', model: 'm', instructions: 'sleep until needed', capabilities: [{ name: 'org.complete', delegable: false }], start: 'standby' });
      assert.equal(helper.status, 'idle');
      await runtime.spawn(ctx.minion.id, { name: 'trigger', model: 'm', instructions: 'call on-call', capabilities: [{ name: 'send', delegable: false }], contacts: ['on-call'] });
      return { text: 'root done' };
    }
    if (ctx.minion.name === 'trigger') {
      assert.equal(woken.includes('on-call'), false, 'standby minion must stay at 0 wakes before receiving a message');
      runtime.send(ctx.minion.id, 'on-call', 'please finish');
      return { text: 'triggered' };
    }
    if (ctx.minion.name === 'on-call') {
      assert.match(ctx.messages[0]?.content ?? '', /please finish/);
      runtime.complete(ctx.minion.id, 'on-call delivered');
      return { text: 'done' };
    }
    return {};
  });
  await runtime.start(spec('root'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'on-call delivered');
  assert.deepEqual(woken, ['root', 'trigger', 'on-call']);
});

test('org.spawn manager transfers parentId, default contact, and failure routing without waking unrelated waitFor peers early', async () => {
  let workerAttempts = 0;
  let leadSawFailure = false;
  let rootWakes = 0;
  let downstreamSawCleanFinish = false;
  let runtime!: Runtime;
  runtime = make(async ctx => {
    if (ctx.minion.name === 'root') {
      rootWakes++;
      const lead = await runtime.spawn(ctx.minion.id, {
        name: 'sub-lead', model: 'm', instructions: 'manage worker',
        capabilities: [{ name: 'send', delegable: false }, { name: 'configure', delegable: false }],
        start: 'standby',
      });
      const worker = await runtime.spawn(ctx.minion.id, {
        name: 'worker', model: 'm', instructions: 'do work', capabilities: only('sleep'),
        manager: 'sub-lead',
      });
      assert.equal(worker.parentId, lead.id);
      assert.deepEqual(worker.contacts, [lead.id], 'worker defaults to connecting to its assigned manager, not root');
      await runtime.spawn(ctx.minion.id, {
        name: 'downstream', model: 'm', instructions: 'deliver after worker succeeds',
        capabilities: [{ name: 'org.complete', delegable: false }], waitFor: ['worker'], initialMessage: 'deliver',
      });
      return { text: 'assembled' };
    }
    if (ctx.minion.name === 'worker') {
      workerAttempts++;
      if (workerAttempts === 1) return { error: 'transient failure' };
      await ctx.invoke('sleep', {});
      return { text: 'recovered output' };
    }
    if (ctx.minion.name === 'sub-lead') {
      leadSawFailure = ctx.messages.some(m => m.from === 'system' && m.content.includes('transient failure'));
      assert.equal(leadSawFailure, true);
      // sub-lead manages worker (parentId === lead.id), so configure + send retry both succeed.
      await runtime.configure(ctx.minion.id, 'worker', { instructions: 'retry carefully' });
      runtime.send(ctx.minion.id, 'worker', 'retry now');
      return { text: 'retried worker' };
    }
    if (ctx.minion.name === 'downstream') {
      downstreamSawCleanFinish = ctx.messages.some(m => m.metadata?.waitCompletion === true);
      runtime.complete(ctx.minion.id, 'all good after manager recovery');
      return { text: 'delivered' };
    }
    return {};
  });
  await runtime.start(spec('root'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'all good after manager recovery');
  assert.equal(rootWakes, 1, 'root must stay asleep while sub-lead handles its child failure');
  assert.equal(leadSawFailure, true);
  assert.equal(downstreamSawCleanFinish, true, 'downstream waitFor peer should wake only after worker actually recovers');
});

test('budget.warning routes to a waiting member with send and user contact without waking idle root', async () => {
  let rootWakes = 0;
  let delivererSawWarning = false;
  let delivererSawLiveBudget = false;
  let workerSteps = 0;
  const adapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      const actor = sys.match(/Current actor: (\S+)/)?.[1] ?? 'unknown';
      if (actor === 'initial') {
        rootWakes++;
        if (rootWakes === 1 && !req.messages.some(m => m.role === 'tool')) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                { id: 'sp1', name: 'spawn', arguments: JSON.stringify({ name: 'worker', model: 'm', instructions: 'work', capabilities: ['org.list', 'sleep'], initialMessage: 'go' }) },
                { id: 'sp2', name: 'spawn', arguments: JSON.stringify({ name: 'deliverer', model: 'm', instructions: 'deliver', capabilities: ['send', 'sleep'], contacts: ['user'], waitFor: ['worker'], initialMessage: 'wrap up' }) },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return { message: { role: 'assistant', content: 'stepping back', toolCalls: [{ id: 'sleep-root', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
      }
      if (actor === 'worker') {
        workerSteps++;
        if (workerSteps === 1) {
          await new Promise(resolve => setTimeout(resolve, 15));
          // Cross 80% warnTokens (80 of 150) mid-wake while deliverer is waiting and root is idle.
          return {
            message: { role: 'assistant', content: null, toolCalls: [{ id: 'ls', name: 'members', arguments: '{}' }] },
            usage: { inputTokens: 45, outputTokens: 15, totalTokens: 60 },
          };
        }
        return { message: { role: 'assistant', content: 'worker done', toolCalls: [{ id: 'sleep-finish', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
      }
      if (actor === 'deliverer') {
        delivererSawWarning = req.messages.some(m => (m.content ?? '').includes('Token budget notice'));
        delivererSawLiveBudget = /Budget critical: 105\/150 tokens used \(45 left\)/.test(req.messages.at(-1)?.content ?? '');
        return {
          message: { role: 'assistant', content: null, toolCalls: [
            { id: 'c', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'wrapped by deliverer' }) },
            { id: 'sleep-deliverer', name: 'sleep', arguments: '{}' },
          ] },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      throw new Error(`Unexpected actor ${actor}`);
    },
  };
  const runtime = new Runtime({ workspace: process.cwd(), runner: fixtureRunner(adapter), capabilities, limits: { maxTokens: 150, warnTokens: 80 } });
  await runtime.start(spec('initial'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'wrapped by deliverer');
  assert.equal(rootWakes, 2, 'idle root should not be woken when a waiting member can contact the user');
  assert.equal(delivererSawWarning, true);
  assert.equal(delivererSawLiveBudget, true, 'deliverer should see live remaining tokens at wire tail even after worker spent more');
});

test('org.spawn_team atomically wires forward contacts/manager/waitFor in any order and stepBack:true skips trailing root step', async () => {
  const requestsByActor = new Map<string, number>();
  let peerSawContact = false;
  let delivererPrompt = '';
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
            toolCalls: [{
              id: 'team',
              name: 'spawn_team',
              arguments: JSON.stringify({
                stepBack: true,
                members: [
                  // Intentionally list downstream deliverer FIRST to verify order-independent forward waitFor/contacts.
                  { name: 'deliverer', model: 'm', instructions: 'Integrate & deliver', capabilities: ['org.complete', 'sleep'], contacts: ['alpha', 'beta'], waitFor: ['alpha', 'beta'], initialMessage: 'Deliver once alpha & beta settle.' },
                  { name: 'alpha', model: 'm', instructions: 'Work A', capabilities: ['org.send', 'sleep'], contacts: ['beta'], initialMessage: 'do alpha' },
                  { name: 'beta', model: 'm', instructions: 'Work B', capabilities: ['sleep'], contacts: ['alpha'], manager: 'deliverer', initialMessage: 'do beta' },
                ],
              }),
            }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (actor === 'alpha') {
        peerSawContact = /beta.*contact/.test(req.messages.at(-1)?.content ?? '');
        return { message: { role: 'assistant', content: 'alpha finished', toolCalls: [{ id: 'sleep-finish', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } };
      }
      if (actor === 'beta') {
        await new Promise(resolve => setTimeout(resolve, 15));
        assert.match(sys, /Manager: deliverer/);
        return { message: { role: 'assistant', content: 'beta finished', toolCalls: [{ id: 'sleep-finish', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } };
      }
      if (actor === 'deliverer') {
        delivererPrompt = req.messages.filter(m => m.role === 'user').map(m => m.content ?? '').join('\n---\n');
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'done', name: 'org.complete', arguments: JSON.stringify({ output: 'team delivered cleanly' }) }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      throw new Error(`Unexpected extra request for ${actor} (#${n})`);
    },
  };
  const runtime = new Runtime({ workspace: process.cwd(), runner: fixtureRunner(adapter), capabilities });
  await runtime.start(spec('initial'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'team delivered cleanly');
  // Root needed ONLY 1 model request total thanks to stepBack:true!
  assert.equal(requestsByActor.get('initial'), 1);
  assert.equal(requestsByActor.get('deliverer'), 1);
  assert.equal(peerSawContact, true);
  assert.match(delivererPrompt, /Wait completed \(2 targets satisfied\)/);
  assert.doesNotMatch(delivererPrompt, /alpha finished|beta finished/);
});

test('Runtime.hydrate preserves org.wait and waitFor across delegated client-liaison org.ask_user rounds', async () => {
  let savedTurn1: JsonObject = {};
  const r1 = make(async ctx => {
    if (ctx.minion.name === 'root') {
      await r1.spawnTeam(ctx.minion.id, [
        spec('liaison', { capabilities: only('org.ask_user', 'org.send'), initialMessage: 'Interview client' }),
        spec('planner', { capabilities: only('org.complete'), waitFor: ['liaison'], initialMessage: 'Plan once liaison finishes' }),
      ], { stepBack: true });
      return {};
    }
    if (ctx.minion.name === 'liaison') {
      await new Promise(resolve => setImmediate(resolve));
      r1.askUser(ctx.minion.id, 'Headcount and budget?');
      return { history: [{ role: 'assistant', content: 'Asked round 1.' }] };
    }
    throw new Error(`Unexpected wake in turn 1: ${ctx.minion.name}`);
  }, { persistState: s => { savedTurn1 = s; } });
  await r1.start(spec('root'));
  assert.equal((await r1.run()).status, 'waiting');
  assert.equal(savedTurn1.askingActor, 'minion-1');

  // Hydrate into turn 2: planner (waitFor:['liaison']) must stay asleep until liaison finishes summarizing requirements!
  const wakeOrder: string[] = [];
  let plannerInbox = '';
  let r2!: Runtime;
  r2 = Runtime.hydrate(savedTurn1, {
    workspace: process.cwd(), capabilities,
    runner: {
      run: async ctx => {
        wakeOrder.push(ctx.minion.name);
        if (ctx.minion.name === 'liaison') {
          assert.ok(ctx.messages.some(m => m.content === '18 people, <=36k RMB'));
          await ctx.invoke('sleep', {});
          return {};
        }
        if (ctx.minion.name === 'planner') {
          plannerInbox = ctx.messages.map(m => m.content).join('\n');
          r2.complete(ctx.minion.id, 'planned from liaison brief');
          return {};
        }
        return {};
      },
    },
  });
  assert.equal(r2.get('minion-1').status, 'waiting');
  assert.equal(r2.get('minion-2').status, 'waiting');
  const done = await r2.continueRun('18 people, <=36k RMB');
  assert.equal(done.status, 'completed');
  assert.deepEqual(wakeOrder, ['liaison', 'planner']);
  assert.match(plannerInbox, /Wait completed/);
  assert.doesNotMatch(plannerInbox, /Confirmed brief/);
});

test('living-org multi-turn continueRun resets per-goal budget, retains touchedByMinion in teamSummary, and supports org.send multicast + user-defined tiered model aliases', async () => {
  let savedTurn1: JsonObject = {};
  const touched = new Map<string, string[]>([['minion-1', ['LAUNCH_POST.md']], ['minion-2', ['FAQ.md']]]);
  const seenModels = new Map<string, string>();
  const r1 = make(async ctx => {
    seenModels.set(ctx.minion.name, ctx.minion.model);
    ctx.emit({ type: 'model.complete', usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } });
    if (ctx.minion.name === 'root') {
      await r1.spawnTeam(ctx.minion.id, [
        spec('post-writer', { model: 'worker', capabilities: only('sleep'), initialMessage: 'write post' }),
        spec('faq-writer', { model: 'worker', capabilities: only('sleep'), initialMessage: 'write faq' }),
        spec('verifier', { model: 'manager', capabilities: only('org.complete'), waitFor: ['post-writer', 'faq-writer'], initialMessage: 'verify' }),
      ], { stepBack: true });
      return {};
    }
    if (ctx.minion.name === 'verifier') {
      r1.complete(ctx.minion.id, 'turn 1 done');
      return {};
    }
    return { text: `${ctx.minion.name} done` };
  }, { validModels: ['planner', 'manager', 'worker'], limits: { maxTokens: 350, warnTokens: 320 }, touchedFiles: id => touched.get(id) ?? [], persistState: s => { savedTurn1 = s; } });
  await r1.start(spec('root', { model: 'planner' }));
  const res1 = await r1.run();
  assert.equal(res1.status, 'completed');
  assert.equal(res1.usage.totalTokens, 400); // Exceeded 350 on final step in Turn 1!
  assert.equal(seenModels.get('root'), 'planner');
  assert.equal(seenModels.get('post-writer'), 'worker');
  assert.equal(seenModels.get('verifier'), 'manager');

  // Turn 2: Hydrate completed state where Turn 1 used 400/350 tokens — continueRun MUST start a fresh per-goal budget window,
  // expose owned files in teamSummary, and allow org.send({ toIds }) multicast + org.configure model alias tier!
  let rootSummaryOnTurn2 = '';
  const turn2Wakes: string[] = [];
  let r2!: Runtime;
  r2 = Runtime.hydrate(savedTurn1, {
    workspace: process.cwd(), capabilities,
    validModels: ['planner', 'manager', 'worker'],
    runner: {
      run: async ctx => {
        turn2Wakes.push(ctx.minion.name);
        if (ctx.minion.name === 'root') {
          rootSummaryOnTurn2 = ctx.teamSummary?.() ?? '';
          await r2.configure(ctx.minion.id, 'post-writer', { model: 'manager' });
          await ctx.invoke('org.send', { toIds: ['post-writer', 'faq-writer'], content: 'Update pricing to $12/mo' });
          await ctx.invoke('sleep', {});
          return {};
        }
        if (ctx.minion.name === 'post-writer') {
          assert.equal(ctx.minion.model, 'manager');
          return { text: 'post updated' };
        }
        if (ctx.minion.name === 'faq-writer') {
          r2.complete('minion-0', 'turn 2 delivered');
          return { text: 'faq updated' };
        }
        return {};
      },
    },
  });
  const res2 = await r2.continueRun('Pricing changed to $12/mo');
  assert.equal(res2.status, 'completed');
  assert.equal(res2.output, 'turn 2 delivered');
  assert.match(rootSummaryOnTurn2, /post-writer \([^)]*files: LAUNCH_POST\.md/);
  assert.match(rootSummaryOnTurn2, /faq-writer \([^)]*files: FAQ\.md/);
  assert.ok(turn2Wakes.includes('post-writer') && turn2Wakes.includes('faq-writer'));
});

test('waitMode:"any" wakes on first settled racer while cancelling slow straggler via org.retire, and org.configure preserves manager link + re-arms waitFor', async () => {
  let slowAborted = false;
  let judgeWakeNotice = '';
  let savedTurn1: JsonObject = {};
  let r1!: Runtime;
  r1 = make(async ctx => {
    if (ctx.minion.name === 'root') {
      await r1.spawnTeam(ctx.minion.id, [
        spec('fast-racer', { capabilities: only('sleep'), initialMessage: 'solve angle A' }),
        spec('slow-racer', { capabilities: only('sleep'), initialMessage: 'solve angle B' }),
        spec('judge', {
          capabilities: only('org.retire', 'org.complete'),
          manager: 'root',
          waitFor: ['fast-racer', 'slow-racer'],
          waitMode: 'any',
          initialMessage: 'pick winner',
        }),
      ], { stepBack: true });
      return {};
    }
    if (ctx.minion.name === 'fast-racer') {
      assert.deepEqual(ctx.awaitedBy?.(), ['judge']);
      return { text: 'Angle A solved cleanly' };
    }
    if (ctx.minion.name === 'slow-racer') {
      acknowledge(ctx);
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 5000);
        ctx.signal.addEventListener('abort', () => { slowAborted = true; clearTimeout(timer); resolve(); }, { once: true });
      });
      return { text: 'Angle B late' };
    }
    if (ctx.minion.name === 'judge') {
      judgeWakeNotice = ctx.messages.map(m => m.content).join('\n');
      acknowledge(ctx);
      r1.complete(ctx.minion.id, 'race won by fast-racer');
      return {};
    }
    return {};
  }, { persistState: s => { savedTurn1 = s; } });

  await r1.start(spec('root'));
  const res1 = await r1.run();
  assert.equal(res1.status, 'completed');
  assert.equal(res1.output, 'race won by fast-racer');
  assert.equal(slowAborted, true, 'completing after first racer must abort in-flight slow-racer immediately');
  assert.match(judgeWakeNotice, /Wait completed/);
  assert.doesNotMatch(judgeWakeNotice, /Angle A solved cleanly/);
  assert.match(judgeWakeNotice, /\[Still active: slow-racer \(running\)/);

  // Turn 2 on hydrated org: org.configure patching contacts on judge MUST keep root<->judge connected and support re-arming waitFor!
  const order: string[] = [];
  let r2!: Runtime;
  r2 = Runtime.hydrate(savedTurn1, {
    workspace: process.cwd(), capabilities,
    runner: {
      run: async ctx => {
        order.push(ctx.minion.name);
        if (ctx.minion.name === 'root') {
          await r2.configure(ctx.minion.id, 'judge', {
            contacts: ['fast-racer'],
            waitFor: ['fast-racer'],
            instructions: 'verify turn 2',
          });
          // Must still be connected to judge even though 'root' was omitted from patch.contacts!
          r2.send(ctx.minion.id, 'judge', 'extra note from root while waiting');
          r2.send(ctx.minion.id, 'fast-racer', 'update angle A');
          await ctx.invoke('sleep', {});
          return {};
        }
        if (ctx.minion.name === 'fast-racer') {
          await ctx.invoke('sleep', {});
          return { text: 'Angle A updated for turn 2' };
        }
        if (ctx.minion.name === 'judge') {
          r2.complete(ctx.minion.id, 'turn 2 verified');
          return {};
        }
        return {};
      },
    },
  });
  const res2 = await r2.continueRun('Follow-up update');
  assert.equal(res2.status, 'completed');
  assert.equal(res2.output, 'turn 2 verified');
  assert.deepEqual(order, ['root', 'judge'], 'completed worker satisfies the newly configured wait immediately');
});

test('KV-cached input tokens are weighted at 0.2x toward maxTokens budget while usage.totalTokens remains exact', async () => {
  let state: JsonObject = {};
  let wakes = 0;
  let r!: Runtime;
  r = make(async ctx => {
    wakes++;
    // Raw totalTokens = 120 (exceeds maxTokens: 100), but 100 of inputTokens are KV-cached -> budgetTokens = 20 + 0.2*100 = 40!
    ctx.emit({ type: 'model.complete', usage: { inputTokens: 110, outputTokens: 10, totalTokens: 120, cachedInputTokens: 100 } });
    assert.equal(ctx.yieldRequested?.(), undefined, '90%+ KV-cached step must not prematurely trip maxTokens');
    ctx.emit({ type: 'model.complete', usage: { inputTokens: 110, outputTokens: 10, totalTokens: 120, cachedInputTokens: 100 } });
    // Now raw totalTokens = 240, budgetTokens = 80 (still < 100)!
    assert.equal(ctx.yieldRequested?.(), undefined);
    r.complete(ctx.minion.id, 'cache-friendly done');
    return {};
  }, { limits: { maxTokens: 100, warnTokens: 85 }, persistState: s => { state = s; } });
  await r.start(spec('root'));
  const res = await r.run();
  assert.equal(res.status, 'completed');
  assert.equal(res.usage.totalTokens, 240, 'raw totalTokens ledger remains 100% exact');
  assert.equal(res.usage.cachedInputTokens, 200);
  assert.equal((state.budget as JsonObject).budgetTokens, 80);
});

test('org.configure waitFor settles cleanly without deadlock even when awaited workers already finished before configure ran', async () => {
  let r!: Runtime;
  let workerFinished = false;
  r = make(async ctx => {
    if (ctx.minion.name === 'root') {
      await r.spawn(ctx.minion.id, spec('fast-worker', { capabilities: only('sleep'), initialMessage: 'do work' }));
      await r.spawn(ctx.minion.id, spec('integrator', { capabilities: only('org.complete'), start: 'standby', initialMessage: undefined }));
      // Wait inside root's wake until fast-worker has already finished and turned idle!
      while (!workerFinished) await new Promise(resolve => setTimeout(resolve, 5));
      await r.configure(ctx.minion.id, 'integrator', { waitFor: ['fast-worker'], instructions: 'integrate now' });
      return {};
    }
    if (ctx.minion.name === 'fast-worker') {
      setTimeout(() => { workerFinished = true; }, 5);
      return { text: 'worker already done' };
    }
    if (ctx.minion.name === 'integrator') {
      assert.ok(ctx.messages.some(m => m.metadata?.waitCompletion === true));
      r.complete(ctx.minion.id, 'late-configured integrator delivered');
      return {};
    }
    return {};
  });
  await r.start(spec('root'));
  const res = await r.run();
  assert.equal(res.status, 'completed');
  assert.equal(res.output, 'late-configured integrator delivered');
});

test('org.retire with recursive:true retires entire managed subtree (even across already-retired mid-nodes) and returns aggregated work', async () => {
  let grandChildAborted = false;
  let retireOutcome: any;
  let r!: Runtime;
  r = make(async ctx => {
    if (ctx.minion.name === 'root') {
      await r.spawnTeam(ctx.minion.id, [
        spec('branch-lead', { capabilities: [], start: 'standby', initialMessage: undefined }),
        spec('sub-lead', { capabilities: [], manager: 'branch-lead', start: 'standby', initialMessage: undefined }),
        spec('leaf-running', { capabilities: [], manager: 'sub-lead', initialMessage: 'long work' }),
        spec('leaf-standby', { capabilities: [], manager: 'sub-lead', start: 'standby', initialMessage: undefined }),
        spec('unrelated-peer', { capabilities: only('org.complete'), start: 'standby', initialMessage: undefined }),
      ]);
      // Retire mid-node non-recursively first, let leaf-running start, queue mail to leaf-standby, then retire branch-lead recursively!
      await r.retire(ctx.minion.id, 'sub-lead');
      await new Promise(resolve => setTimeout(resolve, 15));
      r.connect(ctx.minion.id, ctx.minion.id, 'leaf-standby');
      r.send(ctx.minion.id, 'leaf-standby', 'queued leaf task');
      retireOutcome = await ctx.invoke('org.retire', { targetId: 'branch-lead', recursive: true });
      r.send(ctx.minion.id, 'unrelated-peer', 'finish now');
      return {};
    }
    if (ctx.minion.name === 'leaf-running') {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 5000);
        ctx.signal.addEventListener('abort', () => { grandChildAborted = true; clearTimeout(timer); resolve(); }, { once: true });
      });
      return {};
    }
    if (ctx.minion.name === 'unrelated-peer') {
      acknowledge(ctx);
      r.complete(ctx.minion.id, 'sibling unaffected');
      return {};
    }
    return {};
  });
  await r.start(spec('root'));
  const res = await r.run();
  assert.equal(res.status, 'completed');
  assert.equal(res.output, 'sibling unaffected');
  assert.equal(grandChildAborted, true);
  assert.equal(retireOutcome.retired, true);
  assert.deepEqual(retireOutcome.retiredIds.length, 3, 'branch-lead + leaf-running + leaf-standby retired (sub-lead was already retired)');
  assert.equal(retireOutcome.inProgress.length, 1);
  assert.match(retireOutcome.inProgress[0].content, /long work/);
  assert.equal(retireOutcome.undelivered.length, 1);
  assert.match(retireOutcome.undelivered[0].content, /queued leaf task/);
  const byName = new Map(r.list().map(m => [m.name, m]));
  assert.equal(byName.get('leaf-running')?.status, 'retired');
  assert.equal(byName.get('leaf-standby')?.status, 'retired');
  assert.equal(byName.get('unrelated-peer')?.status, 'idle');
});

test('BACKEND_API events: runtime.start/minion.spawn metadata, user.question interrupted, user.resume answer, wait.settled, budget.tokens, and live sendFromUser', async () => {
  const events: RuntimeEvent[] = [];
  let savedState: JsonObject = {};
  let workerAResolve!: () => void;
  const workerAGate = new Promise<void>(resolve => { workerAResolve = resolve; });
  let workerBRounds = 0;
  let rootSawLiveNote = false;
  let r!: Runtime;
  r = new Runtime({
    workspace: process.cwd(),
    capabilities,
    telemetry: { emit: ev => events.push(ev) },
    persistState: s => { savedState = s; },
    limits: { maxTokens: 500, warnTokens: 400 },
    runner: {
      run: async ctx => {
        if (ctx.minion.name === 'root') {
          if (ctx.messages.some(m => m.content.includes('Add executive summary'))) {
            rootSawLiveNote = true;
            r.complete(ctx.minion.id, 'completed with live user note');
            return {};
          }
          if (r.list().length > 1) return {};
          await r.spawnTeam(ctx.minion.id, [
            spec('liaison', { capabilities: only('org.ask_user'), initialMessage: 'clarify scope' }),
            spec('worker-a', { instructions: 'a'.repeat(500) + '\n结尾', capabilities: only('sleep'), writablePaths: ['src/a'], contacts: ['worker-b'], initialMessage: 'race a' }),
            spec('worker-b', { capabilities: only('sleep'), writablePaths: ['src/b'], initialMessage: 'race b' }),
            spec('integrator', {
              capabilities: only('org.send'),
              waitFor: ['worker-a', 'worker-b'],
              waitMode: 'any',
              initialMessage: 'integrate winner',
            }),
          ], { stepBack: true });
          return {};
        }
        if (ctx.minion.name === 'liaison') {
          if (!ctx.messages.some(m => m.content === 'Scope=MVP')) {
            await workerAGate;
            r.askUser(ctx.minion.id, 'MVP or full suite?');
            return { history: [{ role: 'assistant', content: 'Asked scope.' }] };
          }
          return { text: 'Scope confirmed: MVP' };
        }
        if (ctx.minion.name === 'worker-a') {
          if (!ctx.messages.some(m => m.from === 'system' && m.content.includes('Scope=MVP')) && events.filter(e => e.type === 'user.resume').length === 0) {
            workerAResolve();
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, 5000);
              ctx.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
            });
            return {};
          }
          ctx.emit({
            type: 'model.complete',
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 50 },
          });
          await ctx.invoke('sleep', {});
          return { text: 'worker-a won race' };
        }
        if (ctx.minion.name === 'worker-b') {
          workerBRounds++;
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 60);
            ctx.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
          });
          return { text: `worker-b round ${workerBRounds}` };
        }
        if (ctx.minion.name === 'integrator') {
          // Inject live non-preemptive user note to idle root!
          r.sendFromUser('Add executive summary');
          return { text: 'integrator handed off' };
        }
        return {};
      },
    },
  });

  await r.start({
    ...spec('root', { initialMessage: 'Ship launch kit' }),
    capabilities: [{ name: 'spawn_team', delegable: true }, { name: 'org.complete', delegable: true }, { name: 'org.ask_user', delegable: true }, { name: 'send', delegable: true, deferred: true }, { name: 'sleep', delegable: true }],
  });

  // Pause at org.ask_user while worker-a & worker-b are actively running
  const waitingRes = await r.run();
  assert.equal(waitingRes.status, 'waiting');

  const startEv = events.find(e => e.type === 'runtime.start');
  assert.equal(startEv?.data?.goal, 'Ship launch kit');
  assert.equal((startEv?.data?.limits as any)?.maxTokens, 500);

  const rootSpawn = events.find(e => e.type === 'minion.spawn' && e.minionId === 'minion-0');
  assert.ok(rootSpawn, 'root minion must emit frame-0 minion.spawn');
  assert.equal(rootSpawn.data?.name, 'root');
  assert.equal(rootSpawn.data?.parentId, null);
  assert.equal(rootSpawn.data?.initialMessage, 'Ship launch kit');
  assert.ok(Array.isArray(rootSpawn.data?.capabilities));
  assert.equal((rootSpawn.data?.capabilities as any[]).some(c => c.name === 'send' && c.deferred === true), true);

  const workerASpawn = events.find(e => e.type === 'minion.spawn' && e.data?.name === 'worker-a');
  assert.deepEqual(workerASpawn?.data?.writablePaths, ['src/a']);
  assert.equal(workerASpawn?.data?.initialInstructions, 'a'.repeat(500) + '\n结尾');
  assert.equal(workerASpawn?.data?.instructionsPreview, 'a'.repeat(500));
  assert.ok(Array.isArray(workerASpawn?.data?.contacts));

  const qEv = events.find(e => e.type === 'user.question');
  assert.ok(qEv);
  const interrupted = qEv.data?.interrupted as string[];
  assert.ok(Array.isArray(interrupted) && interrupted.includes(workerASpawn!.minionId!), 'user.question must list interrupted in-flight peers');

  // Resume with answer -> worker-a finishes first -> wait.settled (mode: any) -> sendFromUser wakes root -> completed!
  const doneRes = await r.resume('Scope=MVP');
  assert.equal(doneRes.status, 'completed');
  assert.equal(doneRes.output, 'completed with live user note');
  assert.equal(rootSawLiveNote, true);

  const resumeEv = events.find(e => e.type === 'user.resume');
  assert.equal(resumeEv?.data?.answer, 'Scope=MVP');
  assert.ok((resumeEv?.data?.resumedPeers as string[]).includes(workerASpawn!.minionId!));

  const waitSettled = events.find(e => e.type === 'wait.settled');
  assert.ok(waitSettled, 'wait.settled event must fire when waitMode:any resolves');
  assert.equal(waitSettled.data?.mode, 'any');
  assert.deepEqual(waitSettled.data?.settledBy, [workerASpawn!.minionId!]);

  const budgetTick = events.find(e => e.type === 'budget.tokens');
  assert.ok(budgetTick, 'budget.tokens must emit after model usage accounting');
  // 120 raw totalTokens with 50 cachedInputTokens => (120 - 50) + ceil(50 * 0.2) = 70 + 10 = 80 budget tokens
  assert.equal(budgetTick.data?.used, 80);
  assert.equal(budgetTick.data?.rawTotalTokens, 120);
  assert.equal(budgetTick.data?.maxTokens, 500);
  assert.equal(savedState.goal, 'Ship launch kit');

  // Verify continueRun emits runtime.start with continuedFromPhase: 'completed' and new goal
  const r2Events: RuntimeEvent[] = [];
  const r2 = Runtime.hydrate(savedState, {
    workspace: process.cwd(),
    capabilities,
    telemetry: { emit: ev => r2Events.push(ev) },
    runner: {
      run: async ctx => {
        if (ctx.minion.name === 'root') r2.complete(ctx.minion.id, 'round 2 done');
        return {};
      },
    },
  });
  const round2 = await r2.continueRun('Polish appendix', { resumedFrom: 'run-prev' });
  assert.equal(round2.status, 'completed');
  const round2Start = r2Events.find(e => e.type === 'runtime.start');
  assert.equal(round2Start?.data?.goal, 'Polish appendix');
  assert.equal(round2Start?.data?.continuedFromPhase, 'completed');
  assert.equal(round2Start?.data?.resumedFrom, 'run-prev');
});

test('crew mode: org.spawn_team auto-links peer mesh, shares static Team brief prefix, exposes scope/deliverer in teamSummary, and runs peer rework loop while root sleeps', async () => {
  const requestsByActor = new Map<string, number>();
  const systemPrompts = new Map<string, string>();
  let apiTeamSummary = '';
  let uiSawPeerNote = false;
  let apiReworkStepSawHistory = false;
  let savedState: JsonObject = {};

  const adapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      const actor = sys.match(/Current actor: (\S+)/)?.[1] ?? 'unknown';
      const stepNum = (requestsByActor.get(actor) ?? 0) + 1;
      requestsByActor.set(actor, stepNum);
      systemPrompts.set(actor, sys);
      const tail = req.messages.at(-1)?.content ?? '';

      // 1. Root ("First Mate") spawns a 3-member crew with shared brief & stepBack:true (no manual contacts needed!)
      if (actor === 'initial') {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 'crew-1',
              name: 'spawn_team',
              arguments: JSON.stringify({
                brief: 'Shared Contract: parseItem(raw: string) returns { id: string } | null on blank input.',
                sharedCapabilities: ['org.send', 'sleep'],
                stepBack: true,
                members: [
                  {
                    name: 'api-owner',
                    model: 'm',
                    writablePaths: ['src/api/**'],
                    instructions: 'Implement src/api/parser.ts.',
                    initialMessage: 'Build API parser.',
                  },
                  {
                    name: 'ui-owner',
                    model: 'm',
                    writablePaths: ['src/ui/**'],
                    instructions: 'Implement src/ui/view.ts.',
                    capabilities: ['org.send'],
                    initialMessage: 'Build UI view.',
                  },
                  {
                    name: 'verifier',
                    model: 'm',
                    instructions: 'Verify integration across api & ui and deliver.',
                    waitFor: ['api-owner', 'ui-owner'],
                    capabilities: ['wait'],
                    contacts: ['user'],
                    initialMessage: 'Verify once builders settle.',
                  },
                ],
              }),
            }],
          },
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        };
      }

      // 2. api-owner coordinates directly with ui-owner (auto-meshed peer!) on wake 1, and handles rework on wake 2
      if (actor === 'api-owner') {
        if (stepNum === 1) {
          apiTeamSummary = tail;
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [{
                id: 'api-msg',
                name: 'send',
                arguments: JSON.stringify({ toId: 'ui-owner', content: 'Exported parseItem signature in src/api/parser.ts:1-8' }),
              }],
            },
            usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
          };
        }
        if (stepNum === 2) {
          return {
            message: { role: 'assistant', content: 'Initial API parser written.', toolCalls: [{ id: 'sleep-finish', name: 'sleep', arguments: '{}' }] },
            usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
          };
        }
        // Wake 2 (stepNum === 3): targeted rework from verifier arrives with warm history intact!
        apiReworkStepSawHistory = req.messages.some(m => m.role === 'assistant' && m.content === 'Initial API parser written.')
          && req.messages.some(m => (m.content ?? '').includes('Fix blank input returning undefined'));
        return {
          message: { role: 'assistant', content: 'Fixed blank input to return null in src/api/parser.ts.', toolCalls: [{ id: 'sleep-finish', name: 'sleep', arguments: '{}' }] },
          usage: { inputTokens: 18, outputTokens: 6, totalTokens: 24 },
        };
      }

      // 3. ui-owner receives horizontal peer message from api-owner and settles
      if (actor === 'ui-owner') {
        if (req.messages.some(m => (m.content ?? '').includes('Exported parseItem signature'))) {
          uiSawPeerNote = true;
        }
        return {
          message: { role: 'assistant', content: 'UI view wired to parseItem.', toolCalls: [{ id: 'sleep-finish', name: 'sleep', arguments: '{}' }] },
          usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
        };
      }

      // 4. verifier wakes after both settle -> sends targeted rework to api-owner + org.wait(['api-owner']) -> delivers on wake 2
      if (actor === 'verifier') {
        if (stepNum === 1) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                {
                  id: 'rework-send',
                  name: 'send',
                  arguments: JSON.stringify({ toId: 'api-owner', content: 'Fix blank input returning undefined in src/api/parser.ts' }),
                },
                {
                  id: 'rework-wait',
                  name: 'wait',
                  arguments: JSON.stringify({ minionIds: ['api-owner'] }),
                },
              ],
            },
            usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 },
          };
        }
        assert.match(tail, /Wait completed/, 'verifier must wake after explicit rework sleep');
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [
              { id: 'done-1', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'Crew delivered after peer rework!' }) },
              { id: 'sleep-verifier', name: 'sleep', arguments: '{}' },
            ],
          },
          usage: { inputTokens: 20, outputTokens: 6, totalTokens: 26 },
        };
      }
      throw new Error(`Unexpected actor: ${actor}`);
    },
  };

  const runtime = new Runtime({
    workspace: process.cwd(),
    runner: fixtureRunner(adapter),
    capabilities,
    persistState: s => { savedState = s; },
  });
  await runtime.start(spec('initial'));
  const outcome = await runtime.run();

  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.output, 'Crew delivered after peer rework!');
  assert.equal(requestsByActor.get('initial'), 1, 'First Mate slept at 0 extra requests after org.spawn_team(stepBack:true)');
  assert.equal(uiSawPeerNote, true, 'auto-linked crewmates exchanged direct horizontal mail');
  assert.equal(apiReworkStepSawHistory, true, 'specialist handled verifier rework on warm history without waking root');

  // Shared protocol + Workspace + Team brief sit identically before Current actor across co-workers, maximizing Step-1 KV cache
  const expectedBrief = 'Team brief (shared mission & contracts):\nShared Contract: parseItem(raw: string) returns { id: string } | null on blank input.';
  for (const mate of ['api-owner', 'ui-owner', 'verifier']) {
    const sys = systemPrompts.get(mate) ?? '';
    assert.ok(sys.includes(expectedBrief) && sys.indexOf(expectedBrief) < sys.indexOf('Current actor:'), `${mate} must place Team brief before Current actor`);
  }
  assert.equal(
    systemPrompts.get('api-owner')!.split('Current actor:')[0],
    systemPrompts.get('ui-owner')!.split('Current actor:')[0],
    'parallel co-workers sharing capability grants and Team brief share 100% leading system prefix',
  );

  // Team summary reflects peer scopes, waiting targets, and explicit user contact.
  assert.match(apiTeamSummary, /ui-owner \([^)]*contact[^)]*scope: src\/ui\/\*\*/);
  assert.match(apiTeamSummary, /verifier \([^)]*waiting:api-owner\+ui-owner[^)]*user-contact[^)]*contact/);

  // Persisted state & hydrate preserve minion.brief and crew mesh contacts
  const hydrated = Runtime.hydrate(savedState, { workspace: process.cwd(), capabilities, runner: { run: async () => ({}) } });
  const apiHydrated = hydrated.get('api-owner');
  assert.equal(apiHydrated.brief, 'Shared Contract: parseItem(raw: string) returns { id: string } | null on blank input.');
  assert.equal(apiHydrated.contacts?.length, 3, 'api-owner connected to root + ui-owner + verifier');
});

test('org.spawn_team linkPeers:false isolates siblings while waitFor on spawn/spawnTeam/configure still auto-connects dependencies', async () => {
  const runtime = new Runtime({ workspace: process.cwd(), capabilities, runner: { run: async () => ({}) } });
  const root = await runtime.start(spec('root'));
  const [a, b, c] = await runtime.spawnTeam(root.id, [
    spec('sib-a', { start: 'standby', initialMessage: undefined, capabilities: only('org.send') }),
    spec('sib-b', { start: 'standby', initialMessage: undefined, capabilities: only('org.send') }),
    spec('verifier-c', { waitFor: ['sib-a'], capabilities: only('org.send') }),
  ], { linkPeers: false });

  // Siblings are isolated when linkPeers:false
  assert.throws(() => runtime.send(a!.id, b!.id, 'blocked'), /not connected/i);
  // But waitFor dependency (verifier-c -> sib-a) is still auto-connected for rework!
  assert.doesNotThrow(() => runtime.send(c!.id, a!.id, 'rework allowed'));

  // Standalone spawn + configure with waitFor also auto-connects and preserves active waitFor link across contacts patch
  runtime.send(root.id, b!.id, 'start work');
  const d = await runtime.spawn(root.id, spec('solo-verifier', { waitFor: [b!.id], capabilities: only('org.send') }));
  assert.equal(d.status, 'waiting');
  assert.doesNotThrow(() => runtime.send(d.id, b!.id, 'spawn waitFor auto-connected'));
  await runtime.configure(root.id, d.id, { contacts: [a!.id] });
  assert.doesNotThrow(() => runtime.send(d.id, b!.id, 'active waitFor peer preserved across contacts reconfigure'));
  assert.doesNotThrow(() => runtime.send(d.id, a!.id, 'newly configured contact reachable'));
});

test('error_loop alerts manager only, max_steps does not settle, and concurrent questions resume without prose leakage', async () => {
  // Part A: error_loop on worker-a wakes stepped-back orchestrator, NOT downstream deliverer!
  let workerAttempts = 0;
  let delivererWakes = 0;
  let delivererSawIncompleteTag = false;
  let runtimeA!: Runtime;
  const adapterA: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      const actor = sys.match(/Current actor: (\S+)/)?.[1] ?? '';
      if (actor === 'orchestrator') {
        const sawFailure = req.messages.some(m => m.role === 'user' && /worker-a.*failed: Wake paused \(error_loop\)/.test(m.content ?? ''));
        if (!sawFailure) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [{
                id: 'team-1',
                name: 'spawn_team',
                arguments: JSON.stringify({
                  stepBack: true,
                  members: [
                    { name: 'worker-a', model: 'm', instructions: 'build part a', capabilities: ['org.send', 'sleep'] },
                    { name: 'capped-b', model: 'm', instructions: 'build part b', capabilities: ['org.list', 'sleep'] },
                    { name: 'deliverer', model: 'm', instructions: 'deliver', capabilities: ['org.complete', 'sleep'], waitFor: ['worker-a', 'capped-b'] },
                  ],
                }),
              }],
            },
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          };
        }
        assert.equal(delivererWakes, 0, 'downstream deliverer must NOT wake prematurely when worker-a hits error_loop');
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 'nudge-a',
              name: 'send',
              arguments: JSON.stringify({ toId: 'worker-a', content: 'Switch approach and finish cleanly' }),
            }, { id: 'sleep-manager', name: 'sleep', arguments: '{}' }],
          },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      if (actor === 'worker-a') {
        workerAttempts++;
        if (workerAttempts <= 2) {
          // Ungranted tool call fails every step -> triggers error_loop on step 2
          return {
            message: {
              role: 'assistant',
              content: 'partial broken attempt',
              toolCalls: [{ id: `bad-${workerAttempts}`, name: 'org.complete', arguments: '{"output":"nope"}' }],
            },
            usage: { inputTokens: 3, outputTokens: 3, totalTokens: 6 },
          };
        }
        return { message: { role: 'assistant', content: 'worker-a recovered cleanly', toolCalls: [{ id: 'sleep-recovered', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 3, outputTokens: 3, totalTokens: 6 } };
      }
      if (actor === 'capped-b') {
        // Always emits read-only org.list with varying args so it hits maxSteps: 2
        return {
          message: {
            role: 'assistant',
            content: 'partial b progress',
            toolCalls: [{ id: `list-${req.messages.length}`, name: 'members', arguments: JSON.stringify({ id: 'capped-b' }) }],
          },
          usage: { inputTokens: 3, outputTokens: 3, totalTokens: 6 },
        };
      }
      if (actor === 'deliverer') {
        delivererWakes++;
        delivererSawIncompleteTag = req.messages.some(m =>
          m.role === 'user' && /capped-b.*\[incomplete wake: paused at max_steps/.test(m.content ?? ''),
        );
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'fin', name: 'org.complete', arguments: JSON.stringify({ output: 'safe delivery' }) }],
          },
          usage: { inputTokens: 4, outputTokens: 4, totalTokens: 8 },
        };
      }
      throw new Error(`Unexpected actor ${actor}`);
    },
  };
  runtimeA = new Runtime({
    workspace: process.cwd(),
    capabilities,
    runner: new LlmRunner(adapterA, { maxSteps: 2, maxConsecutiveErrorSteps: 2 }),
  });
  await runtimeA.start(spec('orchestrator'));
  const resA = await runtimeA.run();
  assert.equal(resA.status, 'stopped', 'max_steps is abnormal and cannot settle downstream waits');
  assert.equal(delivererWakes, 0);
  assert.equal(delivererSawIncompleteTag, false);
  assert.ok(workerAttempts >= 3, 'manager retried the failed worker');

  // Part B: Concurrent org.ask_user coalesces questions; hydrate keeps peer prose private.
  let savedWaiting: JsonObject = {};
  const longSummary = 'LONG_DETAIL_'.repeat(60); // 720 chars (> 240-char note clip!)
  let runtimeB!: Runtime;
  runtimeB = new Runtime({
    workspace: process.cwd(),
    capabilities,
    persistState: s => { savedWaiting = s; },
    runner: {
      async run(ctx) {
        if (ctx.minion.name === 'root') {
          await runtimeB.spawnTeam(ctx.minion.id, [
            spec('asker-1', { capabilities: only('org.ask_user') }),
            spec('asker-2', { capabilities: only('org.ask_user') }),
            spec('fast-peer', { capabilities: only('sleep') }),
            spec('finisher', { capabilities: only('org.complete'), waitFor: ['asker-1', 'asker-2', 'fast-peer'] }),
          ], { stepBack: true });
          return {};
        }
        if (ctx.minion.name === 'fast-peer') {
          await ctx.invoke('sleep', {});
          return { text: longSummary };
        }
        if (ctx.minion.name === 'asker-1') {
          await new Promise(r => setTimeout(r, 10));
          runtimeB.askUser(ctx.minion.id, 'Question from asker-1?');
          runtimeB.askUser(runtimeB.get('asker-2').id, 'Question from asker-2?');
          return {};
        }
        return {};
      },
    },
  });
  await runtimeB.start(spec('root'));
  const waitRes = await runtimeB.run();
  assert.equal(waitRes.status, 'waiting');
  assert.match(waitRes.question ?? '', /\[asker-1.*Question from asker-1\?[\s\S]*\[asker-2.*Question from asker-2\?/);

  const seenAnswers = new Map<string, string>();
  let finisherSawFullLongReply = false;
  let hydratedB!: Runtime;
  hydratedB = Runtime.hydrate(savedWaiting, {
    workspace: process.cwd(),
    capabilities,
    runner: {
      async run(ctx) {
        if (ctx.minion.name === 'asker-1' || ctx.minion.name === 'asker-2') {
          seenAnswers.set(ctx.minion.name, ctx.messages.map(m => m.content).join('\n'));
          await ctx.invoke('sleep', {});
          return { text: `${ctx.minion.name} resolved` };
        }
        if (ctx.minion.name === 'finisher') {
          const joined = ctx.messages.map(m => m.content).join('\n');
          finisherSawFullLongReply = joined.includes(longSummary);
          hydratedB.complete(ctx.minion.id, 'coalesced-done');
          return {};
        }
        return {};
      },
    },
  });
  const finalB = await hydratedB.continueRun('Use PostgreSQL and strict mode');
  assert.equal(finalB.status, 'completed');
  assert.match(seenAnswers.get('asker-1') ?? '', /Use PostgreSQL and strict mode/);
  assert.match(seenAnswers.get('asker-2') ?? '', /Use PostgreSQL and strict mode/);
  assert.equal(finisherSawFullLongReply, false, 'ordinary prose is private and is not replayed as a wait receipt');
});

// Capture the durable state while a wake is still in flight, before normal cleanup.
async function flushRecoveryState(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
}

test('crash recovery replays the original task before the first history checkpoint', async () => {
  let saved!: JsonObject;
  let crash!: JsonObject;
  const runtime = new Runtime({ workspace: '.', capabilities: [],
    persistState: async snapshot => { saved = structuredClone(snapshot); },
    runner: { run: async ctx => {
      await flushRecoveryState();
      crash = structuredClone(saved);
      runtime.stop('simulate process exit');
      return {};
    } },
  });
  await runtime.start({ name: 'root', model: 'test', instructions: 'Follow task', capabilities: [], initialMessage: 'original task' });
  await runtime.run();
  let delivered: Message[] = [];
  const recovered = Runtime.hydrate(crash, { workspace: '.', capabilities: [], runner: { run: async ctx => {
    delivered = [...ctx.messages];
    recovered.stop('verified');
    return {};
  } } });
  await recovered.continueRun();
  assert.deepEqual(delivered.map(message => message.content), ['original task']);
  assert.equal(delivered[0]!.id, 'message-0');
});

test('crash recovery preserves messages claimed by drainMessages before later queued mail', async () => {
  let saved!: JsonObject;
  let crash!: JsonObject;
  const capabilities = createOrgCapabilities({ capture: async () => 's1', restore: async () => {}, diff: async () => '' });
  const grants = capabilities.map(({ name }) => ({ name, delegable: true }));
  const runtime = new Runtime({ workspace: '.', capabilities,
    persistState: async snapshot => { saved = structuredClone(snapshot); },
    runner: { run: async ctx => {
      runtime.connect(ctx.minion.id, ctx.minion.id, ctx.minion.id);
      runtime.send(ctx.minion.id, ctx.minion.id, 'drained task');
      assert.equal(ctx.drainMessages!()[0]!.content, 'drained task');
      runtime.send(ctx.minion.id, ctx.minion.id, 'queued task');
      await flushRecoveryState();
      crash = structuredClone(saved);
      runtime.stop('simulate process exit');
      return {};
    } },
  });
  await runtime.start({ name: 'root', model: 'test', instructions: 'Follow task', capabilities: grants, initialMessage: 'first task' });
  await runtime.run();
  let delivered: Message[] = [];
  const recovered = Runtime.hydrate(crash, { workspace: '.', capabilities, runner: { run: async ctx => {
    delivered = [...ctx.messages];
    recovered.stop('verified');
    return {};
  } } });
  await recovered.continueRun();
  assert.deepEqual(delivered.map(message => message.content), ['first task', 'drained task', 'queued task']);
  assert.equal(new Set(delivered.map(message => message.id)).size, 3);
});

test('a thrown wake hands back only mail drained after the initial checkpoint', async () => {
  let drained: Message[] = [];
  let retried: Message[] = [];
  let historyIds: (string | undefined)[] = [];
  let firstId = '';
  const runtime = make(async ctx => {
    if (ctx.minion.name === 'root') {
      if (ctx.messages.some(message => message.metadata?.failureNotice)) {
        await ctx.invoke('send', { to: 'worker', content: 'retry' });
      } else {
        await runtime.spawn(ctx.minion.id, spec('worker', { initialMessage: 'initial task', contacts: ['user'] }));
      }
      return {};
    }
    if (!firstId) {
      const first = ctx.messages[0]!;
      firstId = first.id;
      ctx.checkpoint!([{ role: 'user', content: first.content, source: { id: first.id, from: first.from } }]);
      runtime.sendFromUser('new task', ctx.minion.id);
      drained = ctx.drainMessages!();
      throw new Error('interrupted after drain');
    }
    historyIds = ctx.history.map(item => item.source?.id);
    retried = [...ctx.messages];
    await ctx.invoke('send', { to: 'user', content: 'recovered' });
    return {};
  }, { limits: { maxConcurrent: 1 } });
  await runtime.start(spec('root'));
  assert.equal((await runtime.run()).status, 'completed');
  assert.deepEqual(drained.map(message => message.content), ['new task']);
  assert.deepEqual(historyIds, [firstId]);
  assert.deepEqual(retried.map(message => message.content), ['new task', 'retry']);
  assert.equal(retried[0]!.id, drained[0]!.id);
});

for (const checkpointed of [false, true]) {
  test(`crash recovery resumes a ${checkpointed ? 'checkpointed' : 'claimed'} worker before settling its waiter`, async () => {
    let saved!: JsonObject;
    let crash!: JsonObject;
    const capabilities = createOrgCapabilities({ capture: async () => 's1', restore: async () => {}, diff: async () => '' });
    const grants = capabilities.map(({ name }) => ({ name, delegable: true }));
    const runtime = new Runtime({ workspace: '.', capabilities, limits: { maxConcurrent: 1 },
      persistState: async snapshot => { saved = structuredClone(snapshot); },
      runner: { run: async ctx => {
        if (ctx.minion.name === 'root') {
          const worker = await runtime.spawn(ctx.minion.id, { name: 'worker', model: 'test', instructions: 'Follow task', capabilities: grants, initialMessage: 'worker task' });
          runtime.wait(ctx.minion.id, [worker.id]);
        } else {
          if (checkpointed) {
            await ctx.checkpoint!(ctx.messages.map(message => ({ role: 'user' as const, content: message.content, source: { id: message.id, from: message.from } })));
            // A later compacted checkpoint must not resurrect acknowledged mail.
            await ctx.checkpoint!([{ role: 'user', content: 'summary of worker task' }]);
          }
          await flushRecoveryState();
          crash = structuredClone(saved);
          runtime.stop('simulate process exit');
        }
        return {};
      } },
    });
    await runtime.start({ name: 'root', model: 'test', instructions: 'Delegate', capabilities: grants, initialMessage: 'delegate task' });
    await runtime.run();
    const order: string[] = [];
    let workerMessages: Message[] = [];
    const recovered = Runtime.hydrate(crash, { workspace: '.', capabilities, limits: { maxConcurrent: 1 }, runner: { run: async ctx => {
      order.push(ctx.minion.name);
      if (ctx.minion.name === 'worker') {
        workerMessages = [...ctx.messages];
        if (checkpointed) assert.equal(ctx.history[0]!.content, 'summary of worker task');
        await ctx.invoke('sleep', {});
        return { text: 'worker finished' };
      }
      assert.ok(ctx.messages.some(message => message.metadata?.waitCompletion === true));
      recovered.stop('verified');
      return {};
    } } });
    await recovered.continueRun();
    assert.deepEqual(order, ['worker', 'root']);
    if (checkpointed) {
      assert.equal(crash.claimedMessages, undefined);
      assert.equal(workerMessages.length, 1);
      assert.match(workerMessages[0]!.content, /Resumed interrupted wake/);
    } else {
      assert.deepEqual(workerMessages.map(message => message.content), ['worker task']);
    }
  });
}

test('crash recovery deduplicates claimed mail against persisted history and queued IDs', async () => {
  const message: Message = { id: 'message-3', from: 'user', to: 'minion-0', content: 'already checkpointed', timestamp: new Date().toISOString() };
  const queued = { ...message, id: 'message-4', content: 'queued once' };
  const snapshot: JsonObject = { rootId: 'minion-0', status: 'running',
    minions: [{ id: 'minion-0', name: 'root', model: 'test', instructions: 'Follow task', capabilities: [], status: 'running', history: [{ role: 'user', content: message.content, source: { id: message.id, from: message.from } }] }],
    claimedMessages: { 'minion-0': [message, queued, queued] }, mailboxes: { 'minion-0': [queued] },
  };
  let delivered: Message[] = [];
  const recovered = Runtime.hydrate(snapshot, { workspace: '.', capabilities: [], runner: { run: async ctx => {
    delivered = [...ctx.messages];
    recovered.stop('verified');
    return {};
  } } });
  await recovered.continueRun();
  assert.deepEqual(delivered.map(item => item.content), ['queued once']);
});

test('history reset discards old claimed recovery mail before the interrupted runner exits', async () => {
  let saved!: JsonObject;
  let crash!: JsonObject;
  const capabilities = createOrgCapabilities({ capture: async () => 's1', restore: async () => {}, diff: async () => '' });
  const runtime = new Runtime({ workspace: '.', capabilities,
    persistState: async snapshot => { saved = structuredClone(snapshot); },
    runner: { run: async ctx => {
      runtime.resetHistory(ctx.minion.id, ctx.minion.id, 'use restored work');
      await flushRecoveryState();
      crash = structuredClone(saved);
      runtime.stop('simulate process exit');
      return {};
    } },
  });
  await runtime.start({ name: 'root', model: 'test', instructions: 'Follow task', capabilities: capabilities.map(({ name }) => ({ name, delegable: true })), initialMessage: 'discarded task' });
  await runtime.run();
  assert.equal(crash.claimedMessages, undefined);
  let delivered: Message[] = [];
  const recovered = Runtime.hydrate(crash, { workspace: '.', capabilities, runner: { run: async ctx => {
    delivered = [...ctx.messages];
    recovered.stop('verified');
    return {};
  } } });
  await recovered.continueRun();
  assert.deepEqual(delivered.map(message => message.content), ['History reset after restore. Lesson: use restored work']);
});
