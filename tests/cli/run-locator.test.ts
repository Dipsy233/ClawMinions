import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveRunDirectory } from '../../src/shared/run-locator.js';
import { loadHydratedState } from '../../src/backend/resume.js';

test('resolveRunDirectory and loadHydratedState resolve bare runId under workspace regardless of process cwd', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-run-locator-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const workspace = join(root, 'my-workspace');
  const otherCwd = join(root, 'packaged-app-dir');
  const runId = '2026-12-17T10-35-02-795Z-c808d8';
  const runDir = join(workspace, '.clawminions', 'runs', runId);
  await mkdir(runDir, { recursive: true });
  await mkdir(otherCwd, { recursive: true });
  await writeFile(
    join(runDir, 'state.json'),
    JSON.stringify({ runId, goal: 'cross-cwd resume', status: 'stopped', minions: [] }),
    'utf8',
  );

  const prevCwd = process.cwd();
  process.chdir(otherCwd);
  try {
    const resolved = await resolveRunDirectory(runId, workspace);
    assert.equal(resolved, runDir);

    const hydrated = await loadHydratedState(runId, workspace);
    assert.equal(hydrated.directory, runDir);
    assert.equal(hydrated.fromRunId, runId);
    assert.equal(hydrated.state.goal, 'cross-cwd resume');
  } finally {
    process.chdir(prevCwd);
  }
});
