import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initialView, rootId } from '@claw-view';
import { projectEvent } from './projectEvent';
import { actorLabel, resolveMemberTone } from '@claw-web/lib/format';
import { getAskerIds, getAskerLabel } from '@claw-web/lib/chatModel';
import { hydrateRuntimeSnapshot, parseRuntimeSnapshot } from './runtimeSnapshot';

test('hydrates only allowlisted fields from a PC session runtime snapshot', () => {
  // Shape emitted by the LAN adapter from the PC's live RuntimeState.
  const frame = {
    type: 'session_snapshot', runId: 'run-2026-12-16', status: 'completed',
    members: [
      { id: 'root', name: 'Coordinator', status: 'completed' },
      { id: 'minion-7', name: 'LAN backend', status: 'running' },
    ],
    goal: 'must not be projected', output: 'must not be projected', question: 'must not be projected',
    model: 'must not be projected', usage: { totalTokens: 999 },
  };
  const view = initialView();
  hydrateRuntimeSnapshot(view, frame);
  assert.equal(view.runId, 'run-2026-12-16');
  assert.equal(view.status, 'completed');
  assert.equal(view.members.root?.name, 'Coordinator');
  assert.equal(view.members.root?.status, 'idle');
  assert.equal(view.members['minion-7']?.name, 'LAN backend');
  assert.equal(view.members['minion-7']?.status, 'running');
  assert.equal(view.goal, '');
  assert.ok(!('deliveryOutput' in view));
  assert.equal(view.question, undefined);
  assert.equal(view.members.root?.usage.total, 0);
  assert.deepEqual(parseRuntimeSnapshot(frame), {
    runId: 'run-2026-12-16', status: 'completed',
    members: [{ id: 'root', name: 'Coordinator', status: 'completed' }, { id: 'minion-7', name: 'LAN backend', status: 'running' }],
  });
});

test('legacy snapshots prefer creation order over wake order without overriding known ancestry', () => {
  const members = [
    { id: 'main', name: 'Coordinator', status: 'idle' },
    { id: 'peer', name: 'Worker', status: 'running' },
  ];
  const frame = { type: 'session_snapshot', runId: 'r', status: 'running', members };
  assert.equal(parseRuntimeSnapshot({ ...frame, rootId: 'Worker' }).rootId, undefined);
  const view = initialView();
  projectEvent(view, { type: 'minion.wake', minionId: 'peer' });
  hydrateRuntimeSnapshot(view, frame);
  assert.equal(rootId(view), 'main');

  const replay = initialView();
  projectEvent(replay, { type: 'minion.spawn', minionId: 'peer', data: { parentId: 'main' } });
  hydrateRuntimeSnapshot(replay, { ...frame, members: members.toReversed() });
  assert.equal(rootId(replay), 'main');
  assert.equal(replay.members.peer?.parentId, 'main');
});

test('snapshot preserves peer waits and reconciles pending mail and retry permissions', () => {
  const view = initialView();
  const members = [
    { id: 'a', name: 'A', status: 'waiting', retryable: false },
    { id: 'b', name: 'B', status: 'failed', retryable: true },
    { id: 'c', name: 'C', status: 'idle', retryable: false },
  ];
  const frame = { type: 'session_snapshot', runId: 'run', status: 'running', members };
  const wait = { waitingFor: ['b'], waitTargets: ['b', 'c'], waitMode: 'all' };
  hydrateRuntimeSnapshot(view, {
    ...frame, waitStates: { a: { ...wait, private: 'hidden' } },
    pendingMessages: { a: 1, b: -1, unknown: 5 },
  });
  const a = view.members.a!;
  assert.deepEqual(a.waitState, { waitingFor: ['b'], waitTargets: ['b', 'c'], waitReported: ['c'], mode: 'all' });
  assert.equal(a.pendingMail, 1);
  assert.equal(view.members.b?.retryable, true);
  assert.equal(a.retryable, false);
  hydrateRuntimeSnapshot(view, frame); // Old LAN snapshots omit both maps.
  assert.equal(resolveMemberTone(view, a), 'peer-wait');
  hydrateRuntimeSnapshot(view, { ...frame, members: [{ ...members[0], status: 'idle' }], pendingMessages: { a: 0 } });
  assert.equal(a.waitState, undefined);
  assert.equal(a.pendingMail, 0);
  assert.equal(a.status, 'idle');
});

test('live mail drain and sleep do not leave a spurious queued wake on mobile', () => {
  const view = initialView();
  const emit = (type: string, data: Record<string, unknown>) => projectEvent(view, { type, minionId: 'a', data }, {});
  emit('minion.wake', { wakeId: 1, messageCount: 1 });
  emit('mailbox.send', { from: 'user', to: 'a', content: 'hi', recipientStatus: 'running', pending: 1 });
  assert.equal(view.members.a?.pendingMail, 1);
  emit('mailbox.drain', { pending: 0 });
  assert.equal(view.members.a?.pendingMail, 0);
  emit('minion.sleep', { wakeId: 1, normal: true, status: 'idle', pending: 0, retryable: false });
  assert.equal(view.members.a?.status, 'idle');
  assert.equal(view.members.a?.retryable, false);
});

test('merged questions retain all recipients across LAN state overlays', () => {
  const view = initialView();
  projectEvent(view, { type: 'user.question', minionId: 'a', data: { question: 'Q1' } }, {});
  projectEvent(view, { type: 'user.question', minionId: 'b', data: { question: 'Q2', mergedQuestion: 'Q1\n\nQ2', interrupted: ['c'] } }, {});
  hydrateRuntimeSnapshot(view, {
    type: 'session_snapshot', runId: 'run', status: 'waiting', askingActors: ['a', 'b', 'unknown'],
    members: ['a', 'b'].map(id => ({ id, name: id, status: 'waiting' })),
  });
  assert.deepEqual(getAskerIds(view), ['a', 'b']);
  const label = getAskerLabel(view);
  assert.ok(label.includes(actorLabel(view, 'a')) && label.includes(actorLabel(view, 'b')));
  assert.deepEqual(view.question?.interrupted, ['c']);
  assert.equal(view.question?.text, 'Q1\n\nQ2');
  projectEvent(view, { type: 'user.resume', minionId: 'a', data: { answer: 'ok', recipients: ['a', 'b'] } }, {});
  assert.equal(view.question, undefined);
  assert.equal(view.members.b?.status, 'queued');
});

test('handles empty standby session snapshot without polluting runId', () => {
  const view = initialView();
  hydrateRuntimeSnapshot(view, { type: 'session_snapshot', runId: '', status: null, members: [] });
  assert.ok(!view.runId);
  assert.equal(view.status, 'idle');
  assert.equal(Object.keys(view.members).length, 0);
});

test('rejects malformed or oversized runtime snapshot fields', () => {
  assert.throws(() => parseRuntimeSnapshot({ type: 'session_snapshot', runId: 'r', status: 'x'.repeat(49), members: [] }));
  assert.throws(() => parseRuntimeSnapshot({ type: 'session_snapshot', runId: 'r', status: null, members: [{ id: 'm', name: null, status: 12 }] }));
});
