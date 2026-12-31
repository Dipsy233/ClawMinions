import test from 'node:test';
import assert from 'node:assert/strict';
import { Runtime } from '../../src/core/runtime/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import type { JsonObject, MinionSpec, RuntimeEvent } from '../../src/core/types/index.js';

const capabilities = createOrgCapabilities({ capture: async () => 's1', restore: async () => {}, diff: async () => '' });
const grants = capabilities.map(({ name }) => ({ name, delegable: true }));
const spec = (name: string): MinionSpec => ({ name, instructions: 'Test wake lifecycle', model: 'custom', capabilities: grants, initialMessage: 'begin' });

test('only explicit normal sleep emits minion.sleep with the matching wakeId', async () => {
  const events: RuntimeEvent[] = [];
  let rootWakes = 0;
  let runtime!: Runtime;
  runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxConcurrent: 1 },
    telemetry: { emit: event => { events.push(event); } },
    runner: { async run(ctx) {
      if (ctx.minion.name === 'root' && ++rootWakes === 1) {
        const normal = await runtime.spawn(ctx.minion.id, spec('normal'));
        await runtime.spawn(ctx.minion.id, spec('returned'));
        await runtime.spawn(ctx.minion.id, spec('failed'));
        runtime.wait(ctx.minion.id, [normal.id]);
        assert.throws(() => runtime.sleep(ctx.minion.id), /already yielded/);
      } else if (ctx.minion.name === 'normal') {
        runtime.sleep(ctx.minion.id);
        assert.throws(() => runtime.asPort().wait(ctx.minion.id), /already yielded/);
      } else if (ctx.minion.name === 'failed') {
        return { error: 'deliberate failure' };
      }
      return {};
    } },
  });
  await runtime.start(spec('root'));
  await runtime.run();
  const normalId = runtime.get('normal').id;
  const sleeps = events.filter(event => event.type === 'minion.sleep');
  assert.equal(sleeps.length, 1);
  const wake = events.find(event => event.type === 'minion.wake' && event.minionId === normalId)!;
  assert.equal(sleeps[0]!.data?.wakeId, wake.data!.wakeId);
  assert.equal(sleeps[0]!.data?.normal, true);
  assert.equal(sleeps[0]!.minionId, normalId);
  for (const [name, reason] of [['root', 'waiting_on_peers'], ['returned', 'returned'], ['failed', 'failed']]) {
    const id = runtime.get(name!).id;
    assert.ok(events.some(event => event.type === 'minion.wake.end' && event.minionId === id
      && event.data?.reason === reason && event.data?.normal === false), `${name} must end without normal sleep`);
  }
});

test('manager failure snapshots and hydrates suspended-only wait edges and wake ids', async () => {
  const events: RuntimeEvent[] = [];
  let saved: JsonObject = {};
  let armed: JsonObject | undefined;
  let runtime!: Runtime;
  let rootWakes = 0;
  const options = {
    workspace: '.', capabilities, limits: { maxConcurrent: 1 },
    telemetry: { emit: (event: RuntimeEvent) => { events.push(event); } },
    persistState: (state: JsonObject) => {
      saved = structuredClone(state);
      const waits = state.waitStates as Record<string, JsonObject> | undefined;
      const rootWait = waits?.[runtime.rootId!];
      if (rootWait?.waitWakeIds) armed = structuredClone(rootWait);
    },
    runner: { async run(ctx: import('../../src/core/types/index.js').RunnerContext) {
      if (ctx.minion.name === 'root') {
        if (++rootWakes === 1) {
          const failed = await runtime.spawn(ctx.minion.id, spec('failed'));
          const other = await runtime.spawn(ctx.minion.id, spec('other'));
          runtime.wait(ctx.minion.id, [failed.id, other.id], 'any');
        } else runtime.sleep(ctx.minion.id);
      } else if (ctx.minion.name === 'failed') return { error: 'deliberate failure' };
      return {};
    } },
  };
  runtime = new Runtime(options);
  await runtime.start(spec('root'));
  await runtime.run();
  assert.ok(armed, 'capture armed wait before failure');
  const wait = (saved.waitStates as Record<string, JsonObject>)[runtime.rootId!];
  assert.deepEqual(wait!.waitingFor, [], 'failure clears active edges so the manager can wake');
  assert.deepEqual(wait!.suspendedWait, {
    waitingFor: armed.waitingFor, waitTargets: armed.waitTargets, waitWakeIds: armed.waitWakeIds, waitMode: 'any',
  });
  assert.ok(events.some(event => event.type === 'wait.failed' && event.minionId === runtime.rootId && event.data?.retired === false));
  const failedId = runtime.get('failed').id;
  assert.ok(!events.some(event => event.type === 'minion.sleep' && event.minionId === failedId));
  const checkpoint = structuredClone(saved);
  runtime = Runtime.hydrate(checkpoint, options);
  // An idle hydrated run persists again without rebuilding the suspended wait.
  await runtime.run();
  assert.deepEqual((saved.waitStates as Record<string, JsonObject>)[runtime.rootId!], wait);
});

