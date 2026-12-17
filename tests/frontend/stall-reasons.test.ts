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
