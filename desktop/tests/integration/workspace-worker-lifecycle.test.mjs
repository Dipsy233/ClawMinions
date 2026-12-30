import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const workerPath = fileURLToPath(new URL('../../bridge/workspaces/workspace-worker.mjs', import.meta.url));
const listeners = ['event', 'state', 'active-runs', 'resources'];

async function startWorker(t, { failSnapshot = false, mainOnly = false } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-worker-lifecycle-'));
  const sdkPath = join(workspace, 'sdk.mjs');
  const recordPath = join(workspace, 'lifecycle.ndjson');
  const source = mainOnly
    ? `export async function main() { throw new Error('CLI main must not be called'); }\n`
    : `import { appendFileSync } from 'node:fs';
const record = (value) => appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify(value) + '\\n');
export async function openBackend(options) {
  record({ type: 'open', options });
  let emitEvent;
  let emitResources;
  let resources = { status: 'pending' };
  const subscribe = (kind) => {
    record({ type: 'subscribe', kind });
    return () => record({ type: 'unsubscribe', kind });
  };
  const forbidden = (name) => () => {
    record({ type: 'unexpected', name });
    throw new Error('standby must not call ' + name);
  };
  const bridge = {
    workspace: options.workspace,
    runDir: '',
    models: {},
    onRunEvent(callback) {
      emitEvent = callback;
      const unsubscribe = subscribe('event');
      callback({ type: 'fixture.initial', runId: 'fixture', seq: 1, data: {} });
      return unsubscribe;
    },
    onEvent: forbidden('onEvent fallback'),
    onRunState: () => subscribe('state'),
    onState: forbidden('onState fallback'),
    onActiveRunsChange: () => subscribe('active-runs'),
    onResourcesChange(callback) {
      emitResources = callback;
      return subscribe('resources');
    },
    listRecentRuns: async () => {
      record({ type: 'snapshot' });
      return [];
    },
    listActiveRunIds: () => [],
    listModelProfiles() {
      if (${JSON.stringify(failSnapshot)}) throw new Error('fixture snapshot failed');
      return [];
    },
    getResourceStatus: () => resources,
    getRunEventsSince() {
      record({ type: 'rpc' });
      emitEvent({ type: 'fixture.live', runId: 'fixture', seq: 2, data: {} });
      resources = { status: 'ready' };
      emitResources(resources);
      return [];
    },
    prepare: forbidden('bridge.prepare'),
    submit: forbidden('bridge.submit'),
  };
  return {
    bridge,
    prepareInitialRun: forbidden('backend.prepareInitialRun'),
    submitGoal: forbidden('backend.submitGoal'),
    submitContinuation: forbidden('backend.submitContinuation'),
    get pluginHost() { return forbidden('backend.pluginHost')(); },
    close: async (reason) => { record({ type: 'close', reason }); },
  };
}
`;
  await writeFile(sdkPath, source);
  const child = spawn(process.execPath, [workerPath, '--workspace', workspace, '--cli-entry', sdkPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  let exitInfo;
  const exited = new Promise((resolve) => {
    child.once('error', (error) => { exitInfo = { error }; resolve(exitInfo); });
    child.once('close', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo); });
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const frames = [];
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => { frames.push(JSON.parse(line)); });
  t.after(async () => {
    if (!exitInfo) child.kill();
    await exited;
    lines.close();
    await rm(workspace, { recursive: true, force: true });
  });
  return {
    workspace,
    child,
    frames,
    exited,
    stderr: () => stderr,
    async records() {
      const text = await readFile(recordPath, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
    async waitForFrame(predicate) {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const frame = frames.find(predicate);
        if (frame) return frame;
        if (exitInfo) throw new Error('Worker exited before expected frame: ' + stderr);
        await delay(10);
      }
      throw new Error('Timed out waiting for Worker frame: ' + stderr);
    },
  };
}

async function assertNormalLifecycle(t, shutdown) {
  const worker = await startWorker(t);
  const ready = await worker.waitForFrame((frame) => frame.type === 'ready');
  assert.equal(ready.payload.workspace, worker.workspace);
  assert.equal(ready.payload.runDir, '');
  assert.deepEqual(ready.payload.runningRunIds, []);
  assert.deepEqual(ready.payload.resources, { status: 'pending' });
  assert.equal(worker.frames[0].type, 'event');
  assert.equal(worker.frames[0].event.type, 'fixture.initial');

  const beforeRpc = await worker.records();
  assert.deepEqual(beforeRpc[0], {
    type: 'open',
    options: {
      workspace: worker.workspace,
      deferPreflight: true,
      deferMcp: true,
      bufferInitialEvents: true,
    },
  });
  assert.deepEqual(beforeRpc.filter((entry) => entry.type === 'subscribe').map((entry) => entry.kind), listeners);
  const snapshotIndex = beforeRpc.findIndex((entry) => entry.type === 'snapshot');
  assert.ok(snapshotIndex > 0);
  assert.ok(beforeRpc.every((entry, index) => entry.type !== 'subscribe' || index < snapshotIndex));
  assert.equal(beforeRpc.some((entry) => entry.type === 'unexpected' || entry.type === 'close'), false);

  worker.child.stdin.write(JSON.stringify({
    id: 'first-rpc',
    method: 'getRunEventsSince',
    params: { runId: 'fixture', sinceSeq: 1 },
  }) + '\n');
  const response = await worker.waitForFrame((frame) => frame.type === 'response' && frame.id === 'first-rpc');
  assert.equal(response.ok, true);
  assert.deepEqual(response.result, { delta: [] });
  const resources = await worker.waitForFrame((frame) => frame.type === 'models_updated');
  assert.deepEqual(resources.resources, { status: 'ready' });
  assert.ok(worker.frames.indexOf(resources) > worker.frames.indexOf(ready));
  assert.equal(worker.frames.filter((frame) => frame.type === 'event' && frame.event.type === 'fixture.initial').length, 1);
  assert.equal(worker.frames.filter((frame) => frame.type === 'event' && frame.event.type === 'fixture.live').length, 1);

  if (shutdown === 'rpc') {
    worker.child.stdin.write(JSON.stringify({ id: 'shutdown', method: 'shutdown' }) + '\n');
    const stopped = await worker.waitForFrame((frame) => frame.type === 'response' && frame.id === 'shutdown');
    assert.equal(stopped.ok, true);
  } else {
    worker.child.stdin.end();
  }
  const exit = await worker.exited;
  assert.equal(exit.code, 0, worker.stderr());
  const records = await worker.records();
  assert.deepEqual(records.filter((entry) => entry.type === 'close').map((entry) => entry.reason), [
    'Interrupted by user',
    'CLI shutdown',
  ]);
  assert.deepEqual(records.filter((entry) => entry.type === 'unsubscribe').map((entry) => entry.kind), listeners);
  const firstCloseIndex = records.findIndex((entry) => entry.type === 'close');
  assert.ok(records.every((entry, index) => entry.type !== 'unsubscribe' || index < firstCloseIndex));
  const rpcIndex = records.findIndex((entry) => entry.type === 'rpc');
  assert.ok(rpcIndex > snapshotIndex);
  assert.ok(records.every((entry, index) => entry.type !== 'subscribe' || index < rpcIndex));
  assert.equal(records.some((entry) => entry.type === 'unexpected'), false);
  assert.equal(worker.frames.some((frame) => frame.type === 'bridge_error'), false);
}

test('Worker stays in standby, forwards subscription-initial/resources events, and closes on stdin EOF', { timeout: 10000 }, async (t) => {
  await assertNormalLifecycle(t, 'eof');
});

test('Worker shutdown RPC acknowledges and completes both backend close phases', { timeout: 10000 }, async (t) => {
  await assertNormalLifecycle(t, 'rpc');
});

test('Worker ready snapshot failure still closes backend in finally and exits fatally', { timeout: 10000 }, async (t) => {
  const worker = await startWorker(t, { failSnapshot: true });
  const exit = await worker.exited;
  assert.equal(exit.code, 1);
  const fatal = worker.frames.find((frame) => frame.type === 'bridge_error' && frame.fatal);
  assert.match(fatal?.error ?? '', /fixture snapshot failed/);
  assert.equal(worker.frames.some((frame) => frame.type === 'ready'), false);
  const records = await worker.records();
  assert.deepEqual(records.filter((entry) => entry.type === 'subscribe').map((entry) => entry.kind), listeners);
  assert.deepEqual(records.filter((entry) => entry.type === 'close').map((entry) => entry.reason), ['CLI shutdown']);
});

test('Worker rejects a CLI-only SDK instead of calling main', { timeout: 10000 }, async (t) => {
  const worker = await startWorker(t, { mainOnly: true });
  const exit = await worker.exited;
  assert.equal(exit.code, 1);
  const fatal = worker.frames.find((frame) => frame.type === 'bridge_error' && frame.fatal);
  assert.match(fatal?.error ?? '', /must export openBackend/);
  assert.equal(worker.frames.some((frame) => frame.type === 'ready'), false);
  assert.doesNotMatch(worker.stderr(), /CLI main must not be called/);
});