test('arming wait after failure reinterrupts the manager until the failed target is handled', async () => {
  const events: RuntimeEvent[] = [];
  let wakes = 0;
  let failedStatus: string | undefined;
  let childId = '';
  let armed: ReturnType<Runtime['wait']> | undefined;
  let runtime!: Runtime;
  runtime = new Runtime({ workspace: '.', capabilities, limits: { maxConcurrent: 1, maxTurns: 7 },
    telemetry: { emit: event => { events.push(event); } },
    runner: { async run(ctx) {
      if (ctx.minion.name === 'failed') return { error: 'deliberate failure' };
      if (++wakes === 1) {
        childId = (await runtime.spawn(ctx.minion.id, spec('failed'))).id;
        runtime.wait(ctx.minion.id, [childId]);
      } else if (wakes === 2) {
        failedStatus = runtime.get('failed').status;
        armed = runtime.wait(ctx.minion.id, ['failed']);
      } else {
        if (wakes === 3) {
          await runtime.retire(ctx.minion.id, 'failed');
          await ctx.invoke('send', { to: 'user', content: 'cancelled' });
        }
        await ctx.invoke('sleep', {});
      }
      return {};
    } },
  });
  const root = await runtime.start(spec('root'));
  const result = await runtime.run();
  assert.equal(failedStatus, 'failed');
  assert.deepEqual(armed, { waiting: true, pending: [childId] });
  assert.equal(result.status, 'completed');
  assert.equal(runtime.get(childId).status, 'retired');
  assert.deepEqual(events.filter(e => e.type === 'wait.failed' && e.minionId === root.id)
    .map(e => [e.data?.retired, e.data?.pending]), [[false, [childId]], [false, [childId]], [true, []]]);
  assert.ok(!events.some(event => event.type === 'wait.settled'));
});

test('sleep N settles its waiter exactly once even with work already queued for N+1', async () => {
  const events: RuntimeEvent[] = [];
  let workerWakes = 0;
  let completions = 0;
  let runtime!: Runtime;
  runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxConcurrent: 1, maxTurns: 8 },
    telemetry: { emit: event => { events.push(event); } },
    runner: { async run(ctx) {
      if (ctx.minion.name === 'worker') {
        await ctx.invoke('sleep', {});
        // Inject at the handoff boundary: the first wake exits directly into queued, never idle.
        if (++workerWakes === 1) runtime.sendFromUser('next task', ctx.minion.id);
      } else if (!workerWakes) {
        await runtime.spawn(ctx.minion.id, spec('worker'));
        await ctx.invoke('wait', { members: ['worker'], mode: 'any' });
      } else {
        completions += ctx.messages.filter(m => m.metadata?.waitCompletion).length;
        await ctx.invoke('send', { to: 'user', content: 'done' });
        await ctx.invoke('sleep', {});
      }
      return {};
    } },
  });
  const root = await runtime.start(spec('root'));
  await runtime.run();
  const worker = runtime.get('worker').id;
  const sleeps = events.filter(e => e.type === 'minion.sleep' && e.minionId === worker);
  assert.deepEqual(sleeps.map(e => e.data?.wakeId), [1, 2]);
  const settled = events.filter(e => e.type === 'wait.settled');
  assert.deepEqual(settled.map(e => [e.minionId, e.data]), [[root.id, { mode: 'any', settledBy: [worker] }]]);
  assert.equal(completions, 1);
  const secondWake = events.findIndex(e => e.type === 'minion.wake' && e.minionId === worker && e.data?.wakeId === 2);
  assert.ok(events.indexOf(sleeps[0]!) < events.indexOf(settled[0]!));
  assert.ok(events.indexOf(settled[0]!) < secondWake);
});

