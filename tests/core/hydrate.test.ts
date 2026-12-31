import assert from 'node:assert/strict';
import test from 'node:test';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import type { JsonObject, Message, Minion, RuntimeOptions } from '../../src/core/types/index.js';

const capabilities = createOrgCapabilities({ capture: async () => 's1', restore: async () => {}, diff: async () => '' });
const grants = capabilities.map(({ name }) => ({ name, delegable: true }));
const rootId = 'minion-0', worker = 'minion-1', waiter = 'minion-2';
const member = (id: string, status = 'idle'): Minion => ({
  id, status, name: id === rootId ? 'root' : id === worker ? 'worker' : 'waiter', model: 'test',
  ...(id !== rootId ? { parentId: rootId, contacts: [rootId] } : {}),
  capabilities: grants, instructions: 'fixture', history: [],
});
const mail = (to: string, id: number): Message => ({
  id: `message-${id}`, from: 'user', to, timestamp: new Date(0).toISOString(), content: `task ${id}`,
});
const limits = { maxConcurrent: 1, maxTurns: 12, maxDeadlockWakeups: 0 };
const wait = { waitingFor: [worker], waitTargets: [worker], waitWakeIds: { [worker]: 2 } };

for (const status of ['queued', 'running']) {
  test(`hydrate: a ${status} retry is schedulable even while its previous error remains visible`, async () => {
    const order: string[] = [];
    const runtime = Runtime.hydrate({
      rootId, status: 'running', minions: [member(rootId, 'waiting'), { ...member(worker, status), lastError: 'previous failure' }],
      [status === 'queued' ? 'mailboxes' : 'claimedMessages']: { [worker]: [mail(worker, 4)] },
      waitStates: { [rootId]: wait }, wakeState: { [worker]: { sequence: status === 'queued' ? 1 : 2 } },
    }, { workspace: '.', limits, capabilities, runner: { async run(ctx) {
      order.push(ctx.minion.id);
      if (ctx.minion.id === worker) assert.deepEqual(ctx.messages.map(m => m.id), ['message-4']);
      else {
        assert.deepEqual(ctx.messages.map(m => m.metadata?.settledBy), [[worker]]);
        await ctx.invoke('send', { to: 'user', content: 'recovered' });
      }
      await ctx.invoke('sleep', {});
      return {};
    } } });
    const result = await runtime.continueRun();
    assert.deepEqual(order, [worker, rootId]);
    assert.equal(result.status, 'completed');
    assert.equal(runtime.get(worker).lastError, undefined);
  });
}

test('hydrate: event file deltas survive reordering, legacy partial receipts and repeated saves per recipient', async () => {
  const files = Array.from({ length: 10 }, (_, i) => `f${i}.ts`);
  // A legacy snapshot has ownership but no receipts. Report its files on first send.
  let saved: JsonObject = {
    rootId, status: 'completed', minions: [member(rootId), member(worker), member(waiter)],
    touchedByMinion: { [rootId]: files },
  };
  const user: unknown[] = [], peers: unknown[] = [];
  const run = async (live: string[], recipients: string[]) => {
    const runtime = Runtime.hydrate(JSON.parse(JSON.stringify(saved)), {
      workspace: '.', capabilities, limits, persistState: state => { saved = state; },
      touchedFiles: id => id === rootId ? live : [],
      telemetry: { emit(event) {
        if (event.type === 'user.message') user.push(event.data?.touchedFiles);
        if (event.type === 'mailbox.send' && event.data?.from === rootId && event.data?.to !== 'user') {
          peers.push(event.data?.touchedFiles);
        }
      } },
      runner: { async run(ctx) {
        if (ctx.minion.id === rootId) await ctx.invoke('send', { to: recipients, content: 'update' });
        await ctx.invoke('sleep', {});
        return {};
      } },
    });
    assert.equal((await runtime.continueRun('next')).status, 'completed');
  };
  await run([], ['user', worker]);
  assert.deepEqual(saved.reportedFileIndices, { [rootId]: { user: 'all', [worker]: 'all' } });
  // Before peer file reports moved to events only the first eight paths had been reported.
  saved.reportedFileIndices = { [rootId]: { user: 'all', [worker]: [0, 1, 2, 3, 4, 5, 6, 7] } };
  // A newly touched path sorts between previously reported files before this save.
  await run(['f2a.ts'], [waiter]);
  await run([], ['user', worker, waiter]);
  await run([], ['user', worker, waiter]);
  assert.deepEqual(user, [files, ['f2a.ts'], undefined]);
  assert.deepEqual(peers, [files, [...files, 'f2a.ts'].sort(), ['f2a.ts', 'f8.ts', 'f9.ts'], undefined, undefined, undefined]);
});

