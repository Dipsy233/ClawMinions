import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../../src/presentation/view/index.js';

test('member assignments survive configure and hydration; displayed grants follow revocations', () => {
  const store = new Store({}, 0);
  const original = '完整指令'.repeat(160) + '\n结尾';
  store.apply({ type: 'minion.spawn', minionId: 'w', data: {
    name: 'first', instructionsPreview: original.slice(0, 500), initialInstructions: original,
  } });
  store.apply({ type: 'minion.configure', minionId: 'w', data: {
    name: 'second', instructionsPreview: 'changed', capabilities: [{ name: 'read', delegable: true }],
  } });
  store.flush();
  const worker = store.getSnapshot().view.members.w;
  assert.equal(worker.initialInstructions, original);
  assert.equal(worker.instructions, 'changed');
  assert.equal(worker.name, 'second');
  assert.deepEqual(worker.capabilities, [{ name: 'read', delegable: true, deferred: false }]);

  store.apply({ type: 'minion.spawn', minionId: 'legacy', data: { instructionsPreview: 'partial' } });
  store.hydrate({ minions: [
    { id: 'w', instructions: 'changed again', capabilities: [] },
    { id: 'legacy', instructions: 'current' },
  ] });
  store.flush();
  const { w, legacy } = store.getSnapshot().view.members;
  assert.equal(w.initialInstructions, original);
  assert.equal(w.instructions, 'changed again');
  assert.deepEqual(w.capabilities, []);
  assert.equal(legacy.initialInstructions, undefined);
  assert.equal(legacy.instructions, 'current');
});