for (const claimNow of [false, true]) {
  test(`send then wait reports only pre-wait mail left unclaimed at sleep (drain=${claimNow})`, async () => {
    const events: RuntimeEvent[] = [];
    let started!: () => void, release!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    const armed = new Promise<void>(resolve => { release = resolve; });
    const deliveries: string[][] = [];
    const receipts: string[] = [];
    const runtime = new Runtime({
      workspace: '.', capabilities, limits: { maxConcurrent: 2, maxTurns: 8 },
      telemetry: { emit: event => { events.push(event); } },
      runner: { async run(ctx) {
        if (ctx.minion.name === 'worker') {
          const messages = [...ctx.messages];
          if (!deliveries.length) {
            started();
            await armed;
            if (claimNow) messages.push(...ctx.drainMessages!());
            runtime.sendFromUser('other sender', ctx.minion.id);
          }
          deliveries.push(messages.map(m => m.content));
        } else if (ctx.messages.some(m => m.metadata?.waitCompletion)) {
          receipts.push(...ctx.messages.map(m => m.content));
        } else {
          await running;
          try {
            await ctx.invoke('send', { to: 'worker', content: 'follow-up' });
            await ctx.invoke('wait', { members: ['worker'], mode: 'any' });
          } finally { release(); }
          return {};
        }
        await ctx.invoke('sleep', {});
        return {};
      } },
    });
    const root = await runtime.start(spec('root'));
    const worker = await runtime.spawn(root.id, spec('worker'));
    assert.equal((await runtime.run()).status, 'completed');
    assert.deepEqual(deliveries, claimNow ? [['begin', 'follow-up'], ['other sender']] : [['begin'], ['follow-up', 'other sender']]);
    assert.equal(receipts.length, 1);
    assert.match(receipts[0]!, /Wait completed .*: worker\./);
    assert.equal(receipts[0]!.includes('still queued at sleep: worker'), !claimNow);
    const settled = events.filter(e => e.type === 'wait.settled');
    assert.deepEqual(settled.map(e => e.data?.unclaimedBy), [claimNow ? undefined : [worker.id]]);
    assert.ok(events.indexOf(settled[0]!) < events.findIndex(e => e.type === 'minion.wake' && e.minionId === worker.id && e.data?.wakeId === 2));
  });
}

