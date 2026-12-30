import test from 'node:test';
import assert from 'node:assert/strict';
import { Runtime } from '../../src/core/runtime/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { LlmRunner } from '../../src/runners/llm-loop/index.js';
import type { Capability, ChatMessage, JsonObject, Minion, ModelAdapter, RuntimeEvent } from '../../src/core/types/index.js';

const orgCaps = createOrgCapabilities();
const allGrants = orgCaps.map(c => ({ name: c.name, delegable: true }));

test('stopMinion aborts only the target without waking/failing manager or prematurely settling waiter', async () => {
  const events: RuntimeEvent[] = [];
  let workerBFinished = false;
  let releaseWorkerB!: () => void;
  const workerBGate = new Promise<void>(resolve => { releaseWorkerB = resolve; });
  let workerAStarted!: () => void;
  const workerAReady = new Promise<void>(resolve => { workerAStarted = resolve; });
  let workerBStarted!: () => void;
  const workerBReady = new Promise<void>(resolve => { workerBStarted = resolve; });
  let managerWakes = 0;

  let runtime!: Runtime;
  runtime = new Runtime({
    workspace: process.cwd(),
    capabilities: orgCaps,
    telemetry: { emit: ev => events.push(ev) },
    runner: {
      async run(ctx) {
        if (ctx.minion.name === 'root') {
          managerWakes++;
          if (managerWakes === 1) {
            await runtime.spawnTeam(ctx.minion.id, [
              { name: 'worker-a', model: 'm', instructions: 'a', capabilities: allGrants, initialMessage: 'do a' },
              { name: 'worker-b', model: 'm', instructions: 'b', capabilities: allGrants, initialMessage: 'do b' },
            ]);
            runtime.wait(ctx.minion.id, ['worker-a'], 'all');
          }
          return { text: 'waiting on a' };
        }
        if (ctx.minion.name === 'worker-a') {
          workerAStarted();
          await new Promise<void>(resolve => {
            if (ctx.signal.aborted) resolve();
            else ctx.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return { history: [...ctx.history, { role: 'user', content: '[From: root]\ndo a' }] };
        }
        if (ctx.minion.name === 'worker-b') {
          workerBStarted();
          await workerBGate;
          workerBFinished = true;
          await ctx.invoke('send', { to: 'user', content: 'b delivered' }).catch(() => {});
          return { text: 'b done' };
        }
        return {};
      },
    },
  });

  await runtime.start({ name: 'root', model: 'm', instructions: 'lead', capabilities: allGrants, initialMessage: 'go' });
  const runPromise = runtime.run();

  await Promise.all([workerAReady, workerBReady]);
  const stopped = runtime.stopMinion('worker-a', 'user paused a');
  assert.equal(stopped.wasRunning, true);

  // Wait briefly for worker-a abort to settle while worker-b is still running.
  await new Promise(r => setTimeout(r, 30));
  assert.equal(workerBFinished, false);
  assert.equal(runtime.get('worker-a').status, 'idle');
  assert.equal(managerWakes, 1, 'stopping worker-a must not wake waiting manager or emit failure alert');
  assert.ok(events.some(e => e.type === 'minion.stopped' && e.minionId === stopped.minionId && e.data?.reason === 'user paused a'));
  assert.ok(!events.some(e => e.type === 'minion.error' && e.minionId === stopped.minionId));
  assert.ok(!events.some(e => e.type === 'wait.settled'));

  releaseWorkerB();
  runtime.stop('done');
  await runPromise;
});

test('retryMinion resumes in place without injecting user messages and strips [Runtime:] and dangling toolCalls', async () => {
  const seenRequests: ChatMessage[][] = [];
  let attempt = 0;
  let releaseTool!: () => void;
  const toolStarted = new Promise<void>(resolve => { releaseTool = resolve; });

  const slowTool: Capability = {
    name: 'slow_op',
    description: 'blocks until aborted',
    parameters: { type: 'object', properties: {} },
    async execute(_args, ctx) {
      releaseTool();
      await new Promise<void>(resolve => {
        if (ctx.signal.aborted) resolve();
        else ctx.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { ok: false };
    },
  };

  const adapter: ModelAdapter = {
    async complete(req) {
      attempt++;
      seenRequests.push(req.messages.map(m => ({ ...m })));
      if (attempt === 1) {
        return {
          message: {
            role: 'assistant',
            content: 'calling slow op',
            toolCalls: [{ id: 'tc-1', name: 'slow_op', arguments: '{}' }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return {
        message: {
          role: 'assistant',
          content: null,
          toolCalls: [{ id: 'tc-2', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'retried cleanly' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }],
        },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };

  const runner = new LlmRunner(adapter, { maxSteps: 10 });
  let snapshot!: JsonObject;
  const options = { workspace: process.cwd(), capabilities: [...orgCaps, slowTool], runner };
  const runtime = new Runtime({ ...options, persistState: state => { snapshot = structuredClone(state); } });

  await runtime.start({
    name: 'root',
    model: 'm',
    instructions: 'lead',
    capabilities: [...allGrants, { name: 'slow_op', delegable: true }],
    initialMessage: 'original prompt',
  });
  const firstRun = runtime.run();
  await toolStarted;
  runtime.stopMinion('root', 'pause mid-tool');
  runtime.stop('paused-session');
  await firstRun;

  // Reproduce an interrupted tool batch in the persisted checkpoint, not the live runtime.
  const root = (snapshot.minions as Minion[]).find(m => m.id === runtime.rootId)!;
  root.history.push(
    { role: 'assistant', content: 'interrupted batch', toolCalls: [
      { id: 'tc-finished', name: 'slow_op', arguments: '{}' },
      { id: 'tc-dangling', name: 'slow_op', arguments: '{}' },
    ] },
    { role: 'tool', toolCallId: 'tc-finished', content: 'operation already applied' },
    { role: 'user', content: '[Runtime: this wake reached its 20-step limit. Pause here.]' },
  );
  const restored = Runtime.hydrate(snapshot, options);
  const retryResult = await restored.retryMinion('root');
  assert.equal(retryResult.status, 'completed');
  assert.equal(retryResult.output, 'retried cleanly');

  const retryMessages = seenRequests[1]!;
  const userMessages = retryMessages.filter(m => m.role === 'user');
  assert.equal(userMessages.length, 1, 'retryMinion must not inject a synthetic user message');
  assert.match(userMessages[0]!.content!, /original prompt/);
  assert.ok(!retryMessages.some(m => m.role === 'user' && m.content?.includes('[Runtime: this wake')));
  assert.ok(!retryMessages.some(m => m.role === 'assistant' && m.toolCalls?.some(tc => tc.id === 'tc-dangling')), 'dangling toolCalls must be stripped');
  assert.ok(retryMessages.some(m => m.toolCalls?.some(tc => tc.id === 'tc-finished')));
  assert.ok(retryMessages.some(m => m.toolCallId === 'tc-finished' && m.content?.includes('operation already applied')));
});

test('compactMinion compacts idle minion immediately (with optional resumeAfter) and queues while running', async () => {
  const events: RuntimeEvent[] = [];
  let summaryCalls = 0;
  let resumeCalls = 0;
  let runningStepStarted!: () => void;
  const runningStepReady = new Promise<void>(resolve => { runningStepStarted = resolve; });
  let releaseRunningStep!: () => void;
  const runningStepGate = new Promise<void>(resolve => { releaseRunningStep = resolve; });

  const adapter: ModelAdapter = {
    contextWindowTokens: () => 32_000,
    outputReserveTokens: () => 4096,
    async complete(req) {
      if (req.summaryTokens !== undefined) {
        summaryCalls++;
        return {
          message: { role: 'assistant', content: `Compact summary #${summaryCalls}` },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      resumeCalls++;
      if (resumeCalls === 1) {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'tc-run', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'resumed ok' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return {
        message: { role: 'assistant', content: 'done' },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };

  const runner = new LlmRunner(adapter, { maxSteps: 10 });
  const root: Minion = {
    id: 'minion-0', name: 'root', model: 'm', instructions: 'lead', capabilities: allGrants,
    status: 'idle', contacts: ['user'], history: [
      { role: 'user', content: '[From: user]\nstep 1 request' },
      { role: 'assistant', content: 'step 1 detailed response '.repeat(40) },
      { role: 'user', content: '[From: user]\nstep 2 request' },
      { role: 'assistant', content: 'step 2 response' },
    ],
  };
  const runtime = Runtime.hydrate({
    rootId: root.id, minions: [root], status: 'stopped', pausedMinions: [root.id],
  }, {
    workspace: process.cwd(), capabilities: orgCaps,
    telemetry: { emit: ev => events.push(ev) }, runner,
  });
  const compactRes = await runtime.compactMinion('root', { resumeAfter: true });
  assert.equal(compactRes.applied, true);
  // A user-paused member must not be resumed implicitly by compaction.
  assert.equal(compactRes.resumed, false);
  assert.equal(summaryCalls, 1);
  assert.ok(events.some(e => e.type === 'context.compact' && e.data?.reason === 'manual' && e.data?.applied === true));
  assert.ok(runtime.get('root').compact?.summary.includes('Compact summary #1'));

  const doneRes = await runtime.retryMinion('root');
  assert.equal(doneRes.status, 'completed');
  assert.equal(doneRes.output, 'resumed ok');

  // Running member queues manual compact for the next step.
  let stepCount = 0;
  let queuedCompactCalls = 0;
  const adapter2: ModelAdapter = {
    contextWindowTokens: () => 32_000,
    outputReserveTokens: () => 4096,
    async complete(req) {
      if (req.summaryTokens !== undefined) {
        queuedCompactCalls++;
        return {
          message: { role: 'assistant', content: 'Mid-run manual summary' },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      stepCount++;
      if (stepCount === 1) {
        return {
          message: {
            role: 'assistant',
            content: 'step 1 '.repeat(30),
            toolCalls: [{ id: 'tc-wait', name: 'hold', arguments: '{}' }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return {
        message: {
          role: 'assistant',
          content: null,
          toolCalls: [{ id: 'tc-done', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'mid-run ok' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }],
        },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };
  const holdTool: Capability = {
    name: 'hold',
    description: 'waits',
    parameters: { type: 'object', properties: {} },
    async execute() {
      runningStepStarted();
      await runningStepGate;
      return { ok: true };
    },
  };
  const rt2 = new Runtime({
    workspace: process.cwd(),
    capabilities: [...orgCaps, holdTool],
    runner: new LlmRunner(adapter2, { maxSteps: 10 }),
  });
  await rt2.start({
    name: 'root',
    model: 'm',
    instructions: 'lead',
    capabilities: [...allGrants, { name: 'hold', delegable: true }],
    initialMessage: 'start',
  });
  const rt2Run = rt2.run();
  await runningStepReady;
  const queued = await rt2.compactMinion('root');
  assert.equal(queued.queued, true);
  assert.equal(queued.applied, false);
  releaseRunningStep();
  const rt2Done = await rt2Run;
  assert.equal(rt2Done.status, 'completed');
  assert.equal(queuedCompactCalls, 1);
  assert.equal(rt2.get('root').compact?.summary, 'Mid-run manual summary');
});

test('continueRun with onlyTarget:true freezes other actors with leftover queued mail', async () => {
  const woken: string[] = [];
  let runtime!: Runtime;
  runtime = new Runtime({
    workspace: process.cwd(),
    capabilities: orgCaps,
    runner: {
      async run(ctx) {
        woken.push(ctx.minion.name);
        if (ctx.minion.name === 'root') {
          await runtime.spawnTeam(ctx.minion.id, [
            { name: 'alpha', model: 'm', instructions: 'a', capabilities: allGrants, initialMessage: 'leftover a' },
            { name: 'beta', model: 'm', instructions: 'b', capabilities: allGrants, initialMessage: 'leftover b' },
            { name: 'gamma', model: 'm', instructions: 'g', capabilities: allGrants, initialMessage: 'leftover g' },
          ]);
          runtime.stop('paused before workers');
          return {};
        }
        await ctx.invoke('send', { to: 'user', content: `${ctx.minion.name} replied` });
        await ctx.invoke('sleep', {});
        return { text: `${ctx.minion.name} replied` };
      },
    },
  });

  await runtime.start({ name: 'root', model: 'm', instructions: 'lead', capabilities: allGrants, initialMessage: 'init' });
  const r1 = await runtime.run();
  assert.equal(r1.status, 'stopped');
  woken.length = 0;

  const r2 = await runtime.continueRun('only you alpha', { targetId: 'alpha', onlyTarget: true });
  assert.equal(r2.status, 'completed');
  assert.deepEqual(woken, ['alpha'], 'beta must remain paused and not wake when onlyTarget is true');
  assert.equal(runtime.get('beta').status, 'idle');

  woken.length = 0;
  const r3 = await runtime.continueRun('alpha and beta', { targetIds: ['alpha', 'beta', 'alpha'], onlyTarget: true });
  assert.equal(r3.status, 'completed');
  assert.deepEqual(woken.sort(), ['alpha', 'beta']);
  assert.equal(runtime.get('gamma').status, 'idle');
});
