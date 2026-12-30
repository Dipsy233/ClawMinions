import test from 'node:test';
import assert from 'node:assert/strict';
import { hydrateFromState, initialView, reduce, traceWaitChain } from '../../../src/presentation/view/index.js';

const epoch = Date.parse('2026-01-01T00:00:00Z');

function apply(view: ReturnType<typeof initialView>, ms: number, reason: string, extra: Record<string, unknown> = {}): void {
  reduce(view, {
    type: 'runtime.deadlock',
    timestamp: new Date(epoch + ms).toISOString(),
    data: { reason, ...extra },
  });
}

test('shared view classifies runtime stall diagnostics into distinct UI phrases', () => {
  const view = initialView();
  apply(view, 100, 'no_delivery', { wakeup: 1 });
  apply(view, 200, 'stalled', { wakeup: 1, maxWakeups: 1 });
  apply(view, 300, 'wait_cycle', { detail: 'Cyclic waitFor relationship involving "a"', members: ['a', 'b'] });

  assert.deepEqual(view.items.map(item => item.phrase?.k), [
    'evt.noDelivery',
    'evt.stalled',
    'evt.waitCycle',
  ]);
  assert.deepEqual(view.items.map(item => item.kind), ['warn', 'err', 'err']);
  assert.equal(view.items[2]?.phrase?.a?.detail, 'Cyclic waitFor relationship involving "a"');
});

test('legacy runtime.deadlock events without a reason remain no-delivery notices', () => {
  const view = initialView();
  reduce(view, {
    type: 'runtime.deadlock',
    timestamp: new Date(epoch).toISOString(),
    data: { wakeup: 1 },
  });

  assert.equal(view.items[0]?.phrase?.k, 'evt.noDelivery');
  assert.equal(view.deadlockWakeups, 1);
});

test('a persistence failure after a completion stops the visible run', () => {
  const view = initialView();
  reduce(view, { type: 'runtime.complete' });
  reduce(view, { type: 'runtime.persistence_error', ephemeral: true, data: { error: 'disk full' } });
  assert.equal(view.status, 'stopped');
  assert.match(view.stopReason!, /disk full/);
  assert.equal(view.items.at(-1)?.kind, 'err');
});

test('unresolved work is not a missing user message', () => {
  const view = initialView();
  apply(view, 100, 'unresolved', { wakeup: 2 });
  assert.equal(view.items[0]?.phrase?.k, 'evt.unresolved');
  assert.equal(view.deadlockWakeups, 2);
});

test('partial settlement survives thin snapshots, retirement and manager wait suspension', () => {
  const view = initialView();
  const minionId = 'manager';
  const pending = ['b', 'c'];
  const targets = ['a', ...pending];
  reduce(view, { type: 'minion.wait', minionId, data: { mode: 'all', pending, targets } });
  const member = view.members.manager!;
  assert.deepEqual(member.waitState?.waitReported, ['a']);
  reduce(view, { type: 'minion.retire', minionId: 'a' });
  reduce(view, { type: 'mailbox.send', minionId: 'user', data: { to: minionId, content: 'note', recipientStatus: 'waiting', pending: 1 } });
  const minions = [{ id: minionId, status: 'waiting' }];
  hydrateFromState(view, { minions });
  assert.equal(member.pendingMail, 1);
  assert.deepEqual(member.waitState?.waitTargets, targets);
  reduce(view, { type: 'wait.failed', minionId, data: { failedBy: ['b'], retired: true, pending: ['c'], targets: ['a', 'c'] } });
  assert.equal(member.status, 'waiting');
  assert.deepEqual(member.waitState?.waitReported, ['a']);
  hydrateFromState(view, { minions, waitStates: { manager: { waitingFor: ['c'], waitTargets: ['a', 'c'] } } });
  assert.deepEqual(member.waitState?.waitReported, ['a']);
  reduce(view, { type: 'wait.failed', minionId, data: { failedBy: ['c'], suspended: true, pending: ['c'], targets: ['a', 'c'] } });
  assert.equal(member.status, 'queued');
  assert.equal(member.waitState, undefined);
});

