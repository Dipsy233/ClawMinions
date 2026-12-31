import test from 'node:test';
import assert from 'node:assert/strict';
import { Store, rootId } from '../../../src/presentation/view/index.js';

test('explicit leader survives partial replay and a continuation addressed to a peer', () => {
  const store = new Store({}, 0);
  store.apply({ type: 'minion.wake', minionId: 'peer' });
  store.apply({ type: 'minion.spawn', minionId: 'lead', data: { parentId: null } });
  store.apply({ type: 'runtime.start', minionId: 'peer', data: { continuedFromPhase: 'stopped' } });
  store.flush();
  assert.equal(rootId(store.getSnapshot().view), 'lead');

  store.reset();
  assert.equal(rootId(store.getSnapshot().view), undefined);
  store.apply({ type: 'minion.wake', minionId: 'peer' });
  const minions = [{ id: 'peer' }, { id: 'other' }];
  store.hydrate({ rootId: 'other', minions });
  store.hydrate({ rootId: 'unknown', minions });
  store.flush();
  assert.equal(rootId(store.getSnapshot().view), 'other');
});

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