test('failure interrupts only the manager; a downstream dependency settles on the successful retry', async () => {
  const events: RuntimeEvent[] = [];
  const notices: string[] = [];
  let rootWakes = 0;
  let attempts = 0;
  let runtime!: Runtime;
  runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxConcurrent: 1, maxTurns: 10 },
    telemetry: { emit: event => { events.push(event); } },
    runner: { async run(ctx) {
      for (const message of ctx.messages) {
        if (message.from === 'system' && message.metadata?.waitFailure) notices.push(ctx.minion.id);
      }
      if (ctx.minion.name === 'worker' && ++attempts === 1) return { error: 'retryable failure' };
      if (ctx.minion.name === 'root') {
        if (++rootWakes === 1) {
          await runtime.spawn(ctx.minion.id, spec('worker'));
          await runtime.spawn(ctx.minion.id, { ...spec('verifier'), waitFor: ['worker'] });
          await ctx.invoke('wait', { members: ['worker'] });
          return {};
        }
        if (rootWakes === 2) {
          await ctx.invoke('send', { to: 'worker', content: 'retry' });
          await ctx.invoke('wait', { members: ['worker'] });
          return {};
        }
        await ctx.invoke('send', { to: 'user', content: 'recovered' });
      }
      await ctx.invoke('sleep', {});
      return {};
    } },
  });
  const root = await runtime.start(spec('root'));
  await runtime.run();
  const worker = runtime.get('worker').id;
  const verifier = runtime.get('verifier').id;
  assert.deepEqual(notices, [root.id]);
  assert.deepEqual(events.filter(e => e.type === 'wait.failed').map(e => e.minionId), [root.id]);
  const sleeps = events.filter(e => e.type === 'minion.sleep' && e.minionId === worker);
  assert.deepEqual(sleeps.map(e => e.data?.wakeId), [2]);
  const settled = events.filter(e => e.type === 'wait.settled');
  assert.deepEqual(settled.map(e => e.minionId).sort(), [root.id, verifier].sort());
  for (const event of settled) {
    assert.deepEqual(event.data?.settledBy, [worker]);
    assert.ok(events.indexOf(event) > events.indexOf(sleeps[0]!));
  }
  const verifierWakes = events.filter(e => e.type === 'minion.wake' && e.minionId === verifier);
  assert.equal(verifierWakes.length, 1);
  assert.ok(events.indexOf(verifierWakes[0]!) > events.indexOf(sleeps[0]!));
});

test('manager waiting on a downstream member gets one transitive failure notice and retains progress during recovery', async () => {
  const events: RuntimeEvent[] = [];
  const failures: string[] = [];
  let attempts = 0;
  let rootWakes = 0;
  const runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxConcurrent: 1, maxTurns: 10, maxDeadlockWakeups: 0 },
    telemetry: { emit: event => { events.push(event); } },
    runner: { async run(ctx) {
      for (const m of ctx.messages) if (m.metadata?.failureNotice) failures.push(ctx.minion.id);
      if (ctx.minion.name === 'worker' && ++attempts === 1) return { error: 'transient' };
      if (ctx.minion.name === 'root') {
        if (++rootWakes === 1) {
          await runtime.spawnTeam(ctx.minion.id, [spec('first'), spec('worker'), { ...spec('observer'), waitFor: ['worker'] }]);
          await ctx.invoke('wait', { members: ['first', 'observer'] });
          return {};
        }
        if (rootWakes === 2) await ctx.invoke('send', { to: 'worker', content: 'retry' });
        else await ctx.invoke('send', { to: 'user', content: 'recovered' });
      }
      await ctx.invoke('sleep', {});
      return {};
    } },
  });
  const root = await runtime.start(spec('root'));
  assert.equal((await runtime.run()).status, 'completed');
  const observer = runtime.get('observer').id;
  const targets = [runtime.get('first').id, observer];
  assert.deepEqual(failures, [root.id]);
  assert.deepEqual(events.filter(e => e.type === 'minion.wait' && e.minionId === root.id).map(e => e.data?.pending), [targets, [observer]]);
  assert.deepEqual(events.filter(e => e.type === 'wait.failed').map(e => [e.minionId, e.data?.pending, e.data?.targets]), [[root.id, [observer], targets]]);
  assert.deepEqual(events.filter(e => e.type === 'wait.settled').map(e => [e.minionId, e.data?.settledBy]), [
    [observer, [runtime.get('worker').id]], [root.id, targets],
  ]);
});

