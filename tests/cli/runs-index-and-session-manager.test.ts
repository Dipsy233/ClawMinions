import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deleteModelProfileFile,
  readModelProfileRaw,
  saveModelProfileFile,
} from '../../src/config/index.js';
import {
  buildRunSummaryFromState,
  exportRunArchive,
  inspectRunDirectory,
  listRecentRuns,
  rebuildRunsIndex,
  removeRunIndexEntry,
  upsertRunIndexEntry,
} from '../../src/runs/index.js';
import {
  workspaceRunsIndexFile,
} from '../../src/workspace/index.js';
import { SessionManager, type LiveSession } from '../../src/backend/sessions/index.js';
import { initialView, reduce } from '../../src/presentation/view/index.js';

test('run index and archive preserve cumulative tokens and never reuse an earlier continuation preview', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-run-metadata-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const runId = 'run-continuation';
  const directory = join(workspace, '.clawminions', 'runs', runId);
  await mkdir(directory, { recursive: true });
  const state = { status: 'waiting', usage: { totalTokens: 20 }, output: ' ', question: 'Which\n file?' };
  const summary = { usage: { totalTokens: 30 }, cumulativeUsage: { totalTokens: 130 } };
  await writeFile(join(directory, 'state.json'), JSON.stringify(state));
  await writeFile(join(directory, 'summary.json'), JSON.stringify(summary));
  const legacy = await inspectRunDirectory(directory, runId);
  assert.ok(legacy);
  const archive = await exportRunArchive({ workspace, runId });
  const current = buildRunSummaryFromState({ directory, runId, state, totalTokens: 130 });
  for (const item of [legacy, current, archive.meta]) {
    assert.equal(item.totalTokens, 130);
    assert.equal(item.lastPreview, 'Which file?');
  }
  await upsertRunIndexEntry(workspace, current);
  await upsertRunIndexEntry(workspace, buildRunSummaryFromState({ directory, runId, state: { usage: { totalTokens: 5 } } }));
  const [latest] = await listRecentRuns(workspace);
  assert.equal(latest?.totalTokens, 130);
  assert.equal(latest?.lastPreview, undefined);
});

function makeStubSession(runId: string, dir: string, opts: { running?: boolean; status?: string; pendingHydratedWaiting?: boolean } = {}): LiveSession {
  let flushed = false;
  return {
    runId,
    stateDirectory: dir,
    runLogPath: join(dir, 'run.log'),
    telemetry: {
      flush: async () => { flushed = true; },
      finish: () => ({} as never),
      setPrices: () => {},
      emit: () => {},
      persistState: () => {},
      persistStateAsync: async () => {},
      summary: () => ({} as never),
    } as unknown as LiveSession['telemetry'],
    runtime: {
      stop: () => {},
      list: () => [],
      updateConfig: () => {},
    } as unknown as LiveSession['runtime'],
    runner: {} as LiveSession['runner'],
    initialGrants: [],
    latestPersistedState: { runId, status: opts.status ?? 'completed' },
    pendingHydratedWaiting: Boolean(opts.pendingHydratedWaiting),
    finalStatus: opts.status ?? 'completed',
    running: Boolean(opts.running),
    nextEventSeq: 0,
    eventBuffer: [],
    // Expose flushed check via symbol-free property if needed
    get _flushed() { return flushed; },
  } as unknown as LiveSession;
}

