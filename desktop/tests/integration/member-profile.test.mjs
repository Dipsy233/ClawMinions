import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_MAX_RUN_EVENTS } from '../../bridge/files/event-reader.mjs';
import { slimStateForUi } from '../../bridge/lan/lan-projector.mjs';
import { createBridgeRpcHandler } from '../../bridge/rpc/rpc-handlers.mjs';
import { createWorkspaceHost, sessionKeyFor, workspaceKeyFor } from '../../bridge/workspaces/workspace-host.mjs';

test('member lookup routes same-id workspaces, recovers spawn outside replay window and blocks LAN', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-member-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const a = join(dir, 'A');
  const b = join(dir, 'B');
  const runId = 'common';
  const minionId = 'worker';
  const original = '指令'.repeat(320) + '\n结尾';
  const spawn = data => JSON.stringify({ type: 'minion.spawn', minionId, data });
  const aDir = join(a, '.clawminions', 'runs', runId);
  const bDir = join(b, '.claw', 'runs', runId);
  await mkdir(aDir, { recursive: true });
  await mkdir(bDir, { recursive: true });
  await writeFile(join(aDir, 'events.jsonl'), [
    'malformed',
    spawn({ instructionsPreview: original.slice(0, 500), initialInstructions: original }),
    JSON.stringify({ type: 'minion.configure', minionId, data: { instructions: 'later' } }),
    '{"type":"minion.sleep"}\n'.repeat(DEFAULT_MAX_RUN_EVENTS),
  ].join('\n'));
  await writeFile(join(bDir, 'events.jsonl'), spawn({ instructionsPreview: 'B preview' }));
  await writeFile(join(bDir, 'state.json'), JSON.stringify({ runId, minions: [
    { id: 'legacy', instructions: 'latest', history: ['private'] },
    { id: minionId, instructions: 'B changed' },
  ] }));

  const { bridge } = createWorkspaceHost({ workspace: a });
  bridge.registerWorkspaces([a, b]);
  let response;
  const rpc = createBridgeRpcHandler({ bridge, getLan: () => undefined, emitFrame: frame => { response = frame; } });
  const msg = { method: 'getMemberProfile', params: { minionId, runId, sessionKey: sessionKeyFor(a, runId) } };
  await rpc(msg);
  assert.deepEqual(response.result, { minionId, source: 'original', initialInstructions: original });
  await assert.rejects(() => rpc(msg, true), { status: 403 });
  const workspaceKey = workspaceKeyFor(b);
  await rpc({ ...msg, params: { ...msg.params, workspaceKey } });
  assert.equal(response.code, 'INVALID_SESSION');
  const lookup = async (id, rid = runId) => {
    await rpc({ ...msg, params: { minionId: id, runId: rid, workspaceKey } });
    return response;
  };
  assert.deepEqual((await lookup(minionId)).result, { minionId, source: 'preview', initialInstructions: 'B preview' });
  assert.deepEqual((await lookup('legacy')).result, { minionId: 'legacy', source: 'current', initialInstructions: 'latest' });
  assert.deepEqual((await lookup('missing')).result, { minionId: 'missing', source: 'unavailable' });
  assert.equal((await lookup(minionId, 'unregistered/path')).ok, false);
});

test('desktop state projection strips nested history while preserving assignment and capability metadata', () => {
  const member = { id: 'w', instructions: 'current', capabilities: [{ name: 'read' }] };
  const state = { minions: [{ ...member, history: ['private'], systemPrompt: 'private' }], historyByMinion: { w: ['private'] } };
  assert.deepEqual(slimStateForUi(state), { minions: [member], historyCounts: { w: 1 } });
  assert.deepEqual(state.minions[0].history, ['private']);
});
