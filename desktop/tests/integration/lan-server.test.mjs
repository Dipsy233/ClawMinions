import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLanServer, validateArtifactPath } from '../../bridge/lan/index.mjs';

async function fixture(t, options = {}) {
  let runId = 'run-a', calls = 0;
  const frames = [{ type: 'ready', payload: { projectName: 'test', models: [{ apiKey: 'private' }], limits: { maxTokens: 50000, warnTokens: 40000 }, recentRuns: [{ runId: 'run-a', goal: 'History item', status: 'completed', updatedAt: '2026-01-01T00:00:00Z', totalTokens: 1234, minions: 2 }] } }, { type: 'state', state: { runId, apiKey: 'private' } }];
  const lan = createLanServer({ getSnapshot: () => frames, getSessionId: () => runId, dispatch: async (method, params) => { calls++; if (method === 'switchSessionToRun') runId = params.runIdOrDir; if (method === 'listRecentRuns') return [{ runId: 'run-a', goal: 'History item', status: 'completed', updatedAt: '2026-01-01T00:00:00Z', totalTokens: 1234, authToken: 'secret-token', token: 'raw-token' }]; return { ok: true, runId }; }, ...options });
  assert.equal(lan.status().enabled, false);
  const status = await lan.start({ host: '127.0.0.1' });
  t.after(() => lan.stop());
  const base = `http://127.0.0.1:${status.port}`;
  const request = async (path, { token, data, ...init } = {}) => {
    const response = await fetch(base + path, { ...init, method: data === undefined ? 'GET' : 'POST', headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { 'Content-Type': 'application/json' } : {}), ...init.headers }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { status: response.status, body: await response.json() };
  };
  const pair = () => request('/v1/pair', { data: { code: lan.status().pairing.code, clientName: 'phone' } });
  return { lan, request, pair, base, frames, calls: () => calls };
}
async function stream(base, token, cursor) {
  const abort = new AbortController();
  const response = await fetch(base + '/v1/events', { headers: { Authorization: `Bearer ${token}`, ...(cursor === undefined ? {} : { 'Last-Event-ID': String(cursor) }) }, signal: abort.signal });
  const reader = response.body.getReader();
  let text = '';
  return { abort, reader, async next() {
    for (;;) {
      const index = text.indexOf('\n\n');
      if (index >= 0) { const chunk = text.slice(0, index); text = text.slice(index + 2); const data = chunk.split('\n').find(l => l.startsWith('data: ')); if (data) return { event: chunk.match(/event: (\w+)/)?.[1], data: JSON.parse(data.slice(6)) }; continue; }
      const result = await reader.read(); if (result.done) return null; text += new TextDecoder().decode(result.value);
    }
  } };
}
test('occupied configured LAN port falls back to an ephemeral port', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-lan-port-'));
  const blocker = createServer();
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  const occupiedPort = blocker.address().port;
  const lan = createLanServer({
    getSnapshot: () => [],
    getSessionId: () => 'run-a',
    dispatch: async () => ({}),
    configPath: join(dir, 'lan.json'),
  });
  t.after(async () => {
    await lan.stop();
    await new Promise(resolve => blocker.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const status = await lan.start({ host: '127.0.0.1', port: occupiedPort });
  assert.equal(status.enabled, true);
  assert.ok(status.port > 0);
  assert.notEqual(status.port, occupiedPort);
  assert.equal(status.endpoints[0].preferredPort, occupiedPort);
  assert.equal(status.host, '127.0.0.1');
  await lan.shutdown();
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'lan.json'), 'utf8')).endpoints, [{ host: '127.0.0.1', port: occupiedPort }]);
});

