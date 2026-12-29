import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { listRecentRuns } from '../../src/index.ts';
import { createWorkspaceHost } from './workspace-host.mjs';
import { createBridgeRpcHandler } from './rpc-handlers.mjs';

test('desktop history expands warm and cold projects independently without changing the recent-runs feed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-history-'));
  const active = join(root, 'active');
  const cold = join(root, 'cold');
  const env = process.env;
  process.env = { ...env, USERPROFILE: root, HOME: root, CLAWMINIONS_DIR: join(root, 'global'), NODE_OPTIONS: `--import=${import.meta.resolve('tsx')}` };
  const host = createWorkspaceHost({ workspace: active, cliEntry: resolve('src/index.ts'), claw: { listRecentRuns } });
  t.after(async () => {
    process.env = env;
    await host.stop();
    await rm(root, { recursive: true, force: true });
  });
  for (const workspace of [active, cold]) {
    for (let day = 1; day <= 15; day++) {
      const runId = `run-${day}`;
      const dir = join(workspace, '.clawminions', 'runs', runId);
      const updatedAt = new Date(Date.UTC(2026, 0, day)).toISOString();
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'meta.json'), JSON.stringify({ runId, updatedAt, status: 'completed' }));
    }
  }
  await host.start();
  const history = async limits => {
    let reply;
    const handle = createBridgeRpcHandler({
      bridge: host.bridge, getLan: () => null, refreshLanRecentRuns: async () => {},
      emitFrame: frame => { reply = frame; },
    });
    await handle({ id: 1, method: 'listWorkspacesRuns', params: { workspaces: [active, `${cold}/`], limits } });
    assert.ok(reply.ok, reply.error);
    return reply.result;
  };
  const sizes = groups => groups.map(group => [group.runs.length, group.hasMore]);
  assert.deepEqual(sizes(await history()), [[12, true], [12, true]]);
  assert.deepEqual(sizes(await history({ [active]: 14 })), [[14, true], [12, true]]);
  const expanded = await history({ [active]: 15, [`${cold}/`]: 20 });
  assert.deepEqual(sizes(expanded), [[15, false], [15, false]]);
  for (const { runs, workspaceKey } of expanded) {
    assert.equal(runs[0].runId, 'run-15');
    assert.equal(runs.at(-1).sessionKey, `${workspaceKey}__run-1`);
  }
  assert.equal(host.bridge.getEntryByKey(expanded[1].workspaceKey).worker, null);
  assert.equal((await host.bridge.listAllRecentRuns()).runs.length, 24);
});
