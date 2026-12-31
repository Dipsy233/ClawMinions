import assert from 'node:assert/strict';
import test from 'node:test';
import { rootId } from '@claw-view';
import { uiTerm } from '@claw-web/lib/format';
import { getViewIdentities } from '@claw-web/lib/mentions';
import { mobileDelivery, submissionKey } from '../features/chat/chatControls';
import { applyLanFrameToState, applyRunSnapshotToState, createInitialConnectionState } from '../features/connection/stream-consumer';

test('a peer-first LAN replay keeps one leader, its mentions and the actual room recipient on reconnect', async () => {
  const path = '../../../desktop/bridge/lan/lan-projector.mjs';
  const { projectLanSessionSnapshot } = await import(path);
  const ctx = { state: createInitialConnectionState(), prices: {}, sequence: 0, onActiveRunDeleted() {} };
  const minions = [
    { id: 'p', name: 'Reviewer', status: 'running' },
    { id: 'q', name: 'Editor', status: 'idle' },
    { id: 'lead', name: 'orchestrator', status: 'idle' },
  ];
  const state = projectLanSessionSnapshot({ rootId: 'lead', minions, status: 'running' }, 'run');
  const events = [{ type: 'minion.wake', minionId: 'p', seq: 4001 }];
  for (let i = 0; i < 2; i++) {
    applyRunSnapshotToState(ctx, { runId: 'run', state, events });
    const view = ctx.state.view;
    assert.equal(rootId(view), 'lead');
    applyLanFrameToState(ctx, state);
    const members = getViewIdentities(view).filter(m => !m.isUser);
    assert.deepEqual(members.filter(m => m.isRoot).map(m => m.id), ['lead']);
    assert.deepEqual(members.filter(m => m.aliases.includes('orchestrator')).map(m => m.id), ['lead']);
    assert.deepEqual(members.map(m => [m.label, m.cls]), [['Reviewer', 'a0'], ['Editor', 'a1'], [uiTerm('root'), 'aroot']]);
    assert.equal(mobileDelivery(view, 'root', '', false).targetId, 'lead');
    assert.equal(mobileDelivery(view, 'member:p', '', false).targetId, 'p');
  }

  // A late authoritative snapshot corrects a provisional ID without any new chat events.
  const next = { ...state, runId: 'next', rootId: undefined, status: 'stopped' };
  applyRunSnapshotToState(ctx, { runId: 'next', state: next, events: [] });
  const view = ctx.state.view;
  const pending = submissionKey(view, 'pc');
  applyLanFrameToState(ctx, { ...next, rootId: 'q' });
  applyLanFrameToState(ctx, state); // Stale session.
  assert.notEqual(submissionKey(view, 'pc'), pending);
  assert.equal(mobileDelivery(view, 'root', '', false).targetId, 'q');
});
