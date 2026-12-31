import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTouchedFileOwners, initialView } from '@claw-view';
import { applyLanFrameToState, applyRunSnapshotToState, createInitialConnectionState } from './stream-consumer';
import { projectEvent } from './projectEvent';

test('validated LAN artifact projection preserves spaces and colons without summary aliases', () => {
  const view = initialView();
  const complete = (path: string) => projectEvent(view, { type: 'tool.complete', timestamp: new Date().toISOString(), minionId: 'author', data: { name: 'write', argsPreview: path } }, {});
  complete('report.txt');
  complete('team notes/review.md');
  complete('review:final.md');
  assert.deepEqual(view.members.author?.touchedFiles, ['report.txt', 'team notes/review.md', 'review:final.md']);
});

test('projectEvent preserves lazy AttachmentRef metadata on user and peer messages', () => {
  const view = initialView();
  const att = {
    id: `${'a'.repeat(64)}.png`,
    kind: 'staged' as const,
    uri: `attachment://${'a'.repeat(64)}.png`,
    mime: 'image/png',
    bytes: 2048,
    sha256: 'a'.repeat(64),
    width: 800,
    height: 600,
    name: 'screenshot.png',
  };
  const id = `${'b'.repeat(64)}.txt`;
  const text = {
    id, kind: 'staged', uri: `attachment://${id}`, sha256: 'b'.repeat(64), mime: 'text/plain',
    bytes: 101, name: 'readme.md', caption: '版本说明',
  };
  projectEvent(view, {
    seq: 1,
    type: 'runtime.start',
    timestamp: new Date().toISOString(),
    data: { goal: 'Fix UI bug', attachments: [att] },
  }, {});
  projectEvent(view, {
    seq: 2,
    type: 'mailbox.send',
    timestamp: new Date().toISOString(),
    minionId: 'orchestrator',
    data: { from: 'orchestrator', to: 'user', content: '[Attachments]', attachments: [att, text] },
  }, {});

  assert.equal(view.items.length, 2);
  assert.equal(view.items[0]?.attachments?.[0]?.uri, att.uri);
  assert.equal(view.items[0]?.attachments?.[0]?.width, 800);
  assert.equal(view.items[1]?.text, '');
  assert.deepEqual(view.items[1]?.attachments, [att, text]);
});

test('LAN reconnect retains snapshot-only files without crediting the first member and replaces them on session switch', () => {
  const ctx = { state: createInitialConnectionState(), prices: {}, sequence: 0, onActiveRunDeleted() {} };
  const state = {
    type: 'session_snapshot' as const, runId: 'a', status: 'running',
    members: [{ id: 'leader', name: null, status: 'running' }, { id: 'author', name: null, status: 'idle' }],
  };
  const path = 'team notes/review:final.md';
  const snapshot = {
    runId: 'a', state, touchedFiles: [path, 'notes/legacy.md', 'notes\\legacy.md', '', '   '],
    events: [
      { type: 'minion.spawn', minionId: 'leader' },
      { type: 'tool.complete', minionId: 'author', data: { name: 'write', artifactPath: path } },
    ],
  };
  applyRunSnapshotToState(ctx, snapshot);
  applyRunSnapshotToState(ctx, snapshot);
  const view = ctx.state.view;
  assert.deepEqual(view.sessionTouchedFiles, [path, 'notes/legacy.md']);
  assert.deepEqual(view.members.leader?.touchedFiles, []);
  assert.deepEqual(view.members.author?.touchedFiles, [path]);
  assert.deepEqual(getTouchedFileOwners(view).get('notes/legacy.md'), []);
  applyLanFrameToState(ctx, {
    type: 'event', runId: 'a', event: { type: 'tool.complete', minionId: 'author', data: { name: 'edit', argsPreview: 'notes/legacy.md' } },
  });
  assert.deepEqual(getTouchedFileOwners(view).get('notes/legacy.md'), ['author']);
  assert.equal(getTouchedFileOwners(view).size, 2);
  applyRunSnapshotToState(ctx, { runId: 'b', state: { ...state, runId: 'b', members: [] }, events: [], touchedFiles: ['new.md'] });
  assert.deepEqual([...getTouchedFileOwners(ctx.state.view)], [['new.md', []]]);
  assert.deepEqual(ctx.state.view.order, []);
});