test('retiring a manager updates prompt and roster handles without reparenting or granting contacts', async () => {
  const displayed: unknown[] = [];
  const runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxConcurrent: 1, maxDeadlockWakeups: 0 },
    runner: { async run(ctx) {
      if (ctx.minion.name === 'worker') {
        const list = await ctx.invoke('members', {}) as JsonObject[];
        const detail = await ctx.invoke('members', { member: 'worker' }) as JsonObject;
        displayed.push(ctx.managerName, list.find(m => m.name === 'worker')?.manager, detail.manager, detail.parentId, detail.contacts);
      }
      if (ctx.minion.name === 'root') await ctx.invoke('send', { to: 'user', content: 'done' });
      await ctx.invoke('sleep', {});
      return {};
    } },
  });
  const root = await runtime.start(spec('root'));
  const [lead, middle] = await runtime.spawnTeam(root.id, [
    spec('lead'), { ...spec('middle'), manager: 'lead' }, { ...spec('worker'), manager: 'middle' },
  ], { linkPeers: false });
  await runtime.retire(root.id, middle!.id);
  await runtime.spawn(root.id, spec('middle')); // A recycled name must not become the worker's manager.
  assert.deepEqual(runtime.wait(lead!.id), { waiting: false, pending: [] });
  assert.equal((await runtime.run()).status, 'completed');
  assert.deepEqual(displayed, ['lead', 'lead', 'lead', middle!.id, []]);
  assert.equal(runtime.get('worker').parentId, middle!.id);
});

test('retiring the manager of a failed child interrupts the new manager’s existing wait', async () => {
  const notices: string[] = [];
  let failedChild: JsonObject | undefined;
  const events: RuntimeEvent[] = [];
  const runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxConcurrent: 1, maxTurns: 6, maxDeadlockWakeups: 0 },
    telemetry: { emit: event => { events.push(event); } },
    runner: { async run(ctx) {
      for (const m of ctx.messages) if (m.metadata?.failureNotice) notices.push(ctx.minion.name);
      if (ctx.minion.name === 'worker') return { error: 'transient' };
      if (ctx.minion.name === 'manager') {
        await runtime.retire(ctx.minion.id, ctx.minion.id);
        return {};
      }
      if (ctx.messages.some(m => m.metadata?.failureNotice)) {
        failedChild = await ctx.invoke('members', { member: 'worker' }) as JsonObject;
        await runtime.retire(ctx.minion.id, 'worker');
      } else await ctx.invoke('send', { to: 'user', content: 'handled' });
      await ctx.invoke('sleep', {});
      return {};
    } },
  });
  const root = await runtime.start(spec('root'));
  await runtime.spawnTeam(root.id, [{ ...spec('worker'), manager: 'manager' }, spec('manager')]);
  runtime.wait(root.id, ['worker']);
  assert.equal((await runtime.run()).status, 'completed');
  assert.deepEqual(notices, ['manager', 'root']);
  assert.equal(failedChild?.manager, 'root');
  assert.equal(failedChild?.needsAttention, true);
  assert.equal(failedChild?.lastError, undefined);
  assert.deepEqual(events.filter(e => e.type === 'wait.failed').map(e => e.data?.retired), [false, true]);
  assert.ok(!events.some(e => e.type === 'wait.settled'));
});

for (const spare of [false, true]) {
  test(`retiring an any-wait exit interrupts only a newly closed cycle (spare=${spare})`, async () => {
    const events: RuntimeEvent[] = [];
    const runtime = new Runtime({
      workspace: '.', capabilities, limits: { maxConcurrent: 1, maxTurns: 12, maxDeadlockWakeups: 0 },
      telemetry: { emit: event => { events.push(event); } },
      runner: { async run(ctx) {
        if (ctx.minion.name === 'manager') await runtime.retire(ctx.minion.id, 'exit');
        if (ctx.minion.name === 'root') await ctx.invoke('send', { to: 'user', content: 'finished' });
        await ctx.invoke('sleep', {});
        return {};
      } },
    });
    const root = await runtime.start(spec('root'));
    await runtime.spawnTeam(root.id, [
      spec('manager'),
      { ...spec('A'), waitFor: spare ? ['B', 'exit', 'spare'] : ['B', 'exit'], waitMode: 'any' },
      { ...spec('B'), waitFor: ['A'] }, { ...spec('exit'), manager: 'manager' },
      ...(spare ? [spec('spare')] : []),
    ]);
    runtime.wait(root.id, ['A']);
    assert.equal((await runtime.run()).status, 'completed');
    const a = runtime.get('A').id;
    const winner = runtime.get(spare ? 'spare' : 'B').id;
    const interrupted = events.filter(e => e.type === 'wait.failed');
    assert.deepEqual(interrupted.map(e => [e.minionId, e.data?.suspended]), [[a, !spare]]);
    const settled = events.filter(e => e.type === 'wait.settled' && e.minionId === a);
    assert.deepEqual(settled.map(e => e.data?.settledBy), [[winner]]);
    const sleep = events.findIndex(e => e.type === 'minion.sleep' && e.minionId === winner);
    assert.ok(sleep >= 0 && events.indexOf(settled[0]!) > sleep);
  });
}