test('hydrate: isolating a targeted turn does not cancel another member’s active wait or suspended wait', async () => {
  let saved!: JsonObject;
  const order: string[] = [];
  const options: RuntimeOptions = { workspace: '.', limits, capabilities, persistState: state => { saved = state; },
    runner: { async run(ctx) {
      order.push(ctx.minion.id);
      await ctx.invoke('sleep', {});
      return {};
    } },
  };
  const pausedManager = { waitingFor: [], suspendedWait: wait };
  let runtime = Runtime.hydrate({
    rootId, status: 'stopped', minions: [member(rootId), member(worker, 'failed'), member(waiter, 'waiting')],
    mailboxes: { [waiter]: [mail(waiter, 1)], [rootId]: [mail(rootId, 2)] },
    waitStates: { [waiter]: wait, [rootId]: pausedManager },
  }, options);
  await runtime.continueRun('isolated', { targetId: worker, onlyTarget: true });
  assert.deepEqual(saved.pausedMinions, [rootId, waiter]);
  assert.deepEqual((saved.minions as Minion[]).map(m => m.retryable), [true, false, false]);
  runtime = Runtime.hydrate(saved, options);
  await runtime.continueRun('queued only', { targetId: waiter });
  assert.deepEqual(order, [worker]);
  assert.deepEqual(saved.waitStates, { [waiter]: wait, [rootId]: pausedManager });
});

test('hydrate: reconciling a sleep receipt never substitutes later mail or infers legacy wait mail', async () => {
  for (const id of [undefined, 'message-3', 'message-4']) {
    const receipts: Message[] = [];
    const runtime = Runtime.hydrate({
      rootId, status: 'stopped', minions: [member(rootId, 'waiting'), member(worker, 'queued')],
      mailboxes: { [worker]: [{ ...mail(worker, 4), from: rootId }] },
      wakeState: { [worker]: { sequence: 2, lastSleepWakeId: 2 } },
      waitStates: { [rootId]: { ...wait, ...(id ? { waitMailIds: { [worker]: id } } : {}) } },
    }, { workspace: '.', limits, capabilities, runner: { async run(ctx) {
      if (ctx.minion.id === rootId) receipts.push(...ctx.messages);
      await ctx.invoke('sleep', {});
      return {};
    } } });
    assert.equal((await runtime.continueRun()).status, 'completed');
    assert.deepEqual(receipts.map(m => m.metadata?.unclaimedBy), [id === 'message-4' ? [worker] : undefined]);
  }
});

test('hydrate: partial progress preserves unclaimed mail receipts across pause, retirement and requeue', async () => {
  const retired = 'minion-3';
  const progress = { ...wait, waitTargets: [worker, retired], waitWakeIds: { [worker]: 2, [retired]: 1 },
    waitMailIds: { [retired]: 'message-4' } };
  let saved!: JsonObject;
  const options: RuntimeOptions = { workspace: '.', limits, capabilities, persistState: state => { saved = state; },
    runner: { async run(ctx) {
      await ctx.invoke('sleep', {});
      return {};
    } },
  };
  const runtime = Runtime.hydrate({
    rootId, status: 'stopped', minions: [member(rootId), member(worker), member(waiter), member(retired, 'retired')],
    waitStates: { [rootId]: { waitingFor: [], suspendedWait: progress }, [waiter]: progress },
    pausedMinions: [rootId, waiter], wakeState: { [retired]: { sequence: 1, lastSleepWakeId: 1 } },
  }, options);
  await runtime.continueRun('first', { targetId: worker });
  assert.deepEqual(saved.waitStates, { [rootId]: { waitingFor: [], suspendedWait: progress }, [waiter]: progress });
  await Runtime.hydrate(saved, options).continueRun('second', { targetId: worker });
  assert.equal(saved.waitStates, undefined);
  assert.deepEqual(saved.pausedMinions, [rootId, waiter]);
  await Runtime.hydrate(saved, options).continueRun('third', { targetId: worker });
  const queued = saved.mailboxes as Record<string, Message[]>;
  for (const id of [rootId, waiter]) {
    assert.deepEqual(queued[id]?.map(m => m.metadata?.settledBy), [[worker, retired]]);
    assert.deepEqual(queued[id]?.map(m => m.metadata?.unclaimedBy), [[retired]]);
    assert.match(queued[id]![0]!.content, /still queued at sleep: minion-3/);
  }
});

test('hydrate: only the legacy yield control survives, never private reply caches or notes', async () => {
  let saved!: JsonObject;
  const runtime = Runtime.hydrate({
    rootId, status: 'stopped', minions: [member(rootId), { ...member(worker), note: 'private', retryable: false }],
    wakeState: { [worker]: { sequence: 2, lastSleepWakeId: 1 } },
    lastReplies: { [worker]: { reply: 'private', sentSummary: 'private', yieldReason: 'max_steps' } },
  }, { workspace: '.', limits, capabilities, persistState: state => { saved = state; }, runner: { async run(ctx) {
    runtime.wait(ctx.minion.id, [worker]);
    return {};
  } } });
  await runtime.continueRun('check');
  assert.equal(runtime.get(rootId).status, 'waiting');
  assert.equal((saved.wakeState as Record<string, JsonObject>)[worker]?.lastYieldReason, 'max_steps');
  assert.equal(saved.lastReplies, undefined);
  assert.equal((saved.minions as Minion[])[1]?.retryable, true);
  assert.doesNotMatch(JSON.stringify(saved), /private/);
});

