import assert from 'node:assert/strict';
import fs, { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildRunSummaryFromState, pruneOldRuns, upsertRunIndexEntry } from '../../src/config/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import { openBackend } from '../../src/backend/index.js';
import { RuntimeBridgeController, type RuntimeBridgeControllerOptions } from '../../src/backend/runtime-bridge.js';
import { createRunSession, type RunSessionInitHost } from '../../src/backend/session-factory.js';
import { SessionManager } from '../../src/backend/session-manager.js';
import type { LiveSession } from '../../src/backend/session-types.js';

function gate() {
  let open!: () => void;
  const ready = new Promise<void>(resolve => { open = resolve; });
  return { ready, open };
}

function stub(runId: string, directory: string): LiveSession {
  return {
    runId, stateDirectory: directory, latestPersistedState: { runId, status: 'completed' },
    runtime: { stop() {} }, telemetry: { flush: async () => {} },
    eventBuffer: [], running: false, finalStatus: 'completed', nextEventSeq: 0,
  } as unknown as LiveSession;
}

test('removal joins a reservation and its late drive, drains telemetry and releases exactly once', async () => {
  const manager = new SessionManager();
  const session = stub('reserved', join(tmpdir(), 'reserved'));
  const accepting = gate();
  const drive = gate();
  const flushing = gate();
  const order: string[] = [];
  session.runtime.stop = () => { order.push('stop'); };
  session.telemetry.flush = async () => { order.push('flush'); await flushing.ready; };
  session.releaseExtensions = () => { order.push('release'); };
  manager.register(session);
  const acceptance = manager.withReservation(session, async () => {
    await accepting.ready;
    session.activeTurn = drive.ready.then(() => { order.push('drive'); return {} as never; });
  });
  const first = manager.stopAndRemove(session.runId);
  const second = manager.stopAndRemove(session.stateDirectory);
  await assert.rejects(manager.withReservation(session, async () => {}), /clos/);
  assert.deepEqual(order, ['stop']);
  accepting.open();
  await acceptance;
  assert.equal(order.includes('flush'), false);
  drive.open();
  await session.activeTurn;
  assert.equal(order.includes('release'), false);
  flushing.open();
  assert.deepEqual(await Promise.all([first, second]), [session, session]);
  assert.deepEqual(order, ['stop', 'stop', 'drive', 'flush', 'release']);
  assert.equal(manager.size, 0);
  await assert.rejects(manager.withReservation(session, async () => {}), /clos/);
});

test('eviction protects a flushing directory and cold reads cannot overtake the last write', async () => {
  const manager = new SessionManager({ maxWarmSessions: 1 });
  const session = stub('cold', join(tmpdir(), 'cold'));
  const flushing = gate();
  let released = false;
  session.telemetry.flush = () => flushing.ready;
  session.releaseExtensions = () => { released = true; };
  manager.register(session);
  manager.register(stub('next', join(tmpdir(), 'next')));
  assert.equal(manager.has(session.runId), false);
  assert.deepEqual(manager.getFlushingDirectories(), [session.stateDirectory]);
  let resumed = false;
  const load = manager.withLoadHistory(join(session.stateDirectory, 'state.json'), async () => { resumed = true; });
  const shutdown = manager.stopAll();
  await Promise.resolve();
  assert.equal(released || resumed, false);
  flushing.open();
  await Promise.all([load, shutdown]);
  assert.equal(released && resumed, true);
  assert.deepEqual(manager.getFlushingDirectories(), []);
});

test('failed tool setup and invalid hydration leave latest, index and existing runs intact', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-init-fail-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const clawDirectory = join(workspace, '.clawminions');
  const prior = join(clawDirectory, 'runs', '0001');
  const broken = join(clawDirectory, 'runs', '0002');
  await mkdir(prior, { recursive: true });
  await mkdir(broken);
  const latest = JSON.stringify({ runId: '0001', directory: prior });
  const marker = join(prior, 'state.json');
  await writeFile(marker, 'untouched');
  await writeFile(join(clawDirectory, 'latest.json'), latest);
  await writeFile(join(clawDirectory, 'runs-index.json'), '[]');
  const host = {
    workspace, clawDirectory, config: {}, modelConfigs: {}, activeLimitsConfig: {}, runsMaxCount: 1,
    createObserver: () => () => {}, getPromptSkillCatalog: () => [],
    pluginRegistry: { buildRunner: (runner: unknown) => runner },
    buildTools: () => { throw new Error('tool setup failed'); },
  } as unknown as RunSessionInitHost;
  await assert.rejects(createRunSession(host), /tool setup failed/);
  host.buildTools = () => ({ capabilities: [], initialGrants: [] });
  await assert.rejects(createRunSession(host, { runId: '0002' }, '0002', { runId: '0002', directory: broken }), /Invalid persisted/);
  assert.equal(await readFile(join(clawDirectory, 'latest.json'), 'utf8'), latest);
  assert.equal(await readFile(join(clawDirectory, 'runs-index.json'), 'utf8'), '[]');
  assert.equal(await readFile(marker, 'utf8'), 'untouched');
});

