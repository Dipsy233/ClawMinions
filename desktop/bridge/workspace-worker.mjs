/**
 * Pure single-workspace NDJSON Worker for ClawMinions Desktop Host.
 *
 * Mounts a CliTuiHost onto ClawMinions' production CLI (`main`) for one workspace
 * and forwards ALL live frames over stdout without LAN hosting or cross-workspace logic.
 * The long-lived Host (`server.mjs` + `workspace-host.mjs`) owns multi-workspace routing,
 * Desktop subscription filtering, and the persistent LAN HTTP/SSE gateway.
 */
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  safeResolveRunDir,
  listGitChangedFiles,
  readRunEventsFile,
} from './workspace-files.mjs';
import {
  ArtifactRegistry,
  computeEventsLastSeq,
  slimStateForUi,
} from './lan-projector.mjs';
import { createBridgeRpcHandler } from './rpc-handlers.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const rawStdoutWrite = process.stdout.write.bind(process.stdout);

function emitFrame(frame) {
  rawStdoutWrite(`${JSON.stringify(frame)}\n`);
}

const REPLAY_BATCH_SIZE = 200;
function emitEventsBatched(events, replay = true, runId) {
  for (let i = 0; i < events.length; i += REPLAY_BATCH_SIZE) {
    emitFrame({
      type: 'events_batch',
      ...(runId ? { runId } : {}),
      events: events.slice(i, i + REPLAY_BATCH_SIZE),
      replay,
    });
  }
}

// Redirect any accidental console.log from SDK/plugins to stderr so stdout stays valid NDJSON
console.log = (...args) => {
  process.stderr.write(`${args.map(String).join(' ')}\n`);
};

function parseWorkerArgs(argv) {
  let workspace = process.cwd();
  let cliEntry = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--workspace' && argv[i + 1]) {
      workspace = resolve(argv[++i]);
    } else if (arg.startsWith('--workspace=')) {
      workspace = resolve(arg.slice('--workspace='.length));
    } else if (arg === '--cli-entry' && argv[i + 1]) {
      cliEntry = resolve(argv[++i]);
    } else if (arg.startsWith('--cli-entry=')) {
      cliEntry = resolve(arg.slice('--cli-entry='.length));
    }
  }
  return { workspace, cliEntry };
}

async function loadSdk(cliEntry) {
  if (cliEntry) {
    if (!existsSync(cliEntry)) {
      throw new Error(`ClawMinions CLI entry not found: ${cliEntry}`);
    }
    return await import(pathToFileURL(cliEntry).href);
  }
  const candidates = [
    process.env.CLAW_CLI_ENTRY,
    process.env.CLAWMINIONS_SDK_PATH,
    resolve(__dirname, '../clawminions-sdk.mjs'),
    resolve(__dirname, '../src-tauri/resources/clawminions-sdk.mjs'),
    resolve(__dirname, '../../dist/index.js'),
    resolve(__dirname, '../../dist/cli/index.js'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return await import(pathToFileURL(candidate).href);
    }
  }
  throw new Error(
    `ClawMinions SDK not found. Checked: ${candidates.join(', ')}. Run "npm run build" first.`,
  );
}

async function replayRunEvents(runDir, runId) {
  const eventsPath = join(runDir, 'events.jsonl');
  if (!existsSync(eventsPath)) return;
  try {
    const content = await readFile(eventsPath, 'utf8');
    const lines = content.split(/\r?\n/);
    const parsed = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const item = JSON.parse(trimmed);
        if (item && typeof item === 'object' && typeof item.type === 'string') {
          parsed.push(item);
        }
      } catch {
        /* ignore malformed trailing line */
      }
    }
    if (parsed.length > 0) emitEventsBatched(parsed, true, runId || basename(runDir));
  } catch {
    /* ignore unreadable events.jsonl */
  }
}

