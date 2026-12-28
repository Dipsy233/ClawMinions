import test from 'node:test';
import assert from 'node:assert/strict';
import { Runtime } from '../../src/core/runtime/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import type { JsonObject, MinionSpec, Runner, RunnerContext, RuntimeEvent, RuntimeLimits } from '../../src/core/types/index.js';

const capabilities = createOrgCapabilities({ capture: async () => 's', restore: async () => {}, diff: async () => '' });
const spec = (name: string): MinionSpec => ({ name, model: 'test', instructions: name, initialMessage: 'begin',
  capabilities: capabilities.map(({ name }) => ({ name, delegable: true })) });
const runtimeFor = (run: Runner['run'], events: RuntimeEvent[] = [], limits?: RuntimeLimits) => new Runtime({
  workspace: process.cwd(), runner: { run }, capabilities, telemetry: { emit: event => { events.push(event); } },
  limits: { maxDeadlockWakeups: 0, maxConcurrent: 1, ...limits },
});

test('queued wakes in the same millisecond follow numeric delivery order, not actor creation order', async () => {
  const order: string[] = [];
  const rootId = 'minion-0', childId = 'minion-1';
  const timestamp = '2026-01-01T00:00:00.000Z';
  const rt = Runtime.hydrate({ rootId, status: 'stopped', minions: [
    { ...spec('root'), id: rootId, status: 'queued', history: [] },
    { ...spec('child'), id: childId, parentId: rootId, status: 'queued', history: [] },
  ], mailboxes: {
    [rootId]: [{ id: 'message-10', from: 'user', to: rootId, timestamp, content: 'later' }],
    [childId]: [{ id: 'message-9', from: rootId, to: childId, timestamp, content: 'first' }],
  } }, { workspace: '.', capabilities, limits: { maxConcurrent: 1 }, runner: { async run(ctx) {
    order.push(ctx.minion.name);
    if (ctx.minion.id === rootId) await ctx.invoke('send', { to: 'user', content: 'done' });
    await ctx.invoke('sleep', {});
    return {};
  } } });
  assert.equal((await rt.continueRun()).status, 'completed');
  assert.deepEqual(order, ['child', 'root']);
});