test('LAN restores only explicit IPv4 listeners and does not widen a failed multi-bind', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-lan-restore-'));
  const configPath = join(dir, 'lan.json');
  const create = () => createLanServer({ getSnapshot: () => [], getSessionId: () => '', dispatch: async () => ({}), configPath });
  const cleanup = [];
  t.after(async () => {
    await Promise.all(cleanup.map(server => server.shutdown()));
    await rm(dir, { recursive: true, force: true });
  });
  for (const data of ['{', JSON.stringify({ enabled: true, endpoints: [{ host: '0.0.0.0', port: 43125 }] })]) {
    await writeFile(configPath, data);
    const lan = create();
    cleanup.push(lan);
    const status = await lan.restore();
    assert.equal(status.enabled, false);
    assert.ok(status.restoreError);
    await assert.rejects(lan.start({ host: '0.0.0.0' }), { code: 'INVALID_HOST' });
  }
  const lan = create();
  cleanup.push(lan);
  const { endpoints } = await lan.start({ endpoints: [{ host: '127.0.0.1', port: 0 }, { host: '127.0.0.1', port: 0 }] });
  await lan.shutdown();
  const next = create();
  cleanup.push(next);
  const restored = await next.restore();
  assert.deepEqual(restored.addresses, endpoints.flatMap(endpoint => endpoint.addresses));
  await next.shutdown();
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.endpoints[1].host = '192.0.2.1'; // TEST-NET-1, not a local interface
  await writeFile(configPath, JSON.stringify(config));
  const failed = create();
  cleanup.push(failed);
  await assert.rejects(failed.restore());
  assert.equal(failed.status().enabled, false);
  assert.equal(failed.status().autoStart, true);
  assert.ok(failed.status().restoreError);
  await assert.rejects(fetch(restored.addresses[0] + '/v1/snapshot'));
  await failed.stop({ revokeClients: false });
  assert.equal(create().status().autoStart, false);
});

test('real HTTP authentication, CORS, pair limits, redaction and narrow RPC', async t => {
  const f = await fixture(t);
  assert.match(f.lan.status().pairing.code, /^\d{4}$/, 'pairing code must be 4 digits');
  assert.equal((await f.request('/v1/snapshot')).status, 401);
  assert.equal((await f.request('/v1/pair', { data: { code: 'bad' } })).status, 401);
  const { body: paired } = await f.pair();
  assert.equal(paired.token.length, 43);
  assert.equal((await f.request('/v1/snapshot', { token: paired.token, headers: { Origin: 'https://evil.example' } })).status, 403);
  const snapshot = await f.request('/v1/snapshot', { token: paired.token, headers: { Origin: 'http://localhost' } });
  assert.equal(snapshot.status, 200); assert.equal(snapshot.body.sequence, 0);
  assert.doesNotMatch(JSON.stringify(snapshot.body), /private|apiKey/);
  assert.equal(snapshot.body.frames.some(frame => frame.type === 'state'), false);
  const readyFrame = snapshot.body.frames.find(frame => frame.type === 'ready');
  assert.equal(readyFrame.payload.limits.maxTokens, 50000);
  assert.equal(readyFrame.payload.limits.warnTokens, 40000);
  assert.equal(readyFrame.payload.recentRuns[0].totalTokens, 1234);
  const recentResp = await f.request('/v1/rpc', { token: paired.token, data: { id: 'runs-1', method: 'listRecentRuns' } });
  assert.equal(recentResp.status, 200);
  assert.equal(recentResp.body.result[0].totalTokens, 1234);
  assert.equal(recentResp.body.result[0].authToken, undefined);
  assert.equal(recentResp.body.result[0].token, undefined);
  assert.doesNotMatch(JSON.stringify(recentResp.body), /secret-token|raw-token/);
  const rawSession = { type: 'session_snapshot', runId: 'run-a', status: 'running', goal: 'private prompt', output: 'secret output', members: [{ id: 'root', name: 'Root', status: 'waiting', apiKey: 'hidden' }, { id: '../unsafe', name: 'bad', status: 'running' }] };
  f.frames.push(rawSession); f.lan.publish(rawSession);
  const stateSnapshot = await f.request('/v1/snapshot', { token: paired.token });
  const projectedState = stateSnapshot.body.frames.find(frame => frame.type === 'session_snapshot');
  assert.deepEqual(projectedState, { type: 'session_snapshot', runId: 'run-a', status: 'running', members: [{ id: 'root', name: 'Root', status: 'waiting' }] });
  f.lan.publish({ type: 'event', event: { type: 'message', data: { content: 'visible', modelApiKey: 'hidden-a', authToken: 'hidden-b', token: 'hidden-t', accessToken: 'hidden-at', privateKey: 'hidden-c', credentialRef: 'hidden-d', totalTokens: 4321, inputTokens: 3000, outputTokens: 1321, cachedInputTokens: 500, maxTokens: 80000, warnTokens: 60000, nested: { projectModelsDir: '/private/models', text: 'safe' } } } });
  const live = await stream(f.base, paired.token, 0);
  const projectedLive = await live.next();
  assert.equal(projectedLive.data.frame.type, 'session_snapshot');
  assert.doesNotMatch(JSON.stringify(projectedLive), /private prompt|secret output|hidden|unsafe/);
  const safeFrame = await live.next();
  assert.equal(safeFrame.event, 'frame');
  assert.match(JSON.stringify(safeFrame), /visible|safe/);
  assert.equal(safeFrame.data.frame.event.data.totalTokens, 4321);
  assert.equal(safeFrame.data.frame.event.data.inputTokens, 3000);
  assert.equal(safeFrame.data.frame.event.data.outputTokens, 1321);
  assert.equal(safeFrame.data.frame.event.data.cachedInputTokens, 500);
  assert.equal(safeFrame.data.frame.event.data.maxTokens, 80000);
  assert.equal(safeFrame.data.frame.event.data.warnTokens, 60000);
  assert.doesNotMatch(JSON.stringify(safeFrame), /hidden-[a-dt]|hidden-at|projectModelsDir/);
  live.abort.abort();
  for (const method of ['shutdown', 'readFile', 'runPluginCommand', 'exportTraceReport']) {
    assert.equal((await f.request('/v1/rpc', { token: paired.token, data: { id: method, method } })).status, 403);
  }
  assert.equal(f.calls(), 1);
  for (const method of ['listModelProfiles', 'getModelProfileRaw', 'getLimitsConfig', 'getCompactConfig', 'getResourceStatus', 'updateLimitsConfig']) {
    const response = await f.request('/v1/rpc', { token: paired.token, data: { id: `settings-${method}`, method, params: {} } });
    assert.equal(response.status, 200, `${method} should be allowed for mobile settings sync without expectedRunId`);
  }
  for (const method of ['startGoal', 'startNewSession']) {
    const response = await f.request('/v1/rpc', { token: paired.token, data: { id: `allowed-${method}`, method, params: method === 'startGoal' ? { goal: 'phone task' } : {}, expectedRunId: 'run-a' } });
    assert.equal(response.status, 200, `${method} is an allowed mobile RPC`);
  }
  assert.equal(f.calls(), 9);
  for (let i = 0; i < 8; i++) await f.request('/v1/pair', { data: { code: 'bad' } });
  assert.equal((await f.request('/v1/pair', { data: { code: 'bad' } })).status, 429);
});