test('any with a runnable exit and convergent waits are not closed cycles', () => {
  const view = initialView();
  const wait = (minionId: string, mode: string, pending: string[]) => reduce(view, { type: 'minion.wait', minionId, data: { mode, pending, targets: pending } });
  wait('a', 'any', ['b', 'c']);
  wait('b', 'all', ['a']);
  assert.equal(traceWaitChain(view, 'b').hasCycle, false);
  wait('c', 'all', ['a']);
  assert.equal(traceWaitChain(view, 'a').hasCycle, true);
  wait('b', 'all', ['d']);
  wait('c', 'all', ['d']);
  assert.deepEqual(traceWaitChain(view, 'a'), { chain: ['b', 'd', 'c'], hasCycle: false });
});

test('running drain, wake end, paused mail and retryability are projected independently', () => {
  const view = initialView();
  const minionId = 'worker';
  reduce(view, { type: 'minion.wake', minionId });
  const m = view.members.worker!;
  reduce(view, { type: 'mailbox.send', minionId: 'peer', data: { to: minionId, recipientStatus: 'running', pending: 2, content: 'note' } });
  assert.equal(m.pendingMail, 2);
  reduce(view, { type: 'mailbox.drain', minionId, data: { pending: 0 } });
  assert.equal(m.status, 'running');
  assert.equal(m.pendingMail, 0);
  reduce(view, { type: 'minion.sleep', minionId, data: { normal: true, wakeId: 1, pending: 1, status: 'queued', retryable: false } });
  assert.equal(m.status, 'queued');
  assert.equal(m.pendingMail, 1);
  reduce(view, { type: 'minion.wake.end', minionId, data: { normal: false, wakeId: 2, reason: 'failed', pending: 1, status: 'failed', retryable: true } });
  assert.equal(m.retryable, true);
  hydrateFromState(view, { minions: [{ id: minionId, status: 'idle', retryable: false }], pendingMessages: { worker: 2 }, pausedMinions: [minionId] });
  assert.equal(m.status, 'idle');
  assert.equal(m.pendingMail, 2);
  assert.equal(m.retryable, false);
  reduce(view, { type: 'runtime.resume', minionId, data: { fromStatus: 'stopped' } });
  assert.equal(m.status, 'idle', 'a run-level resume must not queue a paused member');
});