test('hydrate: an explicit zero-mail retry survives a crash before dispatch, without waking root', async () => {
  let crash!: JsonObject;
  let runtime: Runtime;
  const order: string[] = [];
  const options: RuntimeOptions = { workspace: '.', capabilities, limits,
    persistState: snapshot => { if (!crash) crash = snapshot; },
    runner: { async run(ctx) {
      order.push(ctx.minion.id);
      assert.deepEqual(ctx.messages, []);
      runtime.stop('checked');
      return {};
    } },
  };
  runtime = Runtime.hydrate({ rootId, status: 'stopped', minions: [member(rootId), member(worker, 'failed')] }, options);
  await runtime.retryMinion(worker);
  assert.equal((crash.minions as Minion[])[1]?.status, 'queued');
  runtime = Runtime.hydrate(crash, options);
  await runtime.continueRun();
  assert.deepEqual(order, [worker, worker]);
});

test('hydrate: an indirect manager interruption preserves exactly one notice and leaves downstream waiting', async () => {
  const notice = { ...mail(rootId, 8), from: 'system', metadata: { failureNotice: true, failedMemberId: worker, failedWakeId: 2 } };
  const indirect = { waitingFor: [waiter], waitTargets: [waiter], waitWakeIds: { [waiter]: 1 } };
  let saved: JsonObject = {
    rootId, status: 'running', minions: [member(rootId, 'waiting'), member(worker, 'failed'), member(waiter, 'waiting')],
    wakeState: { [worker]: { sequence: 2 } }, waitStates: { [rootId]: indirect, [waiter]: wait },
    mailboxes: { [rootId]: [notice], [waiter]: [mail(waiter, 7)] }, claimedMessages: { [rootId]: [notice] },
  };
  const delivered: Message[] = [];
  const options: RuntimeOptions = { workspace: '.', limits, capabilities, persistState: state => { saved = state; },
    runner: { async run(ctx) {
      delivered.push(...ctx.messages);
      await ctx.invoke('sleep', {});
      return {};
    } },
  };
  const restored = Runtime.hydrate(saved, options);
  assert.equal(restored.get(rootId).status, 'queued');
  await restored.continueRun();
  assert.deepEqual(delivered, [notice]);
  assert.deepEqual(saved.waitStates, { [waiter]: wait, [rootId]: { waitingFor: [], suspendedWait: indirect } });
  const again = Runtime.hydrate(saved, options);
  assert.equal(again.get(waiter).status, 'waiting');
  assert.equal(again.get(rootId).status, 'idle');
});

test('hydrate: a missing counter cannot reuse an acknowledged ID and drop a new message on the next restart', async () => {
  const root = member(rootId);
  root.history.push({ role: 'user', content: 'seen', source: { id: 'message-0', from: 'user' } });
  let crash!: JsonObject;
  const delivered: Message[] = [];
  const options: RuntimeOptions = { workspace: '.', limits, capabilities, persistState: state => { crash ??= state; },
    runner: { async run(ctx) {
      delivered.push(...ctx.messages);
      await ctx.invoke('sleep', {});
      return {};
    } },
  };
  const recovered = Runtime.hydrate({ rootId, status: 'stopped', minions: [root] }, options);
  await recovered.continueRun('new');
  assert.equal(delivered[0]?.id, 'message-1');
  assert.equal(Runtime.hydrate(crash, options).get(rootId).status, 'queued');
});

test('hydrate: the third failed delivery dead-letters once even across restarts', async () => {
  let saved: JsonObject = {
    rootId, status: 'stopped', minions: [member(rootId), member(worker, 'queued')], mailboxes: { [worker]: [mail(worker, 1)] },
  };
  const attempts: string[] = [];
  const options: RuntimeOptions = { workspace: '.', capabilities, limits, persistState: state => { saved = state; },
    runner: { async run(ctx) {
      if (ctx.minion.id === worker) {
        attempts.push(...ctx.messages.map(m => m.id));
        throw new Error('crash');
      }
      await ctx.invoke('sleep', {});
      return {};
    } },
  };
  await Runtime.hydrate(saved, options).continueRun();
  for (let i = 0; i < 2; ++i) await Runtime.hydrate(saved, options).retryMinion(worker);
  assert.deepEqual(attempts, Array(3).fill('message-1'));
  const letters = saved.deadLetters as JsonObject[];
  assert.equal(letters.length, 1);
  assert.match(String(letters[0]?.reason), /3 failed wakes/);
  assert.equal(saved.deliveryAttempts, undefined);
  await Runtime.hydrate(saved, options).continueRun('review');
  assert.deepEqual(saved.deadLetters, letters);
});
