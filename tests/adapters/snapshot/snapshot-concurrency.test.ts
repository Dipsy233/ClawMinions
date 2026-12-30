import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createSnapshotAdapter } from '../../../src/adapters/snapshot/index.js';

async function workspace(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'claw-snapshots-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'workspace');
  const alias = join(dir, 'alias');
  await mkdir(root);
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(join(root, 'shared.txt'), 'original');
  return { root, alias, storage: join(root, '.clawminions', 'snapshots') };
}

test('concurrent snapshot captures share one workspace queue but retain per-adapter options', async t => {
  const { root, alias, storage } = await workspace(t);
  await writeFile(join(root, 'extra.txt'), 'included by the second adapter');
  const first = createSnapshotAdapter(root, 'git-shadow', { maxSnapshots: 1, exclude: ['extra.txt'] });
  const second = createSnapshotAdapter(alias, 'git-shadow', { maxSnapshots: 0 });

  const [a, b] = await Promise.all([first.capture(), second.capture()]);
  assert.deepEqual((await readdir(storage)).sort(), [a, b].sort());
  assert.equal(await first.diff(a), 'No workspace changes.');
  assert.equal(await second.diff(a), 'A extra.txt\n');
  assert.equal(await second.diff(b), 'No workspace changes.');
  const c = await first.capture();
  assert.deepEqual(await readdir(storage), [c]);
});

test('a failed snapshot operation does not block a queued restore, diff and pruning capture across aliases', async t => {
  const { root, alias, storage } = await workspace(t);
  const first = createSnapshotAdapter(alias, 'git-shadow');
  const second = createSnapshotAdapter(root, 'git-shadow', { maxSnapshots: 1 });
  const id = await first.capture();
  await writeFile(join(root, 'shared.txt'), 'modified');

  const [, , diff, latest] = await Promise.all([
    assert.rejects(second.restore('invalid'), /Invalid snapshot ID/),
    first.restore(id),
    second.diff(id),
    second.capture(),
  ]);
  assert.equal(diff, 'No workspace changes.');
  assert.equal(await readFile(join(root, 'shared.txt'), 'utf8'), 'original');
  assert.deepEqual(await readdir(storage), [latest]);
  assert.equal(await first.diff(latest), 'No workspace changes.');
});