test('runs-index.json: creates, bumps resumed run to top by updatedAt, rebuilds on corruption, and supports pagination + query', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-wave3-index-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const runsRoot = join(workspace, '.clawminions', 'runs');
  const dirA = join(runsRoot, '2026-01-01T00-00-00-000Z-aaa111');
  const dirB = join(runsRoot, '2026-01-02T00-00-00-000Z-bbb222');
  const dirC = join(runsRoot, '2026-01-03T00-00-00-000Z-ccc333');
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });
  await mkdir(dirC, { recursive: true });

  // Run A uses tiny meta.json (new format)
  await writeFile(join(dirA, 'meta.json'), JSON.stringify({
    runId: '2026-01-01T00-00-00-000Z-aaa111',
    goal: 'Refactor authentication middleware',
    status: 'completed',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T01:00:00.000Z',
    totalTokens: 1200,
    minionCount: 2,
    lastPreview: 'JWT verification updated',
  }), 'utf8');

  // Run B is legacy (only state.json + summary.json, no meta.json)
  await writeFile(join(dirB, 'state.json'), JSON.stringify({
    runId: '2026-01-02T00-00-00-000Z-bbb222',
    status: 'completed',
    goal: 'Build dashboard charts',
    minions: [{ id: 'minion-0' }],
    output: 'Charts rendered cleanly',
  }), 'utf8');
  await writeFile(join(dirB, 'summary.json'), JSON.stringify({
    usage: { inputTokens: 300, outputTokens: 100, totalTokens: 400 },
  }), 'utf8');

  // Run C uses meta.json with newer updatedAt
  await writeFile(join(dirC, 'meta.json'), JSON.stringify({
    runId: '2026-01-03T00-00-00-000Z-ccc333',
    goal: 'Fix SQL query timeout',
    status: 'stopped',
    createdAt: '2026-01-03T00:00:00.000Z',
    updatedAt: '2026-01-03T02:00:00.000Z',
    totalTokens: 900,
    minionCount: 3,
  }), 'utf8');

  // Initial list rebuilds runs-index.json cleanly
  const initial = await listRecentRuns(workspace);
  assert.equal(initial.length, 3);
  assert.ok(existsSync(workspaceRunsIndexFile(workspace)), 'runs-index.json must be created');
  // Legacy run B has current mtime (today), so B > C > A initially
  assert.equal(initial.find(r => r.runId.endsWith('aaa111'))?.totalTokens, 1200);
  assert.equal(initial.find(r => r.runId.endsWith('bbb222'))?.totalTokens, 400);

  // Resume old run A -> upserting with latest updatedAt floats run A to the very top!
  await upsertRunIndexEntry(workspace, {
    runId: '2026-01-01T00-00-00-000Z-aaa111',
    directory: dirA,
    status: 'completed',
    goal: 'Refactor authentication middleware',
    updatedAt: '2099-05-01T12:00:00.000Z',
    totalTokens: 5500,
    minions: 3,
    lastPreview: 'Added OAuth PKCE flow',
  });
  const afterResume = await listRecentRuns(workspace, { limit: 10 });
  assert.equal(afterResume[0]?.runId, '2026-01-01T00-00-00-000Z-aaa111', 'resumed old run must float to top by updatedAt');
  assert.equal(afterResume[0]?.totalTokens, 5500);

  // Pagination & query search (matches goal or lastPreview)
  const page2 = await listRecentRuns(workspace, { limit: 1, offset: 1 });
  assert.equal(page2.length, 1);
  assert.notEqual(page2[0]?.runId, afterResume[0]?.runId);

  const searchByPreview = await listRecentRuns(workspace, { query: 'pkce' });
  assert.equal(searchByPreview.length, 1);
  assert.equal(searchByPreview[0]?.runId, '2026-01-01T00-00-00-000Z-aaa111');

  const searchByGoal = await listRecentRuns(workspace, { query: 'sql' });
  assert.equal(searchByGoal.length, 1);
  assert.equal(searchByGoal[0]?.runId, '2026-01-03T00-00-00-000Z-ccc333');

  // A moved workspace or legacy migration leaves old absolute directories in a valid index.
  const stale = { ...afterResume[0]!, directory: join(workspace, '.claw', 'runs', afterResume[0]!.runId) };
  await upsertRunIndexEntry(workspace, stale);
  assert.equal((await listRecentRuns(workspace))[0]?.directory, dirA);
  const repaired = JSON.parse(await readFile(workspaceRunsIndexFile(workspace), 'utf8'));
  assert.equal(repaired.runs[0].directory, dirA);

  // Corrupt runs-index.json -> listRecentRuns automatically rebuilds from meta.json & state.json
  await writeFile(workspaceRunsIndexFile(workspace), '{corrupt json!!!', 'utf8');
  const recovered = await listRecentRuns(workspace, 5);
  assert.equal(recovered.length, 3);
  assert.ok(recovered.some(r => r.runId.endsWith('aaa111')));
  assert.ok(recovered.some(r => r.runId.endsWith('bbb222')));
  assert.ok(recovered.some(r => r.runId.endsWith('ccc333')));

  // Remove entry explicitly
  const removed = await removeRunIndexEntry(workspace, '2026-01-03T00-00-00-000Z-ccc333');
  assert.equal(removed, true);
  await rm(dirC, { recursive: true, force: true });
  const afterDelete = await rebuildRunsIndex(workspace);
  assert.equal(afterDelete.length, 2);
});