function bridge(workspace: string, initRunSession: RuntimeBridgeControllerOptions['initRunSession']) {
  return new RuntimeBridgeController({
    workspace, clawDirectory: join(workspace, '.clawminions'), sessionManager: new SessionManager(),
    bufferInitialEvents: false, initRunSession,
    resources: { config: {}, activeLimitsConfig: {}, onModelsChange() {}, modelConfigs: {} } as unknown as RuntimeBridgeControllerOptions['resources'],
  });
}

test('prepare aliases share one writer; deferred focus and hydration pin cold history', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-hydrating-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const directory = join(workspace, '.clawminions', 'runs', 'old');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'state.json'), JSON.stringify({ runId: 'old', status: 'completed' }));
  const restoring = gate();
  const started = gate();
  let calls = 0;
  const controller = bridge(workspace, async () => {
    calls++;
    started.open();
    await restoring.ready;
    return stub('old', directory);
  });
  await controller.bridge.switchSessionToRun!('old');
  assert.ok(controller.getProtectedRunDirectories().includes(directory));
  controller.syncFocusedPointers();
  const prepared = [controller.prepareInitialRun('old'), controller.prepareInitialRun(directory),
    controller.prepareInitialRun(join(directory, 'state.json'))];
  await started.ready;
  assert.ok(controller.getProtectedRunDirectories().includes(directory));
  restoring.open();
  await Promise.all(prepared);
  assert.equal(calls, 1);
  assert.equal(controller.activeSession?.runId, 'old');
});

test('stopSession waits for hydration and does not clear a focus changed during flush', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-stop-focus-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const directory = join(workspace, '.clawminions', 'runs', 'old');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'state.json'), JSON.stringify({ runId: 'old', status: 'completed' }));
  const restoring = gate();
  const started = gate();
  const flushing = gate();
  const flushStarted = gate();
  const session = stub('old', directory);
  session.telemetry.flush = async () => { flushStarted.open(); await flushing.ready; };
  const controller = bridge(workspace, async () => { started.open(); await restoring.ready; return session; });
  await controller.bridge.switchSessionToRun!('old');
  const preparing = assert.rejects(controller.prepareInitialRun(directory), /clos/);
  await started.ready;
  const stopping = controller.bridge.stopSession!('old');
  restoring.open();
  await flushStarted.ready;
  const other = stub('new', join(workspace, 'new'));
  controller.handleSessionCreated(other, false);
  await assert.rejects(controller.prepareInitialRun('old'), /clos/);
  flushing.open();
  await preparing;
  assert.equal(await stopping, false);
  assert.equal(controller.activeSession, other);
});

test('live stop never clears a different live session focused during persistence', async () => {
  const workspace = tmpdir();
  const controller = bridge(workspace, async () => { throw new Error('unexpected init'); });
  const previous = stub('previous', join(workspace, 'previous'));
  const next = stub('next', join(workspace, 'next'));
  const flush = gate();
  previous.telemetry.flush = () => flush.ready;
  controller.handleSessionCreated(previous, false);
  const stopping = controller.bridge.stopSession!(previous.runId);
  controller.handleSessionCreated(next, false);
  flush.open();
  assert.equal(await stopping, false);
  assert.equal(controller.activeSession, next);
});

