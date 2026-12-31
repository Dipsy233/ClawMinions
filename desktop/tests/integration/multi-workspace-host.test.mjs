import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

const WORKSPACE_KEY_RE = /^ws_[0-9a-f]{16}$/;
const SESSION_KEY_RE = /^ws_[0-9a-f]{16}__[a-zA-Z0-9._-]+$/;

/**
 * Deterministic mock SDK simulating multiple independent workspaces (each run in its own
 * WorkspaceWorker subprocess) without any real LLM/network dependencies.
 *
 * Workspace behavior is driven by a `.mock-fixture.json` file in each workspace directory
 * so a single SDK script can represent empty standby workspaces, historical workspaces,
 * and workspaces with colliding `runId`s.
 */
async function createMockSdk(scratchDir) {
  const sdkPath = join(scratchDir, 'multi-ws-sdk.mjs');
  await writeFile(
    sdkPath,
    `import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export function getProjectClawDir(ws) {
  return join(ws, '.clawminions');
}

export function getGlobalClawDir() {
  return join(${JSON.stringify(scratchDir)}, 'global-claw');
}

function loadFixture(ws) {
  const file = join(ws, '.mock-fixture.json');
  if (!existsSync(file)) return { runs: [], states: {}, events: {}, runningRunIds: [] };
  return JSON.parse(readFileSync(file, 'utf8'));
}

export async function openBackend(options) {
  const ws = options.workspace;
  const fixture = loadFixture(ws);
  let onEvent = null;
  let onRunEvent = null;
  let onState = null;
  let onRunState = null;
  let onActiveRunsChange = null;

  const states = new Map(Object.entries(fixture.states || {}));
  const eventsByRun = new Map(
    Object.entries(fixture.events || {}).map(([k, v]) => [k, Array.isArray(v) ? [...v] : []]),
  );
  const runs = (fixture.runs || []).map((r) => ({
    ...r,
    directory: join(ws, '.clawminions', 'runs', r.runId),
  }));
  const running = new Set(fixture.runningRunIds || []);
  let activeRunId = fixture.initialRunId || '';
  let seqCounter = 100;

  const notifyActiveRuns = () => {
    onActiveRunsChange?.([...running]);
  };

  const emitForRun = (runId, type, data, extra = {}) => {
    const list = eventsByRun.get(runId) || [];
    const nextSeq = Math.max(list.reduce((m, e) => Math.max(m, e.seq || 0), 0), 0) + 1;
    const ev = {
      type,
      runId,
      seq: nextSeq,
      minionId: 'root',
      timestamp: new Date().toISOString(),
      data,
      ...extra,
    };
    if (!eventsByRun.has(runId)) eventsByRun.set(runId, []);
    eventsByRun.get(runId).push(ev);
    onRunEvent?.(ev);
    if (runId === activeRunId) onEvent?.(ev);
    return ev;
  };

  let limits = { limits: { maxConcurrent: 4 } };
  const bridge = {
    workspace: ws,
    runDir: activeRunId ? join(ws, '.clawminions', 'runs', activeRunId) : '',
    models: { default: { description: 'MockModel-' + (fixture.label || 'ws') } },
    listModelProfiles: () => [{ id: fixture.label, name: fixture.label }],
    getLimitsConfig: () => limits,
    updateLimitsConfig: async patch => (limits = { ...limits, ...patch }),
    expandSkillCommand: (name, task) => [fixture.label, name, task],
    getResourceStatus: () => ({ plugins: [], mcp: [], skills: [], warnings: [] }),
    listPluginCommands: () => [],
    onEvent: (fn) => { onEvent = fn; return () => {}; },
    onRunEvent: (fn) => { onRunEvent = fn; return () => {}; },
    onState: (fn) => { onState = fn; return () => {}; },
    onRunState: (fn) => { onRunState = fn; return () => {}; },
    onActiveRunsChange: (fn) => { onActiveRunsChange = fn; return () => {}; },
    listRecentRuns: async () => runs.map((r) => ({ ...r })),
    listActiveRunIds: () => [...running],
    getRunningRunIds: () => [...running],
    getRunSnapshot: async (runId) => {
      const state = states.get(runId);
      const events = eventsByRun.get(runId);
      if (!state && !events && !runs.some((r) => r.runId === runId)) {
        const err = new Error('Run not found: ' + runId);
        err.code = 'RUN_NOT_FOUND';
        err.status = 404;
        throw err;
      }
      const list = [...(events || [])];
      return {
        runId,
        runDir: join(ws, '.clawminions', 'runs', runId),
        state: state || { runId, status: 'completed', minions: [] },
        events: list,
        lastSeq: list.reduce((m, e) => Math.max(m, e.seq || 0), 0),
        running: running.has(runId),
      };
    },
    getRunEventsSince: (runId, sinceSeq) => {
      const list = eventsByRun.get(runId) || [];
      return list.filter((ev) => typeof ev.seq === 'number' && ev.seq > sinceSeq);
    },
    switchSessionToRun: async (id) => {
      activeRunId = id;
      bridge.runDir = join(ws, '.clawminions', 'runs', id);
      const st = states.get(id);
      if (st) onState?.(st);
    },
    sendFromUser: (content, _targetId, runId) => {
      const target = runId || activeRunId || runs[0]?.runId;
      if (!target) throw new Error('No active run');
      emitForRun(target, 'mailbox.send', {
        to: 'user',
        content: '[' + (fixture.label || 'ws') + ':' + target + '] ' + content,
      });
      const st = states.get(target);
      if (st) onRunState?.(target, st);
    },
    continueRun: async (followUp, opts) => {
      if (followUp === 'fail-after-acceptance') throw new Error('boom-in-' + fixture.label);
      const target = opts?.runId || activeRunId || runs[0]?.runId;
      if (!opts?.detached) activeRunId = target;
      running.add(target);
      notifyActiveRuns();
      emitForRun(target, 'user.message', {
        content: 'continue[' + (fixture.label || 'ws') + ']: ' + followUp,
      });
      const st = states.get(target) || { runId: target, status: 'running', minions: [{ id: 'root', name: 'root', status: 'running' }] };
      st.status = 'running';
      states.set(target, st);
      onRunState?.(target, st);
      return target;
    },
    startGoal: async (goal, opts) => {
      const newId = 'run-created-' + (++seqCounter);
      const st = {
        runId: newId,
        goal,
        status: 'running',
        minions: [{ id: 'root', name: 'root', status: 'running' }],
        touchedByMinion: {},
      };
      states.set(newId, st);
      eventsByRun.set(newId, []);
      runs.unshift({
        runId: newId,
        goal,
        status: 'running',
        updatedAt: new Date().toISOString(),
        directory: join(ws, '.clawminions', 'runs', newId),
        totalTokens: 10,
        minions: 1,
      });
      running.add(newId);
      notifyActiveRuns();
      if (!opts?.detached) {
        activeRunId = newId;
        bridge.runDir = join(ws, '.clawminions', 'runs', newId);
      }
      emitForRun(newId, 'runtime.start', { goal, workspaceLabel: fixture.label || 'ws' });
      onRunState?.(newId, st);
      return newId;
    },
    stop: (reasonOrRunId, maybeRunId) => {
      const target = maybeRunId || (states.has(reasonOrRunId) ? reasonOrRunId : activeRunId);
      if (!target) return;
      running.delete(target);
      notifyActiveRuns();
      const st = states.get(target) || { runId: target, minions: [{ id: 'root', name: 'root', status: 'stopped' }] };
      st.status = 'stopped';
      st.minions = (st.minions || []).map((m) => ({ ...m, status: 'stopped' }));
      states.set(target, st);
      const runEntry = runs.find((r) => r.runId === target);
      if (runEntry) runEntry.status = 'stopped';
      onRunState?.(target, st);
      emitForRun(target, 'run.stopped', { workspaceLabel: fixture.label || 'ws' });
    },
    stopSession: async (runId) => {
      const wasRunning = running.delete(runId);
      notifyActiveRuns();
      const idx = runs.findIndex((r) => r.runId === runId);
      if (idx >= 0) runs.splice(idx, 1);
      states.delete(runId);
      eventsByRun.delete(runId);
      const runPath = join(ws, '.clawminions', 'runs', runId);
      if (existsSync(runPath)) rmSync(runPath, { recursive: true, force: true });
      return wasRunning;
    },
    submitAnswer: async (answer, runId) => {
      if (answer === 'reject-answer') throw new Error('answer-rejected-' + fixture.label);
      return { runId, completion: new Promise(() => {}) };
    },
    retryMinion: async (targetId, runId) => {
      if (targetId === 'fail-boom') {
        throw new Error('boom-in-' + (fixture.label || 'ws'));
      }
      return { ok: true, minionId: targetId === 'leader' ? 'root' : targetId, runId };
    },
  };

  return { bridge, close: async () => {} };
}
`,
  );
  return sdkPath;
}

