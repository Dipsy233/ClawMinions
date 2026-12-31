import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listRecentRuns, rebuildRunsIndex } from '../../src/runs/index.js';
import { workspaceRunsDir, workspaceRunsIndexFile } from '../../src/workspace/index.js';

test('run index reconciliation and rebuild sort across batches and fall back to metadata mtime', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-index-scan-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  async function add(runId: string, updatedAt: string) {
    const dir = join(workspaceRunsDir(workspace), runId);
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'meta.json');
    await writeFile(file, JSON.stringify({ runId, updatedAt }));
    return file;
  }

  const file = await add('initial', 'invalid');
  const mtime = (await stat(file)).mtime.toISOString();
  assert.equal((await rebuildRunsIndex(workspace))[0]?.updatedAt, mtime);

  const ids = Array.from({ length: 19 }, (_, i) => `run-${i}`);
  for (const [i, id] of ids.entries()) await add(id, new Date(i * 1000).toISOString());
  const expected = ['initial', ...ids.reverse()];
  const reconciled = await listRecentRuns(workspace, expected.length);
  assert.deepEqual(reconciled.map(run => run.runId), expected);
  const saved = JSON.parse(await readFile(workspaceRunsIndexFile(workspace), 'utf8'));
  assert.deepEqual(saved.runs, reconciled);
  assert.deepEqual(await rebuildRunsIndex(workspace), reconciled);
});
