import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLanServer } from '../../bridge/lan/index.mjs';
import { ArtifactRegistry, createLanProjector } from '../../bridge/lan/lan-projector.mjs';
import { createLanRpcDispatcher } from '../../bridge/lan/lan-rpc.mjs';
import { createBridgeRpcHandler } from '../../bridge/rpc/rpc-handlers.mjs';
import { createWorkspaceHost } from '../../bridge/workspaces/workspace-host.mjs';

const runId = 'run-same';
const sha256 = 'a'.repeat(64);
const attachment = {
  kind: 'staged', id: `${sha256}.txt`, uri: `attachment://${sha256}.txt`, sha256,
  mime: 'text/plain', name: '计划.md', caption: '昨日版本', bytes: 113,
};

async function fixture(t, events, folder = '.clawminions') {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-history-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const runDir = join(workspace, folder, 'runs', runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\r\n') + '\r\n{');
  const { bridge } = createWorkspaceHost({ workspace });
  const [{ workspaceKey }] = bridge.registerWorkspaces([workspace]).workspaces;
  const sessionKey = bridge.sessionKeyFor(workspaceKey, runId);
  const target = { runId, workspaceKey, sessionKey };
  let frame;
  const handleRpc = createBridgeRpcHandler({ bridge, getLan: () => ({}), emitFrame: f => { frame = f; } });
  const desktop = async params => {
    await handleRpc({ id: 'test', method: 'getRunHistory', params: { ...target, ...params } });
    return frame;
  };
  return { bridge, workspace, runDir, target, desktop };
}

test('cold snapshot and earlier chat pages share one durable cursor even without on-disk seq', async t => {
  const rows = [
    { type: 'runtime.start', data: { goal: '开头' } },
    { type: 'model.delta', ephemeral: true, seq: 911 },
    { type: 'tool.complete' },
    { type: 'mailbox.send', minionId: 'a', data: { from: 'a', to: 'b', content: '请查看', attachments: [attachment] } },
    { type: 'runtime.start', data: { continuedFromPhase: 'completed', goal: '开头' } },
    { type: 'user.question', seq: 12, data: { question: '什么？' } },
    { type: 'user.resume', seq: 7, data: { answer: '好的' } },
    { type: 'mailbox.send', data: { from: 'system', content: 'hidden' } },
    { type: 'user.notify', data: { message: '通知' } },
    { type: 'user.message', runId: 'unrelated', data: { content: 'wrong run' } },
    { type: 'user.message', data: { content: '结束' } },
    ...Array(25_000).fill({ type: 'model.start' }),
  ];
  const { bridge, target, desktop } = await fixture(t, rows);
  const snapshot = await bridge.getRunSnapshotForTarget(target);
  assert.equal(snapshot.events.length, 25_000);
  assert.equal(snapshot.events[0].seq, 18);
  assert.equal(snapshot.lastSeq, 25_017);
  const first = (await desktop({ beforeSeq: snapshot.events[0].seq, limit: 3 })).result;
  assert.deepEqual(first.events.map(event => event.seq), [13, 15, 17]);
  assert.ok(first.hasMore);
  const second = (await desktop({ beforeSeq: first.events[0].seq, limit: 3 })).result;
  assert.deepEqual(second.events.map(event => event.seq), [1, 3, 12]);
  assert.deepEqual(second.events[1], { ...rows[3], runId, seq: 3 });
  assert.equal(second.hasMore, false);
  assert.deepEqual((await desktop({ beforeSeq: 1 })).result, { ...target, events: [], hasMore: false });
  assert.equal(bridge.getEntryByKey(target.workspaceKey).worker, null);
});

test('legacy ledgers paginate with bounded defaults and reject invalid or redirected targets', async t => {
  const { desktop, runDir } = await fixture(t, Array(555).fill({ type: 'user.notify' }), '.claw');
  const page = (await desktop({ beforeSeq: 556 })).result;
  assert.equal(page.events.length, 200);
  assert.equal(page.events[0].seq, 356);
  const max = (await desktop({ beforeSeq: 556, limit: 5000 })).result;
  assert.equal(max.events.length, 500);
  assert.equal(max.events.at(-1).seq, 555);
  assert.equal(max.hasMore, true);
  for (const params of [{}, { beforeSeq: 1.5 }, { beforeSeq: '5' }, { beforeSeq: 9, limit: 0 }]) {
    assert.equal((await desktop(params)).status, 400);
  }
  assert.equal((await desktop({ runId: 'missing', sessionKey: undefined, beforeSeq: 56 })).status, 404);
  await symlink(runDir, join(runDir, '..', 'link'), 'junction');
  assert.equal((await desktop({ runId: 'link', sessionKey: undefined, beforeSeq: 56 })).status, 404);
});

test('paired LAN history projects only scoped chat, redacts credentials and authorizes visible attachments', async t => {
  const secret = 'key-from-the-other-workspace';
  const { bridge, target } = await fixture(t, [
    { type: 'runtime.start', data: { goal: 'first' } },
    { type: 'mailbox.send', minionId: 'member', data: {
      from: 'member', to: 'user', messageId: 'm3', content: `Answer ${secret}`, private: 'hidden',
      attachments: [{ uri: 'data:invalid' }, { ...attachment, caption: `${attachment.caption} ${secret}` }],
    } },
  ]);
  const activeKey = 'ws_1111111111111111';
  bridge.getEntryByKey(target.workspaceKey).worker = { ready: { models: { apiKey: secret } } };
  const adapter = { workspaceKey: activeKey, models: {}, resolveEntry: bridge.resolveEntry };
  const artifacts = new ArtifactRegistry();
  const projector = createLanProjector({ bridge: adapter, artifacts, claw: {}, getSessionId: () => runId });
  assert.equal(projector.safeEvent({ type: 'runtime.start', data: { continuedFromPhase: 'completed' } }).data.continuedFromPhase, 'completed');
  const lan = createLanServer({
    getSnapshot: () => [], getSessionId: () => 'another-active-session',
    dispatch: createLanRpcDispatcher({ bridge: adapter, artifacts, projector }),
  });
  const status = await lan.start({ host: '127.0.0.1' });
  t.after(() => lan.stop());
  let id = 0;
  const post = (path, body, token) => fetch(`http://127.0.0.1:${status.port}/v1/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const { token } = await (await post('pair', { code: lan.status().pairing.code, clientName: 'phone' })).json();
  const rpc = params => post('rpc', { id: String(++id), method: 'getRunHistory', params: { beforeSeq: 3, ...params } }, token);
  assert.equal((await rpc({})).status, 400);
  assert.equal((await rpc({ ...target, workspace: 'arbitrary' })).status, 400);
  assert.equal((await rpc({ ...target, runId: 'other' })).status, 400);
  assert.equal((await rpc({ workspaceKey: activeKey, runId })).status, 404);
  const check = key => artifacts.attachments.assertAllowed(key, attachment.uri, sha256);
  assert.throws(() => check(target.workspaceKey), { status: 404 });
  const res = await rpc({ ...target, limit: 1 });
  assert.equal(res.status, 200);
  const { result } = await res.json();
  assert.deepEqual(result, { ...target, hasMore: true, events: [{ type: 'mailbox.send', minionId: 'member', runId, seq: 2, data: {
    from: 'member', to: 'user', messageId: 'm3', content: 'Answer [redacted]',
    attachments: [{ ...attachment, caption: `${attachment.caption} [redacted]` }],
  } }] });
  check(target.workspaceKey);
  assert.throws(() => check(activeKey), { status: 404 });
  artifacts.removeRun(target.sessionKey);
  assert.throws(() => check(target.workspaceKey), { status: 404 });
});