async function seedWorkspace(dir, fixture) {
  await mkdir(join(dir, '.clawminions', 'runs'), { recursive: true });
  for (const run of fixture.runs || []) {
    await mkdir(join(dir, '.clawminions', 'runs', run.runId), { recursive: true });
  }
  await writeFile(join(dir, '.mock-fixture.json'), JSON.stringify(fixture, null, 2));
}

async function startHost(t, initialWorkspace, sdkPath) {
  const child = spawn(
    process.execPath,
    [resolve('desktop/bridge/server.mjs'), '--workspace', initialWorkspace, '--cli-entry', sdkPath],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: initialWorkspace, USERPROFILE: initialWorkspace, CLAWMINIONS_DIR: join(initialWorkspace, '.clawminions') } },
  );
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  t.after(async () => {
    try {
      if (child.exitCode === null && !child.killed && child.stdin.writable) {
        child.stdin.write(JSON.stringify({ id: 'qa-shutdown', method: 'shutdown', params: {} }) + '\n');
        await new Promise((done) => {
          const timer = setTimeout(done, 1500);
          child.once('exit', () => {
            clearTimeout(timer);
            done();
          });
        });
      }
    } catch {
      /* ignore */
    }
    try {
      if (child.exitCode === null) child.kill();
    } catch {
      /* ignore */
    }
  });

  const rl = createInterface({ input: child.stdout });
  t.after(() => rl.close());
  const iterator = rl[Symbol.asyncIterator]();
  const captured = [];
  const pendingWaiters = [];
  let closed = false;

  (async () => {
    try {
      for await (const line of { [Symbol.asyncIterator]: () => iterator }) {
        const frame = JSON.parse(line);
        captured.push(frame);
        for (let i = pendingWaiters.length - 1; i >= 0; i--) {
          const w = pendingWaiters[i];
          if (w.predicate(frame)) {
            pendingWaiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(frame);
          }
        }
      }
    } finally {
      closed = true;
      for (const w of pendingWaiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(new Error(`Host stdout closed unexpectedly. stderr=${stderr}`));
      }
    }
  })();

  function waitForFrame(predicate, timeoutMs = 8000, searchExisting = false) {
    if (searchExisting) {
      const hit = captured.find(predicate);
      if (hit) return Promise.resolve(hit);
    }
    if (closed) return Promise.reject(new Error(`Host stdout already closed. stderr=${stderr}`));
    return new Promise((res, rej) => {
      const entry = {
        predicate,
        resolve: res,
        reject: rej,
        timer: setTimeout(() => {
          const idx = pendingWaiters.indexOf(entry);
          if (idx >= 0) pendingWaiters.splice(idx, 1);
          rej(new Error(`Timed out waiting for Host frame. stderr=${stderr}`));
        }, timeoutMs),
      };
      pendingWaiters.push(entry);
    });
  }

  const readyFrame = await waitForFrame((f) => f.type === 'ready', 10000, true);
  let rpcSeq = 0;

  async function pc(method, params = {}) {
    const id = `pc-${++rpcSeq}`;
    const wait = waitForFrame((f) => f.id === id);
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    const frame = await wait;
    assert.equal(frame.ok, true, `PC RPC ${method} failed: ${JSON.stringify(frame)}`);
    return frame.result;
  }

  return {
    child,
    pid: child.pid,
    readyFrame,
    captured,
    waitForFrame,
    pc,
    getStderr: () => stderr,
  };
}