test('request IDs deduplicate concurrent commands and reject stale shared sessions', async t => {
  const f = await fixture(t);
  const a = (await f.pair()).body, b = (await f.pair()).body;
  const command = { id: 'send-1', method: 'sendFromUser', params: { content: 'hello' }, expectedRunId: 'run-a' };
  const responses = await Promise.all([1, 2].map(() => f.request('/v1/rpc', { token: a.token, data: command })));
  assert.deepEqual(responses[0], responses[1]); assert.equal(f.calls(), 1);
  assert.equal((await f.request('/v1/rpc', { token: a.token, data: { ...command, params: { content: 'changed' } } })).status, 409);
  assert.equal((await f.request('/v1/rpc', { token: a.token, data: { id: 'switch', method: 'switchSessionToRun', params: { runIdOrDir: 'run-b' }, expectedRunId: 'run-a' } })).status, 200);
  const stale = await f.request('/v1/rpc', { token: b.token, data: { ...command, id: 'stale' } });
  assert.equal(stale.status, 409); assert.equal(stale.body.error.code, 'SESSION_CHANGED'); assert.equal(f.calls(), 2);
  assert.equal((await f.request('/v1/rpc', { token: a.token, data: { id: 'outside', method: 'switchSessionToRun', params: { runIdOrDir: '../elsewhere' }, expectedRunId: 'run-b' } })).status, 400);
});

test('SSE snapshots, ordered replay, cursor expiry, revoke, stop and restart invalidate tokens', async t => {
  const f = await fixture(t, { replayLimit: 2 });
  const paired = (await f.pair()).body;
  const first = await stream(f.base, paired.token);
  assert.equal((await first.next()).event, 'snapshot');
  assert.deepEqual(await first.next(), { event: 'synced', data: { sequence: 0 } });
  f.lan.publish({ type: 'event', event: { type: 'message', content: 'one' } });
  assert.equal((await first.next()).data.sequence, 1);
  first.abort.abort();
  f.lan.publish({ type: 'event', event: { type: 'message', content: 'two' } });
  f.lan.publish({ type: 'event', event: { type: 'message', content: 'three' } });
  const replay = await stream(f.base, paired.token, 1);
  assert.equal((await replay.next()).data.sequence, 2); assert.equal((await replay.next()).data.sequence, 3); assert.deepEqual(await replay.next(), { event: 'synced', data: { sequence: 3 } }); replay.abort.abort();
  const expired = await stream(f.base, paired.token, 0);
  const reset = await expired.next(); assert.equal(reset.event, 'snapshot'); assert.equal(reset.data.sequence, 3);
  assert.equal((await expired.next()).event, 'synced');
  f.lan.revoke(paired.clientId); assert.equal(await expired.next(), null);
  assert.equal((await f.request('/v1/snapshot', { token: paired.token })).status, 401);
  const second = (await f.pair()).body;
  await f.lan.stop(); assert.equal(f.lan.status().enabled, false); assert.equal(f.lan.status().pairing, undefined);
  const fresh = await f.lan.start({ host: '127.0.0.1' });
  const response = await fetch(`http://127.0.0.1:${fresh.port}/v1/snapshot`, { headers: { Authorization: `Bearer ${second.token}` } });
  assert.equal(response.status, 401);
});

