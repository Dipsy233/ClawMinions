import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createOrgCapabilities } from '../../../src/capabilities/org/index.js';
import { WorkspaceTracker } from '../../../src/capabilities/workspace/index.js';
import type { RuntimePort } from '../../../src/core/types/index.js';

async function fixture(t: TestContext) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'claw-restore-')));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const tracker = new WorkspaceTracker();
  const effects: string[] = [];
  const writablePaths: string[] = [];
  const protectedPaths: string[] = [];
  const restore = createOrgCapabilities({
    capture: async () => 's', diff: async () => '',
    restore: async () => { effects.push('restore'); },
  }, { tracker }).find(c => c.name === 'restore')!;
  const runtime = {
    get: (id: string) => ({ id, parentId: 'actor', writablePaths: id === 'actor' ? writablePaths : [] }),
    getGate: () => ({ protectedPaths }),
    resetHistory: () => { effects.push('reset'); },
  } as unknown as RuntimePort;
  const call = (args = {}) => restore.execute({ snapshotId: 's', lesson: 'retry', targetId: 'worker', ...args }, {
    minionId: 'actor', workspace, signal: new AbortController().signal, emit: () => {}, runtime,
  });
  return { call, workspace, tracker, writablePaths, protectedPaths, effects };
}

test('restore preflights full, explicit and target paths using caller scope and gate before any side effects', async t => {
  const { call, tracker, writablePaths, protectedPaths, effects } = await fixture(t);
  writablePaths.push('src/**');
  tracker.hydrateTouched({ worker: ['outside'] });
  await assert.rejects(call(), /writablePaths/);
  await assert.rejects(call({ paths: ['src/file', 'outside'] }), /writablePaths/);
  await assert.rejects(call({ scope: 'target' }), /writablePaths/);
  writablePaths.length = 0;
  protectedPaths.push('outside');
  await assert.rejects(call(), /protectedPaths/);
  await assert.rejects(call({ paths: ['outside'] }), /protectedPaths/);
  await assert.rejects(call({ scope: 'target' }), /protectedPaths/);
  assert.deepEqual(effects, []);
  await call({ paths: ['src/file'] });
  assert.deepEqual(effects, ['restore', 'reset']);
});

test('restore checks the link destination and invalidates its real CAS identity, retaining stale peer reads', async t => {
  const { call, workspace, tracker, protectedPaths, effects } = await fixture(t);
  const file = join(workspace, 'file');
  await writeFile(file, 'old');
  try { await symlink(file, join(workspace, 'link')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('symlink unavailable'); throw error; }
  protectedPaths.push('file');
  await assert.rejects(call({ paths: ['link'] }), /protectedPaths/);
  assert.deepEqual(effects, []);
  protectedPaths.length = 0;
  tracker.recordWrite(file, 'file', 'writer', 'old');
  tracker.recordRead(file, 'peer', 'old');
  tracker.recordRead(file, 'worker', 'old');
  await call({ paths: ['link'] });
  assert.equal(tracker.getDiskDigest(file), undefined);
  tracker.assertFreshForWrite(file, 'file', 'worker', undefined, 'new');
  assert.throws(() => tracker.assertFreshForWrite(file, 'file', 'peer', undefined, 'new'), /Conflict/);
  tracker.recordRead(file, 'peer', 'new');
  tracker.assertFreshForWrite(file, 'file', 'peer', undefined, 'new');
});