async function boot() {
  const { workspace, cliEntry } = parseWorkerArgs(process.argv.slice(2));
  const claw = await loadSdk(cliEntry);

  const workerTuiHost = async (bridge) => {
    const sessionId = () => basename(bridge.runDir || '') || '';
    const listRunningIds = () => {
      if (typeof bridge.listActiveRunIds === 'function') return bridge.listActiveRunIds();
      if (typeof bridge.getRunningRunIds === 'function') return bridge.getRunningRunIds();
      return [];
    };
    const artifacts = new ArtifactRegistry();

    const broadcastRunsUpdated = async () => {
      const recentRuns = bridge.listRecentRuns ? await bridge.listRecentRuns().catch(() => []) : [];
      const runningRunIds = listRunningIds();
      emitFrame({ type: 'runs_updated', recentRuns, runningRunIds });
    };

    const loadRawRunSnapshot = async (rawRunId) => {
      const targetRunId = String(rawRunId ?? '').trim();
      if (!targetRunId || targetRunId === 'latest' || targetRunId === '.' || targetRunId === '..') {
        throw Object.assign(new Error('Invalid run id'), { code: 'INVALID_RUN', status: 400 });
      }
      if (typeof bridge.getRunSnapshot === 'function') {
        const snap = await bridge.getRunSnapshot(targetRunId);
        const normalizedState = snap?.state ? slimStateForUi(snap.state) : undefined;
        const events = Array.isArray(snap?.events) ? snap.events : [];
        return {
          runId: snap.runId,
          runDir: snap.runDir,
          ...(normalizedState ? { state: normalizedState } : {}),
          events,
          lastSeq: typeof snap.lastSeq === 'number' && Number.isSafeInteger(snap.lastSeq)
            ? snap.lastSeq
            : computeEventsLastSeq(events),
          running: Boolean(snap.running),
        };
      }
      const liveEvents = bridge.getSessionReplayEvents ? bridge.getSessionReplayEvents(targetRunId) : undefined;
      const runningIds = listRunningIds();
      let resolvedDir = '';
      try {
        resolvedDir = safeResolveRunDir(bridge.workspace, targetRunId, '');
      } catch {
        if (typeof claw.resolveRunDirectory === 'function') {
          resolvedDir = await claw.resolveRunDirectory(targetRunId, bridge.workspace).catch(() => '');
        }
      }
      let diskState;
      if (resolvedDir && existsSync(join(resolvedDir, 'state.json'))) {
        try {
          diskState = JSON.parse(await readFile(join(resolvedDir, 'state.json'), 'utf8'));
        } catch { /* ignore */ }
      }
      const events = liveEvents ?? (resolvedDir ? await readRunEventsFile(resolvedDir, targetRunId) : []);
      if (!liveEvents && !diskState && events.length === 0) {
        const runs = bridge.listRecentRuns ? await bridge.listRecentRuns().catch(() => []) : [];
        if (!runs.some((r) => r.runId === targetRunId)) {
          throw Object.assign(new Error('Run not found'), { code: 'RUN_NOT_FOUND', status: 404 });
        }
      }
      const normalizedState = diskState ? slimStateForUi(diskState) : undefined;
      return {
        runId: targetRunId,
        runDir: resolvedDir,
        ...(normalizedState ? { state: normalizedState } : {}),
        events,
        lastSeq: computeEventsLastSeq(events),
        running: runningIds.includes(targetRunId),
      };
    };

    const serializePluginCommands = () =>
      bridge.listPluginCommands
        ? bridge.listPluginCommands().map((c) => ({
            name: c.name,
            ...(c.aliases?.length ? { aliases: [...c.aliases] } : {}),
            description: c.description,
            ...(c.argHint ? { argHint: c.argHint } : {}),
            ...(c.group ? { group: c.group } : {}),
            ...(c.pluginId ? { pluginId: c.pluginId } : {}),
          }))
        : [];
    const broadcastModelsUpdated = (resourcesOverride) => {
      const nextResources = resourcesOverride !== undefined
        ? resourcesOverride
        : (bridge.getResourceStatus ? bridge.getResourceStatus() : undefined);
      emitFrame({
        type: 'models_updated',
        models: bridge.models,
        profiles: bridge.listModelProfiles ? bridge.listModelProfiles() : [],
        limits: bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined,
        resources: nextResources,
        pluginCommands: serializePluginCommands(),
      });
    };

    // Always forward ALL live events & state to Host (never drop frames by subscribedRunId in worker)
    const unsubEvent = typeof bridge.onRunEvent === 'function'
      ? bridge.onRunEvent((event) => {
          const evRunId = (typeof event?.runId === 'string' && event.runId.trim()) ? event.runId.trim() : sessionId();
          emitFrame({ type: 'event', ...(evRunId ? { runId: evRunId } : {}), event });
          if (event?.type === 'runtime.start' || event?.type === 'runtime.complete' || event?.type === 'runtime.stop') {
            void broadcastRunsUpdated().catch(() => {});
          }
        })
      : bridge.onEvent((event) => {
          const evRunId = (typeof event?.runId === 'string' && event.runId.trim()) ? event.runId.trim() : sessionId();
          emitFrame({ type: 'event', ...(evRunId ? { runId: evRunId } : {}), event });
          if (event?.type === 'runtime.start' || event?.type === 'runtime.complete' || event?.type === 'runtime.stop') {
            void broadcastRunsUpdated().catch(() => {});
          }
        });

    const unsubState = typeof bridge.onRunState === 'function'
      ? bridge.onRunState((stateRunId, state) => {
          const uiState = slimStateForUi(state);
          const resolvedRunId = (typeof stateRunId === 'string' && stateRunId.trim()) ? stateRunId.trim() : sessionId();
          emitFrame({ type: 'state', ...(resolvedRunId ? { runId: resolvedRunId } : {}), state: uiState });
        })
      : bridge.onState((state) => {
          const uiState = slimStateForUi(state);
          const curId = sessionId();
          emitFrame({ type: 'state', ...(curId ? { runId: curId } : {}), state: uiState });
        });

    const unsubActiveRuns = bridge.onActiveRunsChange
      ? bridge.onActiveRunsChange((runningRunIds) => {
          emitFrame({ type: 'background_runs', runningRunIds });
          void broadcastRunsUpdated().catch(() => {});
        })
      : () => {};

    const unsubResources = typeof bridge.onResourcesChange === 'function'
      ? bridge.onResourcesChange((nextResources) => {
          broadcastModelsUpdated(nextResources);
        })
      : () => {};

    const getProfileDirs = () => {
      const globalDir = typeof claw.getGlobalClawDir === 'function' ? claw.getGlobalClawDir() : resolve('.clawminions');
      const projectDir = typeof claw.getProjectClawDir === 'function'
        ? claw.getProjectClawDir(bridge.workspace)
        : join(bridge.workspace, '.clawminions');
      return { globalDir, projectDir };
    };

    const readProfileDoc = async (filePath) => {
      if (typeof claw.readModelProfileRaw === 'function') {
        return await claw.readModelProfileRaw(filePath);
      }
      const rawText = await readFile(filePath, 'utf8');
      return typeof claw.parseJsonc === 'function' ? claw.parseJsonc(rawText) : JSON.parse(rawText);
    };

    const buildSnapshot = async ({ deferGit = false } = {}) => {
      const [recentRuns, gitFiles] = await Promise.all([
        bridge.listRecentRuns ? bridge.listRecentRuns().catch(() => []) : Promise.resolve([]),
        deferGit ? Promise.resolve([]) : listGitChangedFiles(bridge.workspace).catch(() => []),
      ]);
      const globalDir = typeof claw.getGlobalClawDir === 'function' ? claw.getGlobalClawDir() : '';
      const projectDir = typeof claw.getProjectClawDir === 'function' ? claw.getProjectClawDir(bridge.workspace) : '';
      return {
        workspace: bridge.workspace,
        projectName: basename(bridge.workspace) || bridge.workspace,
        runDir: bridge.runDir,
        globalModelsDir: globalDir ? join(globalDir, 'models') : '',
        projectModelsDir: projectDir ? join(projectDir, 'models') : '',
        models: bridge.models,
        profiles: bridge.listModelProfiles ? bridge.listModelProfiles() : [],
        limits: bridge.getLimitsConfig ? bridge.getLimitsConfig() : {},
        resources: bridge.getResourceStatus ? bridge.getResourceStatus() : null,
        pluginCommands: serializePluginCommands(),
        recentRuns,
        runningRunIds: listRunningIds(),
        gitFiles,
      };
    };

    emitFrame({ type: 'ready', payload: await buildSnapshot({ deferGit: true }) });
    let closed = false;
    void listGitChangedFiles(bridge.workspace)
      .then((gitFiles) => {
        if (!closed) emitFrame({ type: 'git_updated', workspace: bridge.workspace, gitFiles });
      })
      .catch(() => {});

    await new Promise((resolveHost) => {
      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
      const finish = () => {
        if (closed) return;
        closed = true;
        rl.close();
        process.stdin.pause();
        if (typeof process.stdin.unref === 'function') process.stdin.unref();
        unsubEvent();
        unsubState();
        unsubActiveRuns();
        unsubResources();
        resolveHost();
      };
      rl.on('close', finish);

      const handleRpc = createBridgeRpcHandler({
        bridge,
        claw,
        artifacts,
        getLan: () => null,
        lanStatus: () => ({ enabled: false, addresses: [], clients: [] }),
        sessionId,
        getSubscribedRunId: () => undefined,
        setSubscribedRunId: () => {},
        setLanSession: () => {},
        emitFrame,
        rawStdoutWrite,
        emitEventsBatched,
        replayRunEvents,
        refreshLanRecentRuns: async () => (bridge.listRecentRuns ? await bridge.listRecentRuns().catch(() => []) : []),
        broadcastRunsUpdated,
        broadcastModelsUpdated,
        buildSnapshot,
        loadRawRunSnapshot,
        getProfileDirs,
        readProfileDoc,
        isWorker: true,
      });

      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch (err) {
          emitFrame({ type: 'bridge_error', error: `Invalid JSON request: ${err instanceof Error ? err.message : String(err)}` });
          return;
        }
        if (msg.method === 'shutdown') {
          emitFrame({ type: 'response', id: msg.id, ok: true, result: { ok: true } });
          finish();
          return;
        }
        // Worker-local helper RPC for delta event replay
        if (msg.method === 'getRunEventsSince') {
          const targetRunId = String(msg.params?.runId ?? '').trim();
          const sinceSeq = Number(msg.params?.sinceSeq);
          const delta = typeof bridge.getRunEventsSince === 'function' && targetRunId && Number.isSafeInteger(sinceSeq)
            ? bridge.getRunEventsSince(targetRunId, sinceSeq)
            : null;
          emitFrame({ type: 'response', id: msg.id, ok: true, result: { delta: Array.isArray(delta) ? delta : null } });
          return;
        }
        if (msg.method === 'listRunningRunIds') {
          emitFrame({ type: 'response', id: msg.id, ok: true, result: listRunningIds() });
          return;
        }
        void handleRpc(msg, false);
      });
    });
  };

  await claw.main(['--workspace', workspace], {
    tui: workerTuiHost,
    isTTY: true,
    deferMcp: true,
  });
}

boot().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  emitFrame({ type: 'bridge_error', error: message, fatal: true });
  process.stderr.write(`ClawMinions Workspace Worker fatal error: ${message}\n`);
  process.exitCode = 1;
});