test('a missing prompt cannot replace latest or prune the last recoverable run', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-prompt-fail-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const configPath = join(workspace, 'config.json');
  await writeFile(configPath, JSON.stringify({
    defaultModel: 'main', models: { main: { model: 'fixture', baseUrl: 'http://127.0.0.1:9/v1' } },
    runsMaxCount: 1, promptFile: join(workspace, 'missing-prompt.txt'),
  }));
  const directory = join(workspace, '.clawminions', 'runs', '0001');
  const latest = join(workspace, '.clawminions', 'latest.json');
  const prior = JSON.stringify({ runId: '0001', directory });
  await mkdir(directory, { recursive: true });
  await writeFile(latest, prior);
  await writeFile(join(directory, 'state.json'), 'untouched');
  const backend = await openBackend({ workspace, configPath });
  try {
    await assert.rejects(backend.submitGoal('first'), /missing-prompt\.txt/);
    const prepared = await backend.prepareInitialRun();
    await assert.rejects(prepared.submit('second'), /missing-prompt\.txt/);
  } finally {
    await backend.close();
  }
  assert.equal(await readFile(latest, 'utf8'), prior);
  assert.equal(await readFile(join(directory, 'state.json'), 'utf8'), 'untouched');
});

const root = { id: 'minion-0', name: 'root', model: 'fixture', instructions: 'fixture', status: 'idle', history: [], capabilities: [] };

test('non-turn state writes drain before flush and cold loads do not block their publication', { timeout: 5000 }, async () => {
  for (const action of ['evict', 'remove', 'shutdown']) {
    const manager = new SessionManager({ maxWarmSessions: 0 });
    const session = stub(action, join(tmpdir(), action));
    const order: string[] = [];
    const writing = gate();
    const commit = gate();
    session.runtime = Runtime.hydrate({ status: 'completed', rootId: root.id, minions: [root] }, {
      workspace: '.', capabilities: [], runner: { async run() { return {}; } },
      async persistState() {
        writing.open();
        await commit.ready;
        await manager.withHistory(async () => { order.push('state'); });
      },
    });
    session.telemetry.flush = async () => { order.push('flush'); };
    manager.register(session);
    session.runtime.updateConfig({ limits: { maxTurns: 12 } });
    await writing.ready;
    if (action === 'evict') manager.evictWarmSessions();
    const closing = action === 'remove' ? manager.stopAndRemove(action) : manager.stopAll();
    const reading = action === 'evict' ? manager.withLoadHistory(action, async () => { order.push('load'); }) : undefined;
    commit.open();
    await Promise.all([closing, reading]);
    assert.deepEqual(order, action === 'evict' ? ['state', 'flush', 'load'] : ['state', 'flush'], action);
  }
});

test('shutdown and stopSession abort idle manual compaction without consuming a pending question', { timeout: 5000 }, async () => {
  for (const action of ['shutdown', 'remove']) {
    const controller = bridge(tmpdir(), async () => { throw new Error('unexpected init'); });
    const session = stub(action, join(tmpdir(), action));
    const started = gate();
    const snapshot = { status: 'waiting', question: 'next?', askingActor: root.id, rootId: root.id, minions: [root] };
    session.latestPersistedState = snapshot;
    session.pendingHydratedWaiting = true;
    session.runtime = Runtime.hydrate(snapshot, {
      workspace: '.', capabilities: [], runner: {
        async run() { throw new Error('unexpected wake'); },
        async compact({ signal }) {
          started.open();
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
          return { applied: false, compact: null };
        },
      },
      persistState: state => { session.latestPersistedState = state; },
    });
    controller.handleSessionCreated(session, false);
    const compact = controller.bridge.compactMinion!(root.id);
    await started.ready;
    if (action === 'shutdown') await controller.shutdown('closing');
    else await controller.bridge.stopSession!(action);
    assert.equal((await compact).reason, 'interrupted');
    assert.equal(session.latestPersistedState?.status, 'waiting');
    assert.equal(session.latestPersistedState?.question, 'next?');
  }
});

test('GC reports and deindexes successful removals only', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-gc-locked-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const root = join(workspace, '.clawminions', 'runs');
  for (const runId of ['1-old', '2-locked', '3-live']) {
    const directory = join(root, runId);
    await mkdir(directory, { recursive: true });
    await upsertRunIndexEntry(workspace, buildRunSummaryFromState({ runId, directory }));
  }
  const original = fs.rm;
  const mock = t.mock.method(fs, 'rm', async (path: string, options: Parameters<typeof fs.rm>[1]) => {
    if (path === join(root, '2-locked')) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return original(path, options);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await pruneOldRuns(workspace, { maxRuns: 1 }), ['1-old']);
    const index = await readFile(join(workspace, '.clawminions', 'runs-index.json'), 'utf8');
    assert.match(index, /2-locked/);
    assert.doesNotMatch(index, /1-old/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