async function pairMobile(pc) {
  const status = await pc('startLan', { endpoints: [{ host: '127.0.0.1', port: 0 }] });
  assert.equal(status.enabled, true);
  assert.ok(status.port > 0);
  const address = `http://127.0.0.1:${status.port}`;
  const pairRes = await fetch(`${address}/v1/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: status.pairing.code, clientName: 'qa-phone' }),
  });
  assert.equal(pairRes.status, 200);
  const creds = await pairRes.json();
  assert.ok(creds.token);
  const headers = {
    Authorization: `Bearer ${creds.token}`,
    'Content-Type': 'application/json',
  };
  let mobileRpcSeq = 0;
  async function rpc(method, params = {}, expectedRunId) {
    const body = {
      id: `mob-${++mobileRpcSeq}`,
      method,
      params,
      ...(expectedRunId === undefined ? {} : { expectedRunId }),
    };
    const res = await fetch(`${address}/v1/rpc`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }
  async function getJson(path) {
    const res = await fetch(`${address}${path}`, { headers: { Authorization: `Bearer ${creds.token}` } });
    return { status: res.status, body: await res.json() };
  }
  return { status, address, token: creds.token, clientId: creds.clientId, headers, rpc, getJson };
}

test('Host shutdown preserves LAN address and grants, desktop stop persists off, and offline revocation survives restart', { timeout: 25000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-lan-host-'));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const ws = join(scratch, 'project');
  await seedWorkspace(ws, { label: 'empty', runs: [] });
  const sdk = await createMockSdk(scratch);
  const exit = async host => {
    const exited = once(host.child, 'exit');
    await host.pc('shutdown');
    await exited;
  };
  const first = await startHost(t, ws, sdk);
  assert.equal((await first.pc('getLanStatus')).enabled, false);
  const phone = await pairMobile(first.pc);
  const status = await first.pc('rotateLanPairing');
  assert.equal(status.clients[0].expiresAt, null);
  assert.equal((await phone.getJson('/v1/runs')).status, 200);
  await exit(first);
  const raw = await readFile(join(ws, '.clawminions', 'desktop-lan.json'), 'utf8');
  assert.equal(raw.includes(phone.token), false);
  assert.doesNotMatch(raw, /pairing|token|requests/i);
  assert.match(JSON.parse(raw).clients[0].digest, /^[a-f0-9]{64}$/);

  const second = await startHost(t, ws, sdk);
  const restored = await second.pc('getLanStatus');
  assert.equal(restored.enabled, true);
  assert.deepEqual(restored.addresses, [phone.address]);
  assert.deepEqual(restored.clients, status.clients);
  assert.equal((await phone.getJson('/v1/runs')).status, 200);
  const stopped = await second.pc('stopLan');
  assert.equal(stopped.enabled, false);
  assert.equal(stopped.endpoints[0].pairing, undefined);
  assert.deepEqual(stopped.clients, status.clients);
  await exit(second);

  const third = await startHost(t, ws, sdk);
  const offline = await third.pc('getLanStatus');
  assert.equal(offline.enabled, false);
  assert.deepEqual(offline.endpoints, stopped.endpoints);
  assert.deepEqual(offline.clients, stopped.clients);
  assert.deepEqual((await third.pc('startLan')).addresses, [phone.address]);
  assert.equal((await phone.getJson('/v1/runs')).status, 200);
  await third.pc('stopLan');
  assert.deepEqual((await third.pc('revokeLanClient', { clientId: phone.clientId })).clients, []);
  await exit(third);
  const last = await startHost(t, ws, sdk);
  assert.deepEqual((await last.pc('startLan')).clients, []);
  assert.equal((await phone.getJson('/v1/runs')).status, 401);
  await exit(last);
});

async function openSseStream(t, address, token, query) {
  const ac = new AbortController();
  t.after(() => ac.abort());
  const res = await fetch(`${address}/v1/stream${query}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: ac.signal,
  });
  assert.equal(res.status, 200, `Expected 200 for /v1/stream${query}, got ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let ended = false;

  async function next(timeoutMs = 5000) {
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      for (;;) {
        const idx = buf.indexOf('\n\n');
        if (idx >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (block.startsWith(':')) continue;
          const ev = block.split('\n').find((l) => l.startsWith('event:'))?.slice(6).trim();
          const dataLine = block
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim())
            .join('\n');
          if (dataLine) return { event: ev, data: JSON.parse(dataLine) };
          continue;
        }
        const { value, done } = await reader.read();
        if (done) {
          ended = true;
          return null;
        }
        buf += dec.decode(value, { stream: true });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async function nextFrameMatching(predicate, maxReads = 12) {
    for (let i = 0; i < maxReads; i++) {
      const msg = await next();
      assert.ok(msg, 'SSE stream closed prematurely');
      if (msg.event === 'frame' && predicate(msg.data.frame)) return msg.data.frame;
    }
    throw new Error('Did not observe expected SSE frame within read limit');
  }

  return { ac, next, nextFrameMatching, isEnded: () => ended };
}

// ---------------------------------------------------------------------------
// Scenario 1: Standby empty default workspace + registerWorkspaces exposes history over LAN
// ---------------------------------------------------------------------------
test('Scenario 1: standby empty Host + registerWorkspaces immediately exposes historical workspace runs & snapshots to mobile', { timeout: 25000 }, async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-mws-s1-'));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {}));
  const wsEmpty = join(scratch, 'standby-empty');
  const wsHist = join(scratch, 'project-history');
  await seedWorkspace(wsEmpty, { label: 'empty', runs: [] });
  await seedWorkspace(wsHist, {
    label: 'history',
    runs: [
      { runId: 'hist-1', goal: 'Build API server', status: 'completed', updatedAt: '2026-02-01T10:00:00Z', totalTokens: 5432, minions: 2 },
    ],
    states: {
      'hist-1': {
        runId: 'hist-1',
        goal: 'Build API server',
        status: 'completed',
        minions: [{ id: 'root', name: 'orchestrator', status: 'done' }],
        touchedByMinion: { root: ['README.md'] },
      },
    },
    events: {
      'hist-1': [
        { type: 'runtime.start', runId: 'hist-1', seq: 1, minionId: 'root', timestamp: '2026-02-01T10:00:00Z', data: { goal: 'Build API server' } },
        { type: 'mailbox.send', runId: 'hist-1', seq: 2, minionId: 'root', timestamp: '2026-02-01T10:01:00Z', data: { to: 'user', content: 'API server ready' } },
      ],
    },
  });

  const sdk = await createMockSdk(scratch);
  const host = await startHost(t, wsEmpty, sdk);
  assert.match(host.readyFrame.payload.workspaceKey, WORKSPACE_KEY_RE);
  assert.equal(host.readyFrame.payload.recentRuns.length, 0);

  const mobile = await pairMobile(host.pc);

  // Before registering wsHist, mobile sees 0 runs
  const before = await mobile.getJson('/v1/runs');
  assert.equal(before.status, 200);
  assert.equal(before.body.recentRuns.length, 0);
  assert.equal(before.body.workspaces.length, 1);

  // Desktop registers historical workspace while staying focused on wsEmpty
  const reg = await host.pc('registerWorkspaces', { workspaces: [wsHist] });
  assert.equal(reg.ok, true);
  const histEntry = reg.workspaces.find((w) => w.name === basename(wsHist));
  assert.ok(histEntry && WORKSPACE_KEY_RE.test(histEntry.workspaceKey));

  // Mobile immediately sees wsHist runs via GET /v1/runs without PC switching workspaces
  const after = await mobile.getJson('/v1/runs');
  assert.equal(after.status, 200);
  assert.equal(after.body.activeWorkspaceKey, host.readyFrame.payload.workspaceKey);
  assert.equal(after.body.workspaces.length, 2);
  assert.equal(after.body.recentRuns.length, 1);
  const histRun = after.body.recentRuns[0];
  assert.equal(histRun.runId, 'hist-1');
  assert.equal(histRun.workspaceKey, histEntry.workspaceKey);
  assert.equal(histRun.workspaceName, basename(wsHist));
  assert.equal(histRun.sessionKey, `${histEntry.workspaceKey}__hist-1`);
  assert.match(histRun.sessionKey, SESSION_KEY_RE);

  // Filtering by workspaceKey works cleanly
  const filtered = await mobile.getJson(`/v1/runs?workspaceKey=${histEntry.workspaceKey}`);
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.body.recentRuns.map((r) => r.sessionKey), [histRun.sessionKey]);

  // Mobile reads snapshot of historical session via sessionKey
  const snap = await mobile.getJson(`/v1/runs/${encodeURIComponent(histRun.sessionKey)}/snapshot`);
  assert.equal(snap.status, 200);
  assert.equal(snap.body.runId, 'hist-1');
  assert.equal(snap.body.workspaceKey, histEntry.workspaceKey);
  assert.equal(snap.body.sessionKey, histRun.sessionKey);
  assert.equal(snap.body.state.status, 'completed');
  assert.equal(snap.body.events.length, 2);
  assert.equal(snap.body.events[1].data.content, 'API server ready');

  // Verify no disk paths leaked anywhere in /v1/runs or snapshot
  const serialized = JSON.stringify({ after: after.body, snap: snap.body });
  assert.equal(serialized.includes(wsEmpty), false);
  assert.equal(serialized.includes(wsHist), false);

  await host.pc('stopLan');
});

// ---------------------------------------------------------------------------
// Scenario 2: PC switches workspace without restarting Host / LAN or dropping mobile SSE
// ---------------------------------------------------------------------------
test('Scenario 2: PC selectWorkspace preserves Host PID, LAN port, token, active mobile SSE stream and mobile focus', { timeout: 25000 }, async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-mws-s2-'));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {}));
  const wsA = join(scratch, 'workspace-alpha');
  const wsB = join(scratch, 'workspace-beta');
  await seedWorkspace(wsA, {
    label: 'alpha',
    initialRunId: 'run-alpha',
    runningRunIds: ['run-alpha'],
    runs: [
      { runId: 'run-alpha', goal: 'Alpha task', status: 'running', updatedAt: '2026-02-02T10:00:00Z' },
    ],
    states: {
      'run-alpha': { runId: 'run-alpha', goal: 'Alpha task', status: 'running', minions: [{ id: 'root', name: 'root', status: 'running' }] },
    },
    events: {
      'run-alpha': [
        { type: 'runtime.start', runId: 'run-alpha', seq: 1, minionId: 'root', timestamp: '2026-02-02T10:00:00Z', data: { goal: 'Alpha task' } },
      ],
    },
  });
  await seedWorkspace(wsB, {
    label: 'beta',
    initialRunId: 'run-beta',
    runningRunIds: ['run-beta'],
    runs: [
      { runId: 'run-beta', goal: 'Beta task', status: 'running', updatedAt: '2026-02-02T11:00:00Z' },
    ],
    states: {
      'run-beta': { runId: 'run-beta', goal: 'Beta task', status: 'running', minions: [{ id: 'root', name: 'root', status: 'running' }] },
    },
    events: {
      'run-beta': [
        { type: 'runtime.start', runId: 'run-beta', seq: 1, minionId: 'root', timestamp: '2026-02-02T11:00:00Z', data: { goal: 'Beta task' } },
      ],
    },
  });

  const sdk = await createMockSdk(scratch);
  const host = await startHost(t, wsA, sdk);
  const initialPid = host.pid;
  const wsAKey = host.readyFrame.payload.workspaceKey;
  const skAlpha = `${wsAKey}__run-alpha`;

  const mobile = await pairMobile(host.pc);
  const initialPort = mobile.status.port;

  // Mobile opens SSE stream scoped to alpha's sessionKey
  const sse = await openSseStream(t, mobile.address, mobile.token, `?sessionKey=${encodeURIComponent(skAlpha)}`);
  const synced = await sse.next();
  assert.equal(synced.event, 'synced');
  assert.equal(synced.data.sessionKey, skAlpha);

  // PC switches workspace to wsB via selectWorkspace (must NOT restart Host or LAN)
  const switched = await host.pc('selectWorkspace', { workspace: wsB });
  assert.equal(host.child.exitCode, null, 'Host process must remain alive');
  assert.equal(host.pid, initialPid, 'Host PID must stay identical');
  assert.match(switched.workspaceKey, WORKSPACE_KEY_RE);
  assert.notEqual(switched.workspaceKey, wsAKey);
  assert.equal(switched.recentRuns[0].runId, 'run-beta');

  // Verify LAN server kept exact same port and pairing/token remains valid
  const lanAfter = await host.pc('getLanStatus');
  assert.equal(lanAfter.enabled, true);
  assert.equal(lanAfter.port, initialPort);
  assert.equal(lanAfter.clients.some((c) => c.id === mobile.clientId), true);

  // Mobile token still authenticates on /v1/runs and sees both workspaces
  const runsAfter = await mobile.getJson('/v1/runs');
  assert.equal(runsAfter.status, 200);
  assert.equal(runsAfter.body.activeWorkspaceKey, switched.workspaceKey);
  assert.equal(runsAfter.body.workspaces.length, 2);

  // Original SSE connection is still alive and receives live events for alpha
  // while PC's activity on beta never leaks into mobile's alpha stream
  await host.pc('sendFromUser', { sessionKey: `${switched.workspaceKey}__run-beta`, content: 'beta-pc-only' });
  const sendAlpha = await mobile.rpc('sendFromUser', { sessionKey: skAlpha, content: 'still-on-alpha' });
  assert.equal(sendAlpha.status, 200);

  const observed = [];
  const alphaFrame = await sse.nextFrameMatching((frame) => {
    observed.push(frame);
    return frame.type === 'event' && frame.sessionKey === skAlpha && frame.event?.data?.content?.includes('still-on-alpha');
  });
  assert.equal(alphaFrame.sessionKey, skAlpha);
  assert.equal(sse.isEnded(), false, 'Mobile SSE stream must not have closed');
  assert.equal(
    observed.some((f) => f.type === 'event' && f.runId === 'run-beta'),
    false,
    'Beta PC event must never leak into mobile alpha stream',
  );
  assert.equal(
    observed.some((f) => f.type === 'session_reset'),
    false,
    'Switching PC workspace must never send session_reset to mobile',
  );

  await host.pc('stopLan');
});

// ---------------------------------------------------------------------------
// Scenario 3: Concurrent PC (workspace B) and Mobile (workspace A) operations
// ---------------------------------------------------------------------------
test('Scenario 3: PC and mobile operate concurrently on different workspaces with isolated event streams and accurate runningSessionKeys', { timeout: 25000 }, async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-mws-s3-'));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {}));
  const wsA = join(scratch, 'ws-mobile-side');
  const wsB = join(scratch, 'ws-pc-side');
  await seedWorkspace(wsA, {
    label: 'wsA',
    runningRunIds: ['run-a1'],
    runs: [{ runId: 'run-a1', goal: 'Mobile A1', status: 'running', updatedAt: '2026-02-03T10:00:00Z' }],
    states: { 'run-a1': { runId: 'run-a1', goal: 'Mobile A1', status: 'running', minions: [{ id: 'root', name: 'root', status: 'running' }] } },
    events: { 'run-a1': [{ type: 'runtime.start', runId: 'run-a1', seq: 1, minionId: 'root', timestamp: '2026-02-03T10:00:00Z', data: { goal: 'Mobile A1' } }] },
  });
  await seedWorkspace(wsB, {
    label: 'wsB',
    runningRunIds: ['run-b1'],
    runs: [{ runId: 'run-b1', goal: 'PC B1', status: 'running', updatedAt: '2026-02-03T10:05:00Z' }],
    states: { 'run-b1': { runId: 'run-b1', goal: 'PC B1', status: 'running', minions: [{ id: 'root', name: 'root', status: 'running' }] } },
    events: { 'run-b1': [{ type: 'runtime.start', runId: 'run-b1', seq: 1, minionId: 'root', timestamp: '2026-02-03T10:05:00Z', data: { goal: 'PC B1' } }] },
  });

  const sdk = await createMockSdk(scratch);
  const host = await startHost(t, wsA, sdk);
  const wsAKey = host.readyFrame.payload.workspaceKey;
  const skA1 = `${wsAKey}__run-a1`;

  // PC selects wsB and subscribes to run-b1
  const readyB = await host.pc('selectWorkspace', { workspace: wsB });
  const wsBKey = readyB.workspaceKey;
  const skB1 = `${wsBKey}__run-b1`;
  const subB = await host.pc('subscribeRun', { sessionKey: skB1, runId: 'run-b1' });
  assert.equal(subB.sessionKey, skB1);

  const mobile = await pairMobile(host.pc);
  const sseA = await openSseStream(t, mobile.address, mobile.token, `?sessionKey=${encodeURIComponent(skA1)}`);
  assert.equal((await sseA.next()).event, 'synced');

  // Both the desktop command and its legacy alias must reach the active worker.
  assert.deepEqual(await host.pc('expandSkillCommand', { skillName: 'review', taskText: 'changes' }), ['wsB', 'review', 'changes']);
  assert.deepEqual(await host.pc('expandSkill', { name: 'review', args: 'changes' }), ['wsB', 'review', 'changes']);
  const target = { workspaceKey: wsAKey };
  assert.equal((await mobile.rpc('listModelProfiles', target)).body.result[0].id, 'wsA');
  const saved = await mobile.rpc('updateLimitsConfig', { ...target, patch: { maxSteps: 13 } });
  assert.equal(saved.body.result.maxSteps, 13);
  const updated = await sseA.nextFrameMatching(f => f.type === 'models_updated' && f.limits?.maxSteps === 13);
  assert.equal(updated.workspaceKey, wsAKey);
  assert.equal((await mobile.rpc('getLimitsConfig', target)).body.result.maxSteps, 13);
  assert.equal((await mobile.rpc('getLimitsConfig')).body.result.maxSteps, undefined);

  // Clear PC capture buffer right before concurrent operations
  host.captured.length = 0;

  // Mobile sends message to wsA while PC sends message to wsB
  const mobSend = await mobile.rpc('sendFromUser', { sessionKey: skA1, content: 'hello-from-phone-A' });
  assert.equal(mobSend.status, 200);
  await host.pc('sendFromUser', { sessionKey: skB1, content: 'hello-from-pc-B' });

  // Wait for PC stdout to observe B's event
  const pcEvent = await host.waitForFrame(
    (f) => f.type === 'event' && f.sessionKey === skB1 && f.event?.data?.content?.includes('hello-from-pc-B'),
    5000,
    true,
  );
  assert.equal(pcEvent.workspaceKey, wsBKey);

  // PC stdout must NOT have received wsA's session event
  assert.equal(
    host.captured.some((f) => f.type === 'event' && f.sessionKey === skA1),
    false,
    'PC subscribed to wsB must not receive wsA event frames',
  );

  // Mobile SSE receives wsA's event and must NOT receive wsB's event
  const seenMobileFrames = [];
  const mobEvent = await sseA.nextFrameMatching((frame) => {
    seenMobileFrames.push(frame);
    return frame.type === 'event' && frame.event?.data?.content?.includes('hello-from-phone-A');
  });
  assert.equal(mobEvent.sessionKey, skA1);
  assert.equal(
    seenMobileFrames.some((f) => f.type === 'event' && f.sessionKey === skB1),
    false,
    'Mobile subscribed to wsA must not receive wsB event frames',
  );

  // Mobile starts a new goal explicitly targeted at wsA via workspaceKey (without switching PC away from wsB)
  const newGoal = await mobile.rpc('startGoal', { goal: 'Mobile goal in A', workspaceKey: wsAKey });
  assert.equal(newGoal.status, 200);
  assert.equal(newGoal.body.result.workspaceKey, wsAKey);
  assert.match(newGoal.body.result.sessionKey, new RegExp(`^${wsAKey}__run-created-\\d+$`));

  // /v1/runs aggregates runningSessionKeys across BOTH workspaces
  const runsMeta = await mobile.getJson('/v1/runs');
  assert.equal(runsMeta.status, 200);
  assert.equal(runsMeta.body.activeWorkspaceKey, wsBKey, 'Mobile startGoal in wsA must not steal PC activeWorkspaceKey');
  assert.ok(runsMeta.body.runningSessionKeys.includes(skA1));
  assert.ok(runsMeta.body.runningSessionKeys.includes(skB1));
  assert.ok(runsMeta.body.runningSessionKeys.includes(newGoal.body.result.sessionKey));

  await host.pc('stopLan');
});

// ---------------------------------------------------------------------------
// Scenario 4: Same runId ("shared-run") in two workspaces -> complete isolation
// ---------------------------------------------------------------------------
test('Scenario 4: identical runId across two workspaces is strictly isolated for snapshots, SSE, RPCs, artifacts, and deleteRun', { timeout: 25000 }, async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-mws-s4-'));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {}));
  const wsA = join(scratch, 'repo-one');
  const wsB = join(scratch, 'repo-two');
  await seedWorkspace(wsA, {
    label: 'repo-one',
    runningRunIds: ['shared-run'],
    runs: [{ runId: 'shared-run', goal: 'Goal ONLY in repo-one', status: 'running', updatedAt: '2026-02-04T10:00:00Z' }],
    states: {
      'shared-run': {
        runId: 'shared-run',
        goal: 'Goal ONLY in repo-one',
        status: 'running',
        minions: [{ id: 'root', name: 'root-one', status: 'running' }],
        touchedByMinion: { root: ['only-a.txt', 'common.txt'] },
      },
    },
    events: {
      'shared-run': [
        { type: 'runtime.start', runId: 'shared-run', seq: 1, minionId: 'root', timestamp: '2026-02-04T10:00:00Z', data: { goal: 'Goal ONLY in repo-one' } },
      ],
    },
  });
  await seedWorkspace(wsB, {
    label: 'repo-two',
    runningRunIds: ['shared-run'],
    runs: [{ runId: 'shared-run', goal: 'Goal ONLY in repo-two', status: 'running', updatedAt: '2026-02-04T11:00:00Z' }],
    states: {
      'shared-run': {
        runId: 'shared-run',
        goal: 'Goal ONLY in repo-two',
        status: 'running',
        minions: [{ id: 'root', name: 'root-two', status: 'running' }],
        touchedByMinion: { root: ['only-b.txt', 'common.txt'] },
      },
    },
    events: {
      'shared-run': [
        { type: 'runtime.start', runId: 'shared-run', seq: 1, minionId: 'root', timestamp: '2026-02-04T11:00:00Z', data: { goal: 'Goal ONLY in repo-two' } },
      ],
    },
  });

  // Create distinct workspace files (including same filename "common.txt" with different contents)
  await writeFile(join(wsA, 'only-a.txt'), 'secret-a-artifact');
  await writeFile(join(wsA, 'common.txt'), 'COMMON_FROM_REPO_ONE');
  await writeFile(join(wsB, 'only-b.txt'), 'secret-b-artifact');
  await writeFile(join(wsB, 'common.txt'), 'COMMON_FROM_REPO_TWO');

  const sdk = await createMockSdk(scratch);
  const host = await startHost(t, wsA, sdk);
  const wsAKey = host.readyFrame.payload.workspaceKey;
  const reg = await host.pc('registerWorkspaces', { workspaces: [wsB] });
  const wsBKey = reg.workspaces.find((w) => w.name === basename(wsB)).workspaceKey;
  assert.notEqual(wsAKey, wsBKey);

  const skA = `${wsAKey}__shared-run`;
  const skB = `${wsBKey}__shared-run`;

  const mobile = await pairMobile(host.pc);

  // 1. /v1/runs exposes both shared-run entries with distinct sessionKeys
  const runsRes = await mobile.getJson('/v1/runs');
  assert.equal(runsRes.status, 200);
  const keys = runsRes.body.recentRuns.map((r) => r.sessionKey).sort();
  assert.deepEqual(keys, [skA, skB].sort());

  // 2. Snapshots are strictly isolated (and populate per-session ArtifactRegistry)
  const snapA = await mobile.getJson(`/v1/runs/${encodeURIComponent(skA)}/snapshot`);
  const snapB = await mobile.getJson(`/v1/runs/${encodeURIComponent(skB)}/snapshot`);
  assert.equal(snapA.status, 200);
  assert.equal(snapB.status, 200);
  assert.equal(snapA.body.sessionKey, skA);
  assert.equal(snapA.body.state.members[0].name, 'root-one');
  assert.equal(snapA.body.events[0].data.goal, 'Goal ONLY in repo-one');
  assert.equal(snapB.body.sessionKey, skB);
  assert.equal(snapB.body.state.members[0].name, 'root-two');
  assert.equal(snapB.body.events[0].data.goal, 'Goal ONLY in repo-two');

  // 3. SSE streams isolate live events and scoped bridge_error by sessionKey
  const sseA = await openSseStream(t, mobile.address, mobile.token, `?sessionKey=${encodeURIComponent(skA)}`);
  const sseB = await openSseStream(t, mobile.address, mobile.token, `?sessionKey=${encodeURIComponent(skB)}`);
  assert.equal((await sseA.next()).event, 'synced');
  assert.equal((await sseB.next()).event, 'synced');

  // Send message to B, then message to A
  assert.equal((await mobile.rpc('sendFromUser', { sessionKey: skB, content: 'msg-only-for-B' })).status, 200);
  assert.equal((await mobile.rpc('sendFromUser', { sessionKey: skA, content: 'msg-only-for-A' })).status, 200);

  const seenA = [];
  const hitA = await sseA.nextFrameMatching((frame) => {
    seenA.push(frame);
    return frame.type === 'event' && frame.event?.data?.content?.includes('msg-only-for-A');
  });
  assert.equal(hitA.sessionKey, skA);
  assert.equal(seenA.some((f) => f.type === 'event' && f.sessionKey === skB), false, 'skB event leaked into skA SSE');

  const seenB = [];
  const hitB = await sseB.nextFrameMatching((frame) => {
    seenB.push(frame);
    return frame.type === 'event' && frame.event?.data?.content?.includes('msg-only-for-B');
  });
  assert.equal(hitB.sessionKey, skB);
  assert.equal(seenB.some((f) => f.type === 'event' && f.sessionKey === skA), false, 'skA event leaked into skB SSE');

  // Retry acknowledges admission only. Rejection must survive both RPC hops, not report success.
  const retried = await host.pc('retryMinion', { sessionKey: skB, targetId: 'leader' });
  assert.deepEqual(retried, { ok: true, minionId: 'root', runId: 'shared-run', workspaceKey: wsBKey, sessionKey: skB });
  await assert.rejects(host.pc('retryMinion', { sessionKey: skB, targetId: 'fail-boom' }), /boom-in-repo-two/);
  const rejected = await mobile.rpc('retryMinion', { sessionKey: skB, targetId: 'fail-boom' });
  assert.notEqual(rejected.status, 200);
  assert.doesNotMatch(JSON.stringify(rejected.body), /boom-in-repo-two/);

  // Answer admission rejects stale requests but does not wait for model completion.
  await assert.rejects(host.pc('replyQuestion', { sessionKey: skB, answer: 'reject-answer' }), /answer-rejected-repo-two/);
  const admitted = await host.pc('replyQuestion', { sessionKey: skB, answer: 'accepted-answer' });
  assert.deepEqual(admitted, { ok: true, runId: 'shared-run', workspaceKey: wsBKey, sessionKey: skB });

  // Failure after continuation acceptance still travels as a scoped, redacted bridge_error.
  assert.equal((await mobile.rpc('continueRun', { sessionKey: skB, followUp: 'fail-after-acceptance' })).status, 200);
  const errB = await sseB.nextFrameMatching((frame) => frame.type === 'bridge_error');
  assert.equal(errB.sessionKey, skB);
  assert.equal(errB.runId, 'shared-run');
  assert.doesNotMatch(errB.error, /boom-in-repo-two/);
  assert.ok(typeof errB.error === 'string' && errB.error.length > 0);
  // Emit a subsequent marker event on skA and verify sseA receives it without seeing skB's bridge_error
  assert.equal((await mobile.rpc('sendFromUser', { sessionKey: skA, content: 'marker-after-b-err' })).status, 200);
  await sseA.nextFrameMatching((frame) => {
    seenA.push(frame);
    return frame.type === 'event' && frame.event?.data?.content?.includes('marker-after-b-err');
  });
  assert.equal(seenA.some((f) => f.type === 'bridge_error' && f.sessionKey === skB), false);

  // 4. Artifact allowlist & workspace file reads/diffs are strictly isolated by sessionKey
  const readCommonA = await mobile.rpc('readWorkspaceFile', { sessionKey: skA, path: 'common.txt' });
  assert.equal(readCommonA.status, 200);

  const readCommonB = await mobile.rpc('readWorkspaceFile', { sessionKey: skB, path: 'common.txt' });
  assert.equal(readCommonB.status, 200);
  assert.equal(readCommonB.body.result.content, 'COMMON_FROM_REPO_TWO');

  const diffCommonB = await mobile.rpc('getFileDiff', { sessionKey: skB, path: 'common.txt' });
  assert.equal(diffCommonB.status, 200);
  assert.equal(diffCommonB.body.result.path, 'common.txt');
  assert.match(diffCommonB.body.result.lines.join('\n'), /COMMON_FROM_REPO_TWO/);

  // Cross-workspace artifact read must be denied (only-b.txt is NOT in skA's allowlist, only-a.txt NOT in skB's)
  assert.notEqual((await mobile.rpc('readWorkspaceFile', { sessionKey: skA, path: 'only-b.txt' })).status, 200);
  assert.notEqual((await mobile.rpc('readWorkspaceFile', { sessionKey: skB, path: 'only-a.txt' })).status, 200);

  // 5. stop on skA must NOT stop skB
  assert.equal((await mobile.rpc('stop', { sessionKey: skA })).status, 200);
  const snapAAfterStop = await mobile.getJson(`/v1/runs/${encodeURIComponent(skA)}/snapshot`);
  const snapBAfterStop = await mobile.getJson(`/v1/runs/${encodeURIComponent(skB)}/snapshot`);
  assert.equal(snapAAfterStop.body.state.status, 'stopped');
  assert.equal(snapAAfterStop.body.running, false);
  assert.equal(snapBAfterStop.body.state.status, 'running');
  assert.equal(snapBAfterStop.body.running, true);

  // 6. deleteRun on skA deletes ONLY wsA's shared-run; wsB's shared-run remains intact
  const delA = await mobile.rpc('deleteRun', { sessionKey: skA });
  assert.equal(delA.status, 200);
  assert.equal(delA.body.result.ok, true);
  assert.equal(delA.body.result.sessionKey, skA);

  const runsAfterDel = await mobile.getJson('/v1/runs');
  assert.equal(runsAfterDel.status, 200);
  assert.deepEqual(runsAfterDel.body.recentRuns.map((r) => r.sessionKey), [skB]);

  const snapBStillThere = await mobile.getJson(`/v1/runs/${encodeURIComponent(skB)}/snapshot`);
  assert.equal(snapBStillThere.status, 200);
  assert.equal(snapBStillThere.body.state.members[0].name, 'root-two');

  // Verify sseA never received skB's bridge_error even before delete
  assert.equal(seenA.some((f) => f.type === 'bridge_error' && f.sessionKey === skB), false);

  await host.pc('stopLan');
});

// ---------------------------------------------------------------------------
// Scenario 5: LAN security boundaries
// ---------------------------------------------------------------------------
test('Scenario 5: LAN security rejects path overrides, forged/unregistered workspaceKey & sessionKey, and never leaks absolute paths', { timeout: 25000 }, async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-mws-s5-'));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {}));
  const wsRegistered = join(scratch, 'safe-registered');
  const wsSecretUnregistered = join(scratch, 'unregistered-secret');
  await seedWorkspace(wsRegistered, {
    label: 'safe',
    runs: [{ runId: 'run-safe', goal: 'Safe run', status: 'completed', updatedAt: '2026-02-05T10:00:00Z' }],
    states: { 'run-safe': { runId: 'run-safe', goal: 'Safe run', status: 'completed', minions: [{ id: 'root', name: 'root', status: 'done' }] } },
    events: { 'run-safe': [{ type: 'runtime.start', runId: 'run-safe', seq: 1, minionId: 'root', timestamp: '2026-02-05T10:00:00Z', data: { goal: 'Safe run' } }] },
  });
  await seedWorkspace(wsSecretUnregistered, {
    label: 'unregistered',
    runs: [{ runId: 'run-hidden', goal: 'Top secret', status: 'completed', updatedAt: '2026-02-05T10:00:00Z' }],
  });
  await writeFile(join(wsSecretUnregistered, 'secret.txt'), 'NEVER_READ_THIS');

  const sdk = await createMockSdk(scratch);
  const host = await startHost(t, wsRegistered, sdk);
  const mobile = await pairMobile(host.pc);

  // 1. Forbidden path override parameters on all LAN RPCs -> HTTP 400
  for (const forbiddenKey of ['workspace', 'workspaces', 'runDir', 'outputPath', 'directory']) {
    const res = await mobile.rpc('listRecentRuns', { [forbiddenKey]: wsSecretUnregistered });
    assert.equal(res.status, 400, `Expected 400 for forbidden param "${forbiddenKey}", got ${res.status}`);
  }
  assert.equal((await mobile.rpc('startGoal', { goal: 'x', workspace: wsSecretUnregistered })).status, 400);
  assert.equal((await mobile.rpc('getRunSnapshot', { runId: 'run-hidden', runDir: join(wsSecretUnregistered, '.clawminions/runs/run-hidden') })).status, 400);
  assert.equal((await mobile.rpc('readWorkspaceFile', { path: 'secret.txt', directory: wsSecretUnregistered })).status, 400);

  // 2. Desktop-only workspace management RPCs are forbidden over LAN -> HTTP 403
  assert.equal((await mobile.rpc('registerWorkspaces', { workspaces: [wsSecretUnregistered] })).status, 403);
  assert.equal((await mobile.rpc('selectWorkspace', { workspace: wsSecretUnregistered })).status, 403);
  assert.equal((await mobile.rpc('unregisterWorkspace', { workspace: wsRegistered })).status, 403);

  // 3. Malformed workspaceKey / sessionKey -> HTTP 400
  assert.equal((await mobile.getJson('/v1/runs?workspaceKey=not-a-valid-key')).status, 400);
  assert.equal((await mobile.getJson('/v1/runs/run-safe/snapshot?workspaceKey=../../etc')).status, 400);
  assert.equal((await mobile.rpc('sendFromUser', { sessionKey: 'bad-session-key', content: 'hi' })).status, 400);
  assert.equal((await mobile.rpc('startGoal', { goal: 'hi', workspaceKey: 'ws_invalid' })).status, 400);
  const badStreamRes = await fetch(`${mobile.address}/v1/stream?sessionKey=invalid-format`, {
    headers: { Authorization: `Bearer ${mobile.token}` },
  });
  assert.equal(badStreamRes.status, 400);

  // 4. Syntactically valid but UNREGISTERED / forged workspaceKey & sessionKey -> HTTP 404
  const forgedWsKey = 'ws_0123456789abcdef';
  const forgedSessionKey = `${forgedWsKey}__run-hidden`;
  assert.equal((await mobile.getJson(`/v1/runs?workspaceKey=${forgedWsKey}`)).status, 404);
  assert.equal((await mobile.getJson(`/v1/runs/${forgedSessionKey}/snapshot`)).status, 404);
  assert.equal((await mobile.rpc('listRecentRuns', { workspaceKey: forgedWsKey })).status, 404);
  assert.equal((await mobile.rpc('listModelProfiles', { workspaceKey: forgedWsKey })).status, 404);
  assert.equal((await mobile.rpc('updateLimitsConfig', { workspaceKey: '', patch: {} })).status, 400);
  assert.equal((await mobile.rpc('startGoal', { goal: 'forged', workspaceKey: forgedWsKey })).status, 404);
  assert.equal((await mobile.rpc('sendFromUser', { sessionKey: forgedSessionKey, content: 'hi' })).status, 404);
  assert.equal((await mobile.rpc('deleteRun', { sessionKey: forgedSessionKey })).status, 404);
  assert.equal((await mobile.rpc('readWorkspaceFile', { sessionKey: forgedSessionKey, path: 'secret.txt' })).status, 404);

  // 5. Verify no raw filesystem paths leak in /v1/runs, /v1/snapshot, or run snapshot
  const runsPayload = await mobile.getJson('/v1/runs');
  const legacySnap = await mobile.getJson('/v1/snapshot');
  const skSafe = `${host.readyFrame.payload.workspaceKey}__run-safe`;
  const runSnap = await mobile.getJson(`/v1/runs/${encodeURIComponent(skSafe)}/snapshot`);
  assert.equal(runsPayload.status, 200);
  assert.equal(legacySnap.status, 200);
  assert.equal(runSnap.status, 200);

  const combined = JSON.stringify({ runs: runsPayload.body, legacySnap: legacySnap.body, runSnap: runSnap.body });
  assert.equal(combined.includes(wsRegistered), false, 'Registered workspace absolute path leaked over LAN');
  assert.equal(combined.includes(scratch), false, 'Scratch temp path leaked over LAN');
  assert.doesNotMatch(combined, /\.clawminions[\\/]+runs/);

  await host.pc('stopLan');
});
