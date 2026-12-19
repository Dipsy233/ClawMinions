import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialView } from '@claw-view';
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
    data: { from: 'orchestrator', to: 'user', content: 'Fixed layout', attachments: [att] },
  }, {});

  assert.equal(view.items.length, 2);
  assert.equal(view.items[0]?.attachments?.[0]?.uri, att.uri);
  assert.equal(view.items[0]?.attachments?.[0]?.width, 800);
  assert.equal(view.items[1]?.attachments?.[0]?.name, 'screenshot.png');
});
