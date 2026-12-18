import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initialView } from '@claw-view';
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
  assert.equal(view.deliveryOutput, undefined);
  assert.equal(view.question, undefined);
  assert.equal(view.members.root?.usage.total, 0);
  assert.deepEqual(parseRuntimeSnapshot(frame), {
    runId: 'run-2026-12-16', status: 'completed',
    members: [{ id: 'root', name: 'Coordinator', status: 'completed' }, { id: 'minion-7', name: 'LAN backend', status: 'running' }],
  });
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
