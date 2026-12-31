import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createWorkspaceHost, sessionKeyFor, workspaceKeyFor } from '../../bridge/workspaces/workspace-host.mjs';
import { createLanServer } from '../../bridge/lan/index.mjs';

test('WorkspaceHost drains tail response before exit, isolates crashed worker, and bounds hung shutdown', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-host-lifecycle-'));
  t.after(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  const wsCrash = join(scratch, 'ws-crash');
  const wsHealthy = join(scratch, 'ws-healthy');
  const wsHang = join(scratch, 'ws-hang');
  await mkdir(wsCrash, { recursive: true });
  await mkdir(wsHealthy, { recursive: true });
  await mkdir(wsHang, { recursive: true });

  const workerScript = join(scratch, 'fake-worker.mjs');
  await writeFile(
    workerScript,
    `import { createInterface } from 'node:readline';
import { basename, join } from 'node:path';

let workspace = process.cwd();
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--workspace' && process.argv[i + 1]) {
    workspace = process.argv[++i];
  }
}
const name = basename(workspace);
const writeFrame = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');

writeFrame({
  type: 'ready',
  payload: {
    workspace,
    projectName: name,
    runDir: name === 'ws-crash' ? join(workspace, '.clawminions', 'runs', 'run-crash') : '',
    models: {},
    profiles: [],
    limits: {},
    resources: null,
    pluginCommands: [],
    recentRuns: name === 'ws-crash' ? [{ runId: 'run-crash', goal: 'Crash run', status: 'running' }] : [],
    runningRunIds: name === 'ws-crash' ? ['run-crash'] : [],
  },
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'getSnapshot') {
    writeFrame({
      type: 'response',
      id: msg.id,
      ok: true,
      result: {
        workspace,
        projectName: name,
        runDir: '',
        models: {},
        profiles: [],
        limits: {},
        resources: null,
        pluginCommands: [],
        recentRuns: [],
        runningRunIds: [],
      },
    });
    return;
  }
  if (msg.method === 'replyAndExitImmediately') {
    writeFrame({ type: 'response', id: msg.id, ok: true, result: { deliveredBeforeExit: true } });
    process.exit(0);
  }
  if (msg.method === 'crashNow') {
    setTimeout(() => process.exit(2), 15);
    return;
  }
  if (msg.method === 'pingWorker') {
    writeFrame({ type: 'response', id: msg.id, ok: true, result: { pong: name } });
    return;
  }
  if (msg.method === 'shutdown') {
    if (name === 'ws-hang') {
      // Deliberately ignore shutdown forever to test bounded stop timeout.
      return;
    }
    writeFrame({ type: 'response', id: msg.id, ok: true, result: { ok: true } });
    process.exit(0);
  }
});
`,
    'utf8',
  );

  const host = createWorkspaceHost({
    workspace: wsCrash,
    claw: { APP_VERSION: '0.4.0' },
    workerScript,
    stopTimeoutMs: 250,
  });
  t.after(async () => {
    await host.stop();
  });

  const capturedFrames = [];
  const activeRunUpdates = [];
  host.bridge.onFrame((frame) => capturedFrames.push(frame));
  host.bridge.onActiveRunsChange((info) => activeRunUpdates.push(info));

  const initialReady = await host.start();
  const crashWsKey = workspaceKeyFor(wsCrash);
  const crashSessionKey = sessionKeyFor(crashWsKey, 'run-crash');
  assert.equal(initialReady.appVersion, '0.4.0');
  assert.equal(initialReady.workspaceKey, crashWsKey);
  assert.deepEqual(host.bridge.listAllRunningSessionKeys(), [crashSessionKey]);

  // Also spin up a second healthy workspace worker so we can verify isolation.
  await host.selectWorkspace(wsHealthy);
  await host.selectWorkspace(wsCrash);

  // 1. Crash ws-crash while an RPC is pending: pending RPC rejects, scoped bridge_error and cleared running state broadcast, ws-healthy stays alive.
  const crashWaiter = new Promise((resolveCrash) => {
    const unsub = host.bridge.onFrame((frame) => {
      if (frame.type === 'bridge_error' && frame.workspaceKey === crashWsKey) {
        unsub();
        resolveCrash(frame);
      }
    });
  });

  await assert.rejects(
    host.bridge.callForTarget({ workspaceKey: crashWsKey }, 'crashNow'),
    /Workspace bridge exited/,
  );

  const crashErrorFrame = await crashWaiter;
  assert.equal(crashErrorFrame.workspaceKey, crashWsKey);
  assert.equal(crashErrorFrame.runId, 'run-crash');
  assert.equal(crashErrorFrame.sessionKey, crashSessionKey);
  assert.deepEqual(host.bridge.listAllRunningSessionKeys(), []);
  assert.ok(activeRunUpdates.some((u) => u.workspaceKey === crashWsKey && u.runningSessionKeys.length === 0));

  // Healthy sibling worker remains operational.
  const healthyKey = workspaceKeyFor(wsHealthy);
  const { result: pongRes } = await host.bridge.callForTarget({ workspaceKey: healthyKey }, 'pingWorker');
  assert.deepEqual(pongRes, { pong: 'ws-healthy' });

  // 2. Tail frame flushed right before exit(0) must resolve rather than losing the race to 'exit'.
  const { result: tailRes } = await host.bridge.callForTarget({ workspaceKey: healthyKey }, 'replyAndExitImmediately');
  assert.deepEqual(tailRes, { deliveredBeforeExit: true });

  // 3. Worker that ignores 'shutdown' is forcefully terminated within stopTimeoutMs window instead of hanging forever.
  await host.selectWorkspace(wsHang);
  const startedStopAt = Date.now();
  await host.stop();
  const elapsedMs = Date.now() - startedStopAt;
  assert.ok(elapsedMs < 2500, `Expected bounded stop, took ${elapsedMs}ms`);
});