test('retiring an already completed member preserves its receipt in an all-wait', async () => {
  const events: RuntimeEvent[] = [];
  const runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxConcurrent: 1, maxTurns: 6 },
    telemetry: { emit: event => { events.push(event); } },
    runner: { async run(ctx) {
      if (ctx.minion.name === 'manager') await runtime.retire(ctx.minion.id, 'early');
      if (ctx.minion.name === 'root') await ctx.invoke('send', { to: 'user', content: 'done' });
      await ctx.invoke('sleep', {});
      return {};
    } },
  });
  const root = await runtime.start(spec('root'));
  const actors = await runtime.spawnTeam(root.id, [{ ...spec('early'), manager: 'manager' }, spec('manager'), spec('late')]);
  runtime.wait(root.id, ['early', 'late']);
  assert.equal((await runtime.run()).status, 'completed');
  assert.deepEqual(events.filter(e => e.type === 'wait.settled').map(e => e.data?.settledBy), [[actors[0]!.id, actors[2]!.id]]);
  assert.ok(!events.some(e => e.type === 'wait.failed'));
});

test('send and wait still require grants at both boundaries and built-in sleep remains caller-only', async () => {
  const events: RuntimeEvent[] = [];
  let verified = false;
  let runtime!: Runtime;
  runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxConcurrent: 1, maxTurns: 4 },
    telemetry: { emit: event => { events.push(event); } },
    runner: { async run(ctx) {
      if (ctx.minion.name === 'root') {
        const child = await runtime.spawn(ctx.minion.id, { ...spec('limited'), capabilities: [] });
        await ctx.invoke('send', { to: 'user', content: 'done' });
        await ctx.invoke('sleep', { targetId: child.id });
      } else {
        const id = ctx.minion.id;
        const port = runtime.asPort();
        await assert.rejects(ctx.invoke('send', { to: 'root', content: 'blocked' }), /Capability not held: send/);
        await assert.rejects(ctx.invoke('wait', { members: ['root'] }), /Capability not held: wait/);
        assert.throws(() => port.send(id, 'root', 'blocked'), /Capability not held: send/);
        assert.throws(() => port.wait(id, ['root']), /Capability not held: wait/);
        assert.deepEqual(ctx.capabilities.map(c => c.name), ['sleep']);
        await ctx.invoke('sleep', {});
        assert.throws(() => port.sleep(id), /already yielded/);
        verified = true;
      }
      return {};
    } },
  });
  const root = await runtime.start({ ...spec('root'), capabilities: grants.map(g => ({ ...g, delegable: g.name !== 'sleep' })) });
  await assert.rejects(runtime.spawn(root.id, spec('denied')), /not delegable by actor: sleep/);
  assert.equal((await runtime.run()).status, 'completed');
  assert.ok(verified);
  assert.deepEqual(events.filter(e => e.type === 'minion.sleep').map(e => e.minionId), [root.id, runtime.get('limited').id]);
  assert.ok(!events.some(e => e.type === 'minion.wait' || (e.type === 'mailbox.send' && e.data?.content === 'blocked')));
});