test('production events_batch survives HTTP snapshot and live SSE without credential fields', async t => {
  const f = await fixture(t);
  const batch = { type: 'events_batch', replay: true, events: [{ type: 'message', runId: 'run-a', data: { content: 'restored chat', apiKey: 'private' } }] };
  f.frames.push(batch);
  const paired = (await f.pair()).body;
  const snapshot = (await f.request('/v1/snapshot', { token: paired.token })).body;
  assert.equal(snapshot.frames.at(-1).type, 'events_batch');
  assert.equal(snapshot.frames.at(-1).events[0].data.content, 'restored chat');
  assert.doesNotMatch(JSON.stringify(snapshot), /private|apiKey/);
  const live = await stream(f.base, paired.token, snapshot.sequence);
  assert.equal((await live.next()).event, 'synced');
  f.lan.publish(batch);
  const message = await live.next();
  assert.equal(message.data.frame.type, 'events_batch');
  assert.equal(message.data.frame.events[0].data.content, 'restored chat');
  assert.doesNotMatch(JSON.stringify(message), /private|apiKey/);
  live.abort.abort();
});

test('expired pairing/token, invalid JSON and request size are rejected', async t => {
  const f = await fixture(t, { pairingTtlMs: -1 });
  assert.equal((await f.pair()).status, 401);
  const g = await fixture(t, { tokenTtlMs: -1 });
  const paired = (await g.pair()).body;
  assert.equal((await g.request('/v1/snapshot', { token: paired.token })).status, 401);
  const h = await fixture(t); const valid = (await h.pair()).body;
  assert.equal((await h.request('/v1/rpc', { token: valid.token, data: null })).status, 400);
  assert.equal((await h.request('/v1/rpc', { token: valid.token, data: { id: 'big', method: 'sendFromUser', params: { content: 'x'.repeat(70000) } } })).status, 413);
});

test('artifact boundary blocks hidden/private/traversal/oversized and symlink escapes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-lan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'workspace'); await mkdir(root);
  await writeFile(join(root, 'report.md'), '# report'); await writeFile(join(dir, 'outside.txt'), 'private');
  await writeFile(join(root, 'vite.config.ts'), 'export default {}');
  await writeFile(join(root, 'view-model.ts'), 'export type View = {}');
  await writeFile(join(root, 'big.txt'), 'x'.repeat(1024 * 1024 + 1));
  assert.equal(await validateArtifactPath(root, 'report.md'), 'report.md');
  assert.equal(await validateArtifactPath(root, 'vite.config.ts'), 'vite.config.ts');
  assert.equal(await validateArtifactPath(root, 'view-model.ts'), 'view-model.ts');
  for (const path of ['../outside.txt', '.env', '.env.local', '.git/config', 'models/key.json', 'credentials.json', 'private.key', 'C:\\Windows\\win.ini', 'big.txt']) await assert.rejects(validateArtifactPath(root, path));
  try { await symlink(join(dir, 'outside.txt'), join(root, 'linked.txt')); await assert.rejects(validateArtifactPath(root, 'linked.txt')); } catch (err) { if (err.code !== 'EPERM') throw err; }
});

