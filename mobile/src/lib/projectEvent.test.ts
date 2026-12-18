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