test('shared view tracks standby, brief, configure/connect updates, wait progress, and liveText/liveTool streaming', () => {
  const view = initialView();
  reduce(view, {
    type: 'minion.spawn',
    minionId: 'minion-0',
    model: 'planner',
    timestamp: new Date(epoch).toISOString(),
    data: { parentId: null, name: 'orchestrator' },
  });
  assert.deepEqual(view.members['minion-0']?.contacts, ['user']);

  reduce(view, {
    type: 'minion.spawn',
    minionId: 'minion-1',
    model: 'worker',
    timestamp: new Date(epoch + 10).toISOString(),
    data: {
      parentId: 'minion-0',
      name: 'reviewer',
      start: 'standby',
      briefPreview: 'Review protocol changes',
      contacts: ['minion-0'],
    },
  });
  assert.equal(view.members['minion-1']?.standby, true);
  assert.equal(view.members['minion-1']?.brief, 'Review protocol changes');
  reduce(view, { type: 'minion.spawn', minionId: 'peer', data: { parentId: 'minion-0', name: 'peer' } });
  reduce(view, { type: 'minion.configure', minionId: 'minion-1', data: { contacts: ['minion-0', 'peer'] } });
  assert.ok(view.members.peer?.contacts.includes('minion-1'));
  reduce(view, { type: 'minion.configure', minionId: 'minion-1', data: { contacts: ['minion-0'] } });
  assert.ok(!view.members.peer?.contacts.includes('minion-1'));

  reduce(view, {
    type: 'mailbox.connect',
    minionId: 'minion-0',
    timestamp: new Date(epoch + 20).toISOString(),
    data: { leftId: 'minion-1', rightId: 'user' },
  });
  assert.ok(view.members['minion-1']?.contacts.includes('user'));

  reduce(view, {
    type: 'minion.configure',
    minionId: 'minion-1',
    timestamp: new Date(epoch + 30).toISOString(),
    data: {
      actorId: 'minion-0',
      fields: ['writablePaths', 'waitFor'],
      writablePaths: ['src/shared/**'],
      waitFor: ['minion-2', 'minion-3'],
    },
  });
  assert.equal(view.members['minion-1']?.standby, false);
  assert.deepEqual(view.members['minion-1']?.writablePaths, ['src/shared/**']);
  assert.deepEqual(view.members['minion-1']?.waitState?.waitingFor, ['minion-2', 'minion-3']);
  assert.deepEqual(view.members['minion-1']?.waitState?.waitTargets, ['minion-2', 'minion-3']);

  // Worker activity may stream, but sleep alone is not authoritative wait completion.
  reduce(view, { type: 'minion.spawn', minionId: 'minion-2', timestamp: new Date(epoch + 35).toISOString(), data: { parentId: 'minion-0', name: 'w2' } });
  reduce(view, { type: 'minion.wake', minionId: 'minion-2', timestamp: new Date(epoch + 40).toISOString() });
  reduce(view, {
    type: 'model.delta',
    minionId: 'minion-2',
    ephemeral: true,
    timestamp: new Date(epoch + 45).toISOString(),
    data: { requestId: 'req-1', kind: 'text', delta: 'Drafting module\nReady soon' },
  });
  assert.equal(view.members['minion-2']?.liveText, 'Ready soon');
  reduce(view, {
    type: 'model.delta',
    minionId: 'minion-2',
    ephemeral: true,
    timestamp: new Date(epoch + 46).toISOString(),
    data: { requestId: 'req-1', kind: 'tool', delta: 'write {"path":"a.ts"}' },
  });
  assert.equal(view.members['minion-2']?.liveTool, 'write {"path":"a.ts"}');
  reduce(view, {
    type: 'model.complete',
    minionId: 'minion-2',
    timestamp: new Date(epoch + 50).toISOString(),
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    data: { requestId: 'req-1', step: 1 },
  });
  assert.equal(view.members['minion-2']?.liveText, undefined);
  assert.equal(view.members['minion-2']?.liveTool, undefined);

  reduce(view, { type: 'minion.sleep', minionId: 'minion-2', timestamp: new Date(epoch + 60).toISOString() });
  assert.equal(view.members['minion-2']?.status, 'idle');
  assert.deepEqual(view.members['minion-1']?.waitState?.waitingFor, ['minion-2', 'minion-3']);
  assert.deepEqual(view.members['minion-1']?.waitState?.waitReported, []);

  reduce(view, {
    type: 'wait.failed',
    minionId: 'minion-1',
    timestamp: new Date(epoch + 70).toISOString(),
    data: { failedBy: ['minion-2'], mode: 'all', retired: true },
  });
  assert.equal(view.members['minion-1']?.status, 'waiting');
  assert.deepEqual(view.members['minion-1']?.waitState?.waitingFor, ['minion-3']);
  assert.deepEqual(view.members['minion-1']?.waitState?.waitTargets, ['minion-3']);
  assert.deepEqual(view.members['minion-1']?.waitState?.waitReported, []);
  assert.equal(view.items.at(-1)?.kind, 'warn');
  assert.equal(view.items.at(-1)?.phrase?.k, 'evt.waitFailed');
  reduce(view, {
    type: 'mailbox.send', minionId: 'system', timestamp: new Date(epoch + 80).toISOString(),
    data: { from: 'system', to: 'minion-1', content: 'worker retired', metadata: { failureNotice: true, failedMemberId: 'minion-2' } },
  });
  assert.equal(view.items.at(-1)?.kind, 'warn');
  assert.equal(view.items.at(-1)?.to, 'minion-1');
  assert.equal(view.items.at(-1)?.text, 'worker retired');
});