test('runs-index reconciliation never overwrites a simultaneous status update', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-index-race-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const runsRoot = join(workspace, '.clawminions', 'runs');
  const directory = join(runsRoot, 'live');
  await mkdir(directory, { recursive: true });
  const live = buildRunSummaryFromState({ runId: 'live', directory });
  await upsertRunIndexEntry(workspace, live);
  await mkdir(join(runsRoot, 'new'));
  await writeFile(join(runsRoot, 'new', 'meta.json'), JSON.stringify({ runId: 'new' }));
  await Promise.all([
    listRecentRuns(workspace),
    upsertRunIndexEntry(workspace, { ...live, status: 'completed' }),
  ]);
  const all = await listRecentRuns(workspace);
  assert.equal(all.length, 2);
  assert.equal(all.find(item => item.runId === 'live')?.status, 'completed');
});

test('SessionManager: evicts oldest completed warm sessions via LRU while protecting running/waiting sessions and sharing CAS tracker', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-wave3-sm-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));

  let clock = 1000;
  const manager = new SessionManager({
    maxWarmSessions: 2,
    now: () => (clock += 100),
  });

  const sRunning = makeStubSession('run-running', join(workspace, 'run-running'), { running: true, status: 'running' });
  const sWaiting = makeStubSession('run-waiting', join(workspace, 'run-waiting'), { running: false, status: 'waiting' });
  const sWarm1 = makeStubSession('run-warm-1', join(workspace, 'run-warm-1'), { status: 'completed' });
  const sWarm2 = makeStubSession('run-warm-2', join(workspace, 'run-warm-2'), { status: 'stopped' });
  const sWarm3 = makeStubSession('run-warm-3', join(workspace, 'run-warm-3'), { status: 'completed' });

  manager.register(sRunning);
  manager.register(sWaiting);
  manager.register(sWarm1);
  manager.register(sWarm2);
  assert.equal(manager.size, 4);

  // Touch sWarm1 so sWarm2 becomes the oldest warm session
  manager.touch('run-warm-1');

  // Registering sWarm3 exceeds maxWarmSessions=2 -> must evict sWarm2 (oldest warm), never running/waiting/warm1/warm3
  const evicted = manager.register(sWarm3);
  assert.deepEqual(evicted, ['run-warm-2']);
  assert.equal(manager.has('run-running'), true);
  assert.equal(manager.has('run-waiting'), true);
  assert.equal(manager.has('run-warm-1'), true);
  assert.equal(manager.has('run-warm-2'), false);
  assert.equal(manager.has('run-warm-3'), true);

  // Protected directories exclude evicted run-warm-2 so runsMaxCount GC can reclaim it
  const protectedDirs = manager.getProtectedRunDirectories();
  assert.equal(protectedDirs.some(d => d.endsWith('run-warm-2')), false);
  assert.equal(protectedDirs.some(d => d.endsWith('run-running')), true);
  assert.equal(protectedDirs.some(d => d.endsWith('run-waiting')), true);

  // Cross-session shared WorkspaceTracker detects concurrent edits while isolating per-run touchedFiles
  const trackerA = manager.createTrackerForRun('run-A');
  const trackerB = manager.createTrackerForRun('run-B');
  const filePath = join(workspace, 'shared.ts');
  trackerA.recordRead(filePath, 'minion-0', 'digest-v1');
  trackerB.recordRead(filePath, 'minion-0', 'digest-v1');
  trackerA.recordWrite(filePath, 'shared.ts', 'minion-0', 'digest-v2');

  assert.throws(
    () => trackerB.assertFreshForWrite(filePath, 'shared.ts', 'minion-0', undefined, 'digest-v2'),
    /Conflict: "shared\.ts" was modified by another session \(run-A\)/,
  );
  assert.deepEqual(trackerA.touchedFiles('minion-0'), ['shared.ts']);
  assert.deepEqual(trackerB.touchedFiles('minion-0'), [], 'per-run touched files must stay isolated');
});

