import test from 'node:test';
import assert from 'node:assert/strict';
import { initialView, reduce } from '../../src/shared/view/index.js';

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

  // Worker minion-2 finishes wake -> waitReported advances to 1/2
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
  assert.deepEqual(view.members['minion-1']?.waitState?.waitingFor, ['minion-3']);
  assert.deepEqual(view.members['minion-1']?.waitState?.waitReported, ['minion-2']);
});