test('LAN per-run stream isolates run-scoped bridge_error and broadcasts run_deleted', async t => {
  const f = await fixture(t);
  const paired = (await f.pair()).body;
  const openStream = async (runId) => {
    const abort = new AbortController();
    const res = await fetch(`${f.base}/v1/stream?runId=${encodeURIComponent(runId)}&after=0`, {
      headers: { Authorization: `Bearer ${paired.token}` },
      signal: abort.signal,
    });
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
    return {
      abort,
      async next() {
        while (true) {
          while (!buf.includes('\n\n')) {
            const { done, value } = await reader.read();
            if (done) return null;
            buf += dec.decode(value, { stream: true });
          }
          const raw = buf.slice(0, buf.indexOf('\n\n'));
          buf = buf.slice(buf.indexOf('\n\n') + 2);
          if (raw.startsWith(':')) continue;
          return {
            event: raw.match(/^event:\s*(.+)$/m)?.[1],
            data: JSON.parse(raw.match(/^data:\s*(.+)$/m)?.[1] || 'null'),
          };
        }
      },
    };
  };

  const sA = await openStream('run-a');
  const sB = await openStream('run-b');
  assert.equal((await sA.next()).event, 'synced');
  assert.equal((await sB.next()).event, 'synced');

  // bridge_error scoped to run-b must ONLY go to sB, not sA
  f.lan.publish({ type: 'bridge_error', runId: 'run-b', error: 'only-b-failed' });
  const errB = await sB.next();
  assert.equal(errB.data.frame.type, 'bridge_error');
  assert.equal(errB.data.frame.runId, 'run-b');

  // run_deleted is broadcast globally so clients can clear if currently viewing that run
  f.lan.publish({ type: 'run_deleted', runId: 'run-b' });
  const delA = await sA.next();
  assert.equal(delA.data.frame.type, 'run_deleted');
  assert.equal(delA.data.frame.runId, 'run-b');
  const delB = await sB.next();
  assert.equal(delB.data.frame.type, 'run_deleted');
  assert.equal(delB.data.frame.runId, 'run-b');

  sA.abort.abort();
  sB.abort.abort();
});

test('LAN stream skips ephemeral/model.delta in replay ring and emits resync_required on cursor gap', async t => {
  const f = await fixture(t);
  const paired = (await f.pair()).body;

  const openStream = async (params = '') => {
    const abort = new AbortController();
    const res = await fetch(f.base + `/v1/stream${params}`, {
      headers: { Authorization: 'Bearer ' + paired.token },
      signal: abort.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    return {
      abort,
      async next() {
        while (true) {
          while (!buf.includes('\n\n')) {
            const { done, value } = await reader.read();
            if (done) return null;
            buf += dec.decode(value, { stream: true });
          }
          const raw = buf.slice(0, buf.indexOf('\n\n'));
          buf = buf.slice(buf.indexOf('\n\n') + 2);
          if (raw.startsWith(':')) continue;
          return {
            event: raw.match(/^event:\s*(.+)$/m)?.[1],
            data: JSON.parse(raw.match(/^data:\s*(.+)$/m)?.[1] || 'null'),
          };
        }
      },
    };
  };

  // 1. Live subscriber receives ephemeral model.delta immediately, while replay ring ignores it.
  const live = await openStream('?runId=run-a');
  const initialSync = await live.next();
  assert.equal(initialSync.event, 'synced');
  const startSeq = initialSync.data.sequence;

  f.lan.publish({ type: 'event', runId: 'run-a', event: { type: 'model.delta', runId: 'run-a', ephemeral: true, data: { text: 'tok-1' } } }, 'run-a');
  f.lan.publish({ type: 'event', runId: 'run-a', event: { type: 'message', runId: 'run-a', content: 'persisted-1' } }, 'run-a');

  const liveDelta = await live.next();
  assert.equal(liveDelta.data.frame.event.type, 'model.delta');
  const liveMsg = await live.next();
  assert.equal(liveMsg.data.frame.event.type, 'message');
  assert.equal(liveMsg.data.sequence, startSeq + 1);
  live.abort.abort();

  // Replaying from startSeq must ONLY see persisted-1 (not model.delta).
  const replay = await openStream(`?runId=run-a&since=${startSeq}`);
  const replayed = await replay.next();
  assert.equal(replayed.event, 'frame');
  assert.equal(replayed.data.frame.event.type, 'message');
  const replaySynced = await replay.next();
  assert.equal(replaySynced.event, 'synced');
  replay.abort.abort();

  // 2. Overflow the 1000-slot ring and reconnect with stale cursor -> must emit resync_required (never silent synced).
  for (let i = 0; i < 1005; i++) {
    f.lan.publish({ type: 'event', runId: 'run-a', event: { type: 'message', runId: 'run-a', content: `m-${i}` } }, 'run-a');
  }
  const stale = await openStream(`?runId=run-a&since=${startSeq + 1}`);
  const firstEvent = await stale.next();
  assert.equal(firstEvent.event, 'resync_required');
  assert.equal(firstEvent.data.runId, 'run-a');
  assert.ok(firstEvent.data.sequence > startSeq + 1000);
  stale.abort.abort();
});
