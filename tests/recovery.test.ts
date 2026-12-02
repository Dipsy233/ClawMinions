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
            toolCalls: [{ id: 's1', name: 'org.spawn', arguments: JSON.stringify({ name: 'helper', model: 'm', instructions: 'help', capabilities: ['org.send'], initialMessage: 'hi' }) }],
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
        assert.match(step2System, /Delegable capabilities:.*org\.spawn/);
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
  assert.equal(step2System, step1System, 'system prompt must stay byte-identical across steps for KV prefix caching');
  assert.equal(sawTeamSummaryAtTail, true, 'expected Live teammates summary at the tail wire message');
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
                  name: 'org.spawn',
                  arguments: JSON.stringify({
                    name: 'lead',
                    model: 'primary',
                    instructions: 'manage workers',
                    capabilities: [
                      { name: 'org.spawn', delegable: false },
                      { name: 'org.wait', delegable: false },
                      { name: 'org.send', delegable: true },
                    ],
                    initialMessage: 'run team',
                  }),
                },
                { id: 'wt-root', name: 'org.wait', arguments: '{}' },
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
                { id: 'sp-w1', name: 'org.spawn', arguments: JSON.stringify({ name: 'w1', model: 'fast', instructions: 'leaf 1', capabilities: ['org.send'], initialMessage: 'do 1' }) },
                { id: 'sp-w2', name: 'org.spawn', arguments: JSON.stringify({ name: 'w2', model: 'fast', instructions: 'leaf 2', capabilities: ['org.send'], initialMessage: 'do 2' }) },
                { id: 'wt-lead', name: 'org.wait', arguments: '{}' },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'lead-report', name: 'org.send', arguments: JSON.stringify({ toId: 'minion-0', content: 'lead summary: w1+w2 done', yield: true }) }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (sys.includes('Current actor: w1') || sys.includes('Current actor: w2')) {
        await new Promise(resolve => setTimeout(resolve, 15));
        const lead = runtime.list().find(m => m.name === 'lead')!;
        if (!leadStatusDuringWait) leadStatusDuringWait = lead.status;
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'w-rep', name: 'org.send', arguments: JSON.stringify({ toId: 'minion-1', content: 'leaf ok', yield: true }) }] },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      throw new Error(`Unexpected actor: ${sys.slice(0, 80)}`);
    },
  };
  runtime = new Runtime({ workspace: process.cwd(), runner: new LlmRunner(adapter), capabilities, validModels: ['primary', 'fast'] });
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

test('org.wait auto-delivers full final replies for one-shot leaves without org.send, and resolves unique names for same-turn peer wiring', async () => {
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
                { id: 'sp-leaf', name: 'org.spawn', arguments: JSON.stringify({ name: 'solo-leaf', model: 'm', instructions: 'analyze', capabilities: [], initialMessage: 'check X' }) },
                { id: 'sp-a', name: 'org.spawn', arguments: JSON.stringify({ name: 'peer-a', model: 'm', instructions: 'notify peer-b', capabilities: ['org.send'], initialMessage: 'ping peer-b' }) },
                { id: 'sp-b', name: 'org.spawn', arguments: JSON.stringify({ name: 'peer-b', model: 'm', instructions: 'wait for peer-a', capabilities: ['org.send'], contacts: ['peer-a'], initialMessage: 'stand by' }) },
                { id: 'wt', name: 'org.wait', arguments: JSON.stringify({ minionIds: ['solo-leaf', 'peer-b'] }) },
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
        return { message: { role: 'assistant', content: longReply }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
      }
      if (sys.includes('Current actor: peer-a')) {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'pa-send', name: 'org.send', arguments: JSON.stringify({ toId: 'peer-b', content: 'from-peer-a', yield: true }) }],
          },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      if (sys.includes('Current actor: peer-b')) {
        const allUser = req.messages.filter(m => m.role === 'user').map(m => m.content ?? '').join('\n');
        if (!allUser.includes('from-peer-a')) {
          return { message: { role: 'assistant', content: 'waiting for peer-a' }, usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } };
        }
        peerBReceivedFromA = true;
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'pb-send', name: 'org.send', arguments: JSON.stringify({ toId: 'initial', content: 'peer-b got from-peer-a', yield: true }) }],
          },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      throw new Error(`Unexpected actor: ${sys.slice(0, 80)}`);
    },
  };
  const runtime = new Runtime({ workspace: process.cwd(), runner: new LlmRunner(adapter), capabilities });
  await runtime.start(spec('initial'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(peerBReceivedFromA, true, 'same-turn contacts:["peer-a"] and toId:"peer-b" name resolution must work');
  const joined = rootSecondMessages.join('\n');
  assert.match(joined, /Detailed leaf findings:.*END_MARKER/, 'org.wait must include full (>240 char) final reply of leaf without org.send');
  assert.match(joined, /peer-b got from-peer-a/, 'direct org.send message from peer-b must also be present');
  assert.doesNotMatch(joined, /peer-b.*no final reply/, 'peer-b already sent via org.send and must not be duplicated');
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
      r3.complete(ctx.minion.id, 'v1 delivered');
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