test('ProfileStore: validates path traversal, preserves existing apiKey when keepExistingApiKey=true, and deletes cleanly', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-wave3-profiles-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalDir = join(root, 'global');
  const projectDir = join(root, 'project');

  // Path traversal must be rejected
  await assert.rejects(
    () => saveModelProfileFile({
      globalDir,
      projectDir,
      scope: 'global',
      id: '../escape',
      raw: { defaultModel: 'fast', models: { fast: { model: 'gpt-4.1-mini' } } },
    }),
    /Invalid model profile id/,
  );

  // Save initial profile with top-level & per-alias API keys
  const saved = await saveModelProfileFile({
    globalDir,
    projectDir,
    scope: 'global',
    id: 'team-prod',
    raw: {
      name: 'Team Prod',
      defaultModel: 'lead',
      apiKey: 'sk-top-secret-123',
      models: {
        lead: { model: 'gpt-4.1', apiKey: 'sk-lead-secret-456' },
        worker: { model: 'gpt-4.1-mini' },
      },
    },
  });
  assert.equal(saved.id, 'team-prod');
  assert.ok(existsSync(saved.filePath));

  // Edit profile from LAN/UI without resending secrets (keepExistingApiKey: true)
  await saveModelProfileFile({
    globalDir,
    projectDir,
    scope: 'global',
    id: 'team-prod',
    keepExistingApiKey: true,
    raw: {
      name: 'Team Prod Updated',
      defaultModel: 'lead',
      apiKey: '',
      models: {
        lead: { model: 'gpt-4.1', maxTokens: 8192 },
        worker: { model: 'gpt-4.1-mini' },
      },
    },
  });

  const rawAfter = await readModelProfileRaw(saved.filePath);
  assert.equal(rawAfter.name, 'Team Prod Updated');
  assert.equal(rawAfter.apiKey, 'sk-top-secret-123', 'top-level apiKey must be preserved');
  assert.equal(((rawAfter.models as Record<string, Record<string, unknown>>).lead)?.apiKey, 'sk-lead-secret-456', 'per-alias apiKey must be preserved');

  // overwrite: false must reject colliding id
  await assert.rejects(
    () => saveModelProfileFile({
      globalDir,
      projectDir,
      scope: 'global',
      id: 'team-prod',
      overwrite: false,
      raw: { defaultModel: 'lead', models: { lead: { model: 'gpt-4.1' } } },
    }),
    /already exists/,
  );

  // Delete profile cleanly
  const del = await deleteModelProfileFile({ globalDir, projectDir, scope: 'global', id: 'team-prod' });
  assert.equal(del.deleted, true);
  assert.equal(existsSync(saved.filePath), false);
});

test('RunView splits peakActiveMinions and peakInflightRequests while keeping peakConcurrent backwards-compatible', () => {
  const v = initialView();
  const ts = (sec: number) => new Date(1_700_000_000_000 + sec * 1000).toISOString();

  // 3 minions wake concurrently
  reduce(v, { type: 'minion.wake', timestamp: ts(1), minionId: 'minion-0' });
  reduce(v, { type: 'minion.wake', timestamp: ts(1), minionId: 'minion-1' });
  reduce(v, { type: 'minion.wake', timestamp: ts(1), minionId: 'minion-2' });
  assert.equal(v.peakActiveMinions, 3);
  assert.equal(v.peakInflightRequests, 0);
  // Before any model request events arrive, peakConcurrent falls back to peakActiveMinions
  assert.equal(v.peakConcurrent, 3);

  // Global request queue caps in-flight LLM requests at 2 (3rd is queued)
  reduce(v, { type: 'model.start', timestamp: ts(2), minionId: 'minion-0', data: { requestId: 'req-0' } });
  reduce(v, { type: 'model.start', timestamp: ts(2), minionId: 'minion-1', data: { requestId: 'req-1' } });
  reduce(v, { type: 'model.queued', timestamp: ts(2), minionId: 'minion-2', data: { requestId: 'req-2', position: 1 } });

  assert.equal(v.peakActiveMinions, 3);
  assert.equal(v.peakInflightRequests, 2);
  assert.equal(v.peakConcurrent, 2, 'peakConcurrent tracks peakInflightRequests once model requests run');

  // req-0 finishes, req-2 acquires slot -> in-flight remains capped at 2
  reduce(v, { type: 'model.complete', timestamp: ts(3), minionId: 'minion-0', durationMs: 1000, data: { requestId: 'req-0' } });
  reduce(v, { type: 'model.acquired', timestamp: ts(3), minionId: 'minion-2', data: { requestId: 'req-2' } });
  assert.equal(v.peakInflightRequests, 2);
  assert.equal(Object.keys(v.activeRequests).length, 2);

  reduce(v, { type: 'model.complete', timestamp: ts(4), minionId: 'minion-1', durationMs: 2000, data: { requestId: 'req-1' } });
  reduce(v, { type: 'model.complete', timestamp: ts(4), minionId: 'minion-2', durationMs: 1000, data: { requestId: 'req-2' } });
  assert.equal(Object.keys(v.activeRequests).length, 0);
  assert.equal(v.peakActiveMinions, 3);
  assert.equal(v.peakInflightRequests, 2);
});