test('LAN freezes snapshot sequence before async await and flags expired since=0 cursor gap', async (t) => {
  let releaseRunsMeta;
  const runsMetaEntered = new Promise((res) => {
    releaseRunsMeta = res;
  });
  let gateResolve;
  const gate = new Promise((res) => {
    gateResolve = res;
  });

  let releaseRunSnap;
  const runSnapEntered = new Promise((res) => {
    releaseRunSnap = res;
  });
  let snapGateResolve;
  const snapGate = new Promise((res) => {
    snapGateResolve = res;
  });

  const lan = createLanServer({
    replayLimit: 2,
    getSnapshot: () => [],
    getSessionId: () => 'run-1',
    dispatch: async () => ({ ok: true }),
    getRunsMeta: async () => {
      releaseRunsMeta();
      await gate;
      return {
        appVersion: '0.4.0',
        projectName: 'demo',
        activeWorkspaceKey: 'ws_0123456789abcdef',
        workspaces: [],
        recentRuns: [],
        runningRunIds: [],
        runningSessionKeys: [],
        models: {},
        profiles: [],
        limits: {},
        resources: null,
      };
    },
    getRunSnapshot: async (runId) => {
      releaseRunSnap();
      await snapGate;
      return {
        runId,
        workspaceKey: 'ws_0123456789abcdef',
        sessionKey: `ws_0123456789abcdef__${runId}`,
        state: { status: 'running', members: [] },
        events: [],
        lastSeq: 0,
        touchedFiles: [],
        running: true,
      };
    },
  });

  const status = await lan.start({ host: '127.0.0.1', port: 0 });
  t.after(() => lan.stop());
  const base = `http://127.0.0.1:${status.port}`;

  const pairRes = await fetch(`${base}/v1/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: lan.status().pairing.code, clientName: 'test-mobile' }),
  });
  const { token } = await pairRes.json();
  const authHeaders = { Authorization: `Bearer ${token}` };

  // 1. Concurrent publish while getRunsMeta is awaiting must NOT advance the returned snapshot sequence past pre-await point.
  const runsPromise = fetch(`${base}/v1/runs`, { headers: authHeaders }).then((r) => r.json());
  await runsMetaEntered;
  // A different run advances the global cursor but must not be replayed to run-1.
  lan.publish({ type: 'event', runId: 'run-2', event: { type: 'message', runId: 'run-2', seq: 1 } }, 'run-2');
  gateResolve();
  const runsBody = await runsPromise;
  assert.equal(runsBody.sequence, 0, 'getRunsMeta sequence must be frozen before await so mid-flight frames replay');
  assert.equal(runsBody.appVersion, '0.4.0');

  // 2. Same pre-await sequence freeze for /v1/runs/:id/snapshot.
  const snapPromise = fetch(`${base}/v1/runs/run-1/snapshot`, { headers: authHeaders }).then((r) => r.json());
  await runSnapEntered;
  lan.publish(
    { type: 'event', runId: 'run-1', event: { type: 'message', runId: 'run-1', seq: 1, content: 'mid-flight' } },
    'run-1',
  );
  snapGateResolve();
  const snapBody = await snapPromise;
  assert.equal(snapBody.sequence, 1, 'getRunSnapshot sequence must reflect cursor frozen before async load');

  // Helper to read the first SSE event from /v1/stream.
  const readFirstStreamEvent = async (query) => {
    const abort = new AbortController();
    const res = await fetch(`${base}/v1/stream${query}`, {
      headers: authHeaders,
      signal: abort.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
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
    } finally {
      abort.abort();
    }
  };

  // Right now sequence === 2 and replayLimit === 2 (ring holds seq 1 & 2, oldestSequence === 1).
  // Reconnecting from since=0 is still contiguous (0 >= oldestSequence - 1) and must replay seq 2 for run-1!
  const contiguousFromZero = await readFirstStreamEvent('?runId=run-1&since=0');
  assert.equal(contiguousFromZero.event, 'frame');
  assert.equal(contiguousFromZero.data.sequence, 2);

  // Publish one more persistent event so seq 1 is evicted (ring holds seq 2 & 3, oldestSequence === 2).
  // Now explicit since=0 has a gap (seq 1 was evicted) -> MUST emit resync_required instead of silent synced!
  lan.publish(
    { type: 'event', runId: 'run-1', event: { type: 'message', runId: 'run-1', seq: 2, content: 'evicts-seq-1' } },
    'run-1',
  );
  const expiredZero = await readFirstStreamEvent('?runId=run-1&since=0');
  assert.equal(expiredZero.event, 'resync_required');
  assert.equal(expiredZero.data.sequence, 3);
});

test('Server propagates SDK APP_VERSION to Desktop ready, checkForUpdates fallback, and LAN /v1/runs + ready', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-app-version-'));
  t.after(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  const ws = join(scratch, 'ws-ver');
  await mkdir(ws, { recursive: true });
  const sdkPath = join(scratch, 'ver-sdk.mjs');
  await writeFile(
    sdkPath,
    `export const APP_VERSION = '9.8.7-test';
export async function openBackend(options) {
  const bridge = {
    workspace: options.workspace,
    runDir: '',
    models: {},
    listModelProfiles: () => [],
    getLimitsConfig: () => ({}),
    getResourceStatus: () => null,
    listPluginCommands: () => [],
    listRecentRuns: async () => [],
    listActiveRunIds: () => [],
    onEvent: () => () => {},
    onState: () => () => {},
    onActiveRunsChange: () => () => {},
    onResourcesChange: () => () => {},
  };
  return { bridge, close: async () => {} };
}
`,
    'utf8',
  );

  const child = spawn(
    process.execPath,
    [resolve('desktop/bridge/server.mjs'), '--workspace', ws, '--cli-entry', sdkPath],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOME: scratch,
        USERPROFILE: scratch,
        CLAWMINIONS_DIR: join(scratch, '.clawminions'),
      },
    },
  );
  t.after(async () => {
    if (child.exitCode === null && !child.killed) {
      try {
        child.stdin.write(JSON.stringify({ id: 'bye', method: 'shutdown' }) + '\n');
      } catch { /* ignore */ }
      await new Promise((done) => {
        const timer = setTimeout(done, 1000);
        child.once('exit', () => {
          clearTimeout(timer);
          done();
        });
      });
      if (child.exitCode === null) {
        try { child.kill(); } catch { /* ignore */ }
      }
    }
  });

  const rl = createInterface({ input: child.stdout });
  t.after(() => rl.close());
  const frames = [];
  const waiters = [];
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const frame = JSON.parse(line);
    frames.push(frame);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(frame)) {
        const w = waiters.splice(i, 1)[0];
        w.resolve(frame);
      }
    }
  });
  const waitFrame = (pred) => {
    const hit = frames.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((res) => waiters.push({ pred, resolve: res }));
  };
  const rpc = async (id, method, params = {}) => {
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    const resp = await waitFrame((f) => f.type === 'response' && f.id === id);
    assert.equal(resp.ok, true, resp.error);
    return resp.result;
  };

  const ready = await waitFrame((f) => f.type === 'ready');
  assert.equal(ready.payload.appVersion, '9.8.7-test');

  // checkForUpdates fallback uses SDK APP_VERSION rather than hardcoded '0.2.0' when checkForUpdates is omitted.
  const updateFallback = await rpc('u1', 'checkForUpdates', {});
  assert.equal(updateFallback.currentVersion, '9.8.7-test');

  // Start LAN and verify both /v1/runs and /v1/snapshot ready payload expose appVersion.
  const lanStatus = await rpc('lan1', 'startLan', { endpoints: [{ host: '127.0.0.1', port: 0 }] });
  const base = lanStatus.addresses[0];
  const pairRes = await fetch(`${base}/v1/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: lanStatus.pairing.code, clientName: 'ver-phone' }),
  });
  const { token } = await pairRes.json();
  const headers = { Authorization: `Bearer ${token}` };

  const runsRes = await fetch(`${base}/v1/runs`, { headers }).then((r) => r.json());
  assert.equal(runsRes.appVersion, '9.8.7-test');

  const snapRes = await fetch(`${base}/v1/snapshot`, { headers }).then((r) => r.json());
  const lanReady = snapRes.frames.find((f) => f.type === 'ready');
  assert.equal(lanReady?.payload?.appVersion, '9.8.7-test');
});
