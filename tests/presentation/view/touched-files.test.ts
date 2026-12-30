import test from 'node:test';
import assert from 'node:assert/strict';
import { getTouchedFileOwners, hydrateFromState, initialView, reduce } from '../../../src/presentation/view/index.js';

test('write evidence preserves paths independently of line ranges, tool summaries and clipped arguments', () => {
  const view = initialView();
  const complete = (data: Record<string, unknown>) => reduce(view, { type: 'tool.complete', minionId: 'writer', data });
  const path = 'project notes/review:42';
  const args = { path, startLine: 2, endLine: 6 };
  complete({ name: 'workspace.edit', arguments: JSON.stringify(args) });
  assert.equal(view.items.at(-1)?.toolTarget, `${path}:2-6`);
  complete({ name: 'write', args: { path } });
  complete({ name: 'edit', argsPreview: JSON.stringify(args) });
  complete({ name: 'workspace.write', artifactPath: 'report:final.md', argsPreview: 'wrong.md' });
  complete({ name: 'write', arguments: JSON.stringify({ path: 'a "quoted" path.md', content: 'x'.repeat(1300) }).slice(0, 1200) });
  assert.deepEqual(view.members.writer?.touchedFiles, [path, 'report:final.md', 'a "quoted" path.md']);
});

test('failed, unrelated and ambiguous tool events never establish authorship', () => {
  const view = initialView();
  const data = { name: 'edit', artifactPath: 'pending', argsPreview: 'preview' };
  for (const type of ['tool.start', 'tool.error']) reduce(view, { type, minionId: 'a', data });
  for (const event of [
    { ...data, ok: false }, { ...data, name: 'workspace.read' },
    { name: 'write', arguments: '{"path":"clipped' },
    { name: 'edit', arguments: '{"command":"not-a-path"}' },
    { name: 'write', resultPreview: 'wrote some file', target: 'summary:5' },
  ]) reduce(view, { type: 'tool.complete', minionId: 'a', data: event });
  assert.deepEqual(view.members.a?.touchedFiles, []);
});

test('session evidence, per-member state and mailbox reports retain distinct owners', () => {
  const view = initialView();
  view.sessionTouchedFiles = ['unassigned', 'dir/shared'];
  hydrateFromState(view, { minions: [{ id: 'one' }], touchedByMinion: { one: ['dir/shared'] } });
  reduce(view, { type: 'mailbox.send', minionId: 'two', data: { from: 'two', to: 'user', touchedFiles: ['dir/shared', 'dir/shared'] } });
  const files = getTouchedFileOwners(view);
  assert.equal(files.size, 2);
  assert.deepEqual(files.get('dir/shared'), ['one', 'two']);
  assert.deepEqual(files.get('unassigned'), []);
  assert.deepEqual(view.members.one?.touchedFiles, ['dir/shared']);
});
