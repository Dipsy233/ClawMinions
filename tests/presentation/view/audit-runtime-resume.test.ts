import test from 'node:test';
import assert from 'node:assert/strict';
import { initialView, reduce } from '../../../src/presentation/view/index.js';

test('runtime.resume restores running lifecycle and queues its retry target without adding chat items', () => {
  const view = initialView();
  reduce(view, { type: 'runtime.start', minionId: 'root', timestamp: '2026-01-01T00:00:00.000Z' });
  reduce(view, { type: 'minion.spawn', minionId: 'worker', timestamp: '2026-01-01T00:00:01.000Z', data: { parentId: 'root' } });
  reduce(view, { type: 'runtime.stop', timestamp: '2026-01-01T00:00:02.000Z', data: { reason: 'paused' } });
  const itemCount = view.items.length;
  reduce(view, { type: 'runtime.resume', minionId: 'root', timestamp: '2026-01-01T00:00:03.000Z', data: { fromStatus: 'stopped', retryTarget: 'worker' } });

  assert.equal(view.status, 'running');
  assert.equal(view.stopReason, undefined);
  assert.equal(view.members.worker?.status, 'queued');
  assert.equal(view.items.length, itemCount, 'lifecycle resume is not a user-facing chat message');
});