test('budget reached during sleep does not mask wait completion on resume', async () => {
  const events: RuntimeEvent[] = [];
  let rootTurns = 0;
  let yielded: string | undefined;
  const rt = runtimeFor(async ctx => {
    if (ctx.minion.name === 'root') {
      if (++rootTurns === 1) {
        await ctx.invoke('wait', { members: ['child'] });
        return {};
      }
      await ctx.invoke('send', { to: 'user', content: 'done' });
    } else {
      ctx.emit({ type: 'model.complete', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
    }
    await ctx.invoke('sleep', {});
    yielded = ctx.yieldRequested?.();
    return { yieldReason: yielded };
  }, events, { maxTokens: 2, warnTokens: 0 });
  await rt.start(spec('root'));
  const child = await rt.spawn(rt.rootId, spec('child'));
  assert.equal((await rt.run()).reason, 'maxTokens');
  assert.equal(yielded, undefined);
  assert.equal(events.filter(e => e.type === 'minion.sleep' && e.minionId === child.id).length, 1);
  assert.equal((await rt.continueRun(undefined, { maxTokens: 3 })).status, 'completed');
});

test('runner result without authorized sleep cannot complete the run', async () => {
  const rt = runtimeFor(async ctx => {
    await ctx.invoke('send', { to: 'user', content: 'progress' });
    return { text: 'private', sleepRequested: true };
  });
  await rt.start(spec('root'));
  assert.equal((await rt.run()).status, 'stopped');
  assert.equal(rt.get(rt.rootId).history.at(-1)?.content, 'private');
});

test('new input after stop does not inherit old user messages', async () => {
  let first = true;
  const rt = runtimeFor(async ctx => {
    if (first) {
      first = false;
      await ctx.invoke('send', { to: 'user', content: 'progress' });
      rt.stop();
    } else await ctx.invoke('sleep', {});
    return {};
  });
  await rt.start(spec('root'));
  assert.equal((await rt.run()).output, 'progress');
  const limits = rt.getLimits();
  await assert.rejects(rt.beginContinuation('new input', { maxTokens: 500, maxTurns: -1 }), /maxTurns/);
  await assert.rejects(rt.beginContinuation('new input', { maxTokens: 500, maxTurns: 1 }), /Turn budget/);
  assert.deepEqual(rt.getLimits(), limits);
  const next = await rt.continueRun('new input');
  assert.equal(next.status, 'completed');
  assert.equal(next.output, undefined);
  assert.deepEqual(rt.getUserMessages(), []);
});

test('post-sleep and stale contexts cannot issue tools, claim mail or checkpoint', async () => {
  let stale: RunnerContext | undefined;
  let rejected = 0;
  const events: RuntimeEvent[] = [];
  const rt = runtimeFor(async ctx => {
    if (stale) {
      rt.sendFromUser('during');
      stale.checkpoint?.([]);
      stale.drainMessages?.();
      await stale.invoke('send', { to: 'user', content: 'stale' }).catch(() => rejected++);
      ctx.drainMessages?.();
      await ctx.invoke('send', { to: 'user', content: 'done' });
    } else {
      stale = ctx;
      rt.sendFromUser('next');
    }
    await ctx.invoke('sleep', {});
    await ctx.invoke('send', { to: 'user', content: 'late' }).catch(() => rejected++);
    assert.throws(() => rt.asPort().send(ctx.minion.id, 'user', 'late'), /already yielded/);
    return {};
  }, events, { maxTurns: 4 });
  await rt.start(spec('root'));
  const result = await rt.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'done');
  assert.equal(rejected, 3);
  assert.deepEqual(rt.get(rt.rootId).history.map(m => m.source?.id), ['message-0', 'message-1', 'message-2']);
  assert.equal(events.filter(e => e.type === 'mailbox.drain' && e.data?.pending === 0).length, 1);
});

test('beginResume rejects empty, over-budget or stale answers before emitting resume', async () => {
  const events: RuntimeEvent[] = [];
  const rootId = 'minion-0';
  const rt = Runtime.hydrate({
    rootId, status: 'waiting', askingActor: rootId, question: 'Choose', turns: 1,
    minions: [{ ...spec('root'), id: rootId, status: 'waiting', history: [] }],
  }, {
    workspace: '.', capabilities, limits: { maxTurns: 1 }, telemetry: { emit: e => { events.push(e); } },
    runner: { async run(ctx) {
      await ctx.invoke('send', { to: 'user', content: ctx.messages.at(-1)?.content });
      await ctx.invoke('sleep', {});
      return {};
    } },
  });
  await assert.rejects(rt.beginResume('  '), /answer/);
  await assert.rejects(rt.beginResume('answer', undefined, 'saved'), /Turn budget/);
  rt.updateConfig({ limits: { maxTurns: 4 } });
  const { completion } = await rt.beginResume('accepted', undefined, 'saved');
  await assert.rejects(rt.beginResume('stale'), /not waiting/);
  assert.equal((await completion).output, 'accepted');
  assert.deepEqual(events.filter(e => e.type === 'runtime.resume').map(e => e.data?.resumedFrom), ['saved']);
  assert.deepEqual(events.filter(e => e.type === 'user.resume').map(e => e.data?.answer), ['accepted']);
});

test('onlyTarget:false resumes other interrupted wakes without sending them the targeted instruction', async () => {
  const seen = new Map<string, string[]>();
  const rt = runtimeFor(async ctx => {
    if (ctx.messages[0]?.content === 'begin') {
      const { content, id, from } = ctx.messages[0];
      ctx.checkpoint?.([{ role: 'user', content, source: { id, from } }]);
      rt.stop();
      return {};
    }
    seen.set(ctx.minion.name, ctx.messages.map(m => m.content));
    if (ctx.minion.name === 'child') await ctx.invoke('send', { to: 'user', content: 'ok' });
    await ctx.invoke('sleep', {});
    return {};
  });
  await rt.start(spec('root'));
  await rt.spawn(rt.rootId, { ...spec('child'), start: 'standby', initialMessage: undefined });
  assert.equal((await rt.run()).status, 'stopped');
  assert.equal((await rt.continueRun('targeted', { targetId: 'child', onlyTarget: false })).status, 'completed');
  assert.deepEqual(seen.get('root'), []);
  assert.deepEqual(seen.get('child'), ['targeted']);
});

for (const interrupt of ['maxTokens', 'stop']) {
  test(`${interrupt}: hydrate resumes a checkpointed child without replay or fake wait completion`, async () => {
    let state: JsonObject = {};
    const events: RuntimeEvent[] = [];
    const options = {
      workspace: process.cwd(), capabilities, limits: { maxTokens: 2, maxConcurrent: 1, maxDeadlockWakeups: 0 },
      persistState: (s: JsonObject) => { state = s; },
      telemetry: { emit: (e: RuntimeEvent) => { events.push(e); } },
    };
    const rt = new Runtime({ ...options, runner: { async run(ctx) {
      if (ctx.minion.name === 'root') {
        await ctx.invoke('wait', { members: ['child'] });
        return {};
      }
      ctx.checkpoint?.(ctx.messages.map(({ content, id, from }) => ({ role: 'user', content, source: { id, from } })));
      if (interrupt === 'stop') rt.stop();
      else ctx.emit({ type: 'model.complete', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
      return { yieldReason: ctx.yieldRequested?.() };
    } } });
    await rt.start(spec('root'));
    await rt.spawn(rt.rootId, spec('child'));
    assert.equal((await rt.run()).status, 'stopped');
    assert.equal(events.filter(e => e.type === 'minion.sleep').length, 0);
    const resumed: string[] = [];
    const hydrated = Runtime.hydrate(state, { ...options, runner: { async run(ctx) {
      resumed.push(ctx.minion.name);
      if (ctx.minion.name === 'child') {
        assert.equal(ctx.messages.length, 0);
        assert.deepEqual(ctx.history.map(m => m.content), ['begin']);
      } else await ctx.invoke('send', { to: 'user', content: 'ready' });
      await ctx.invoke('sleep', {});
      return {};
    } } });
    assert.equal((await hydrated.continueRun(undefined, { maxTokens: 4 })).status, 'completed');
    assert.deepEqual(resumed, ['child', 'root']);
  });
}
