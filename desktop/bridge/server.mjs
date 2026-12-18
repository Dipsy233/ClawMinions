#!/usr/bin/env node
/**
 * ClawMinions Desktop NDJSON Bridge
 *
 * Mounts a custom CliTuiHost onto ClawMinions' production CLI (`main`) in zero-argument
 * interactive standby mode and bridges live RuntimeEvents, state snapshots, and RPC commands
 * over newline-delimited JSON on stdin/stdout for the Tauri v2 desktop frontend & LAN mobile host.
 */
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { networkInterfaces } from 'node:os';
import { createLanServer } from './lan/index.mjs';
import {
  safeResolveRunDir,
  listGitChangedFiles,
  readRunEventsFile,
} from './workspace-files.mjs';
import {
  ArtifactRegistry,
  computeEventsLastSeq,
  projectLanSessionSnapshot,
  slimStateForUi,
  createLanProjector,
} from './lan-projector.mjs';
import { createBridgeRpcHandler } from './rpc-handlers.mjs';
import { createLanRpcDispatcher } from './lan-rpc.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Keep raw stdout strictly for NDJSON protocol frames
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
let captureLanFrame = () => {};

function emitFrame(frame) {
  rawStdoutWrite(`${JSON.stringify(frame)}\n`);
  try { captureLanFrame(frame); } catch { /* isolate LAN projection */ }
}

const REPLAY_BATCH_SIZE = 200;
function emitEventsBatched(events, replay = true) {
  for (let i = 0; i < events.length; i += REPLAY_BATCH_SIZE) {
    emitFrame({ type: 'events_batch', events: events.slice(i, i + REPLAY_BATCH_SIZE), replay });
  }
}

// Redirect any accidental console.log from SDK/plugins to stderr so stdout stays valid NDJSON
console.log = (...args) => {
  process.stderr.write(`${args.map(String).join(' ')}\n`);
};

function parseBridgeArgs(argv) {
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

async function replayRunEvents(runDir) {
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
    if (parsed.length > 0) emitEventsBatched(parsed, true);
  } catch {
    /* ignore unreadable events.jsonl */
  }
}

async function boot() {
  const { workspace, cliEntry } = parseBridgeArgs(process.argv.slice(2));
  const claw = await loadSdk(cliEntry);

  const desktopTuiHost = async (bridge) => {
    let lan;
    let lanReady;
    let lanSession;
    let lanEvents = [];
    // Undefined until a desktop client explicitly calls subscribeRun (keeps legacy bridge tests working).
    let subscribedRunId = undefined;
    const isDesktopSubscribed = (runId) => {
      if (subscribedRunId === undefined) return true;
      if (subscribedRunId === null) return false;
      return Boolean(runId) && runId === subscribedRunId;
    };

    const sessionId = () => basename(bridge.runDir || '') || '';
    const artifacts = new ArtifactRegistry();
    const projector = createLanProjector({
      bridge,
      claw,
      artifacts,
      getSessionId: sessionId,
    });

    const lanAddressList = (port) =>
      Object.values(networkInterfaces())
        .flat()
        .filter((i) => i && i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
        .map((i) => `http://${i.address}:${port}`);

    const lanStatus = () => {
      const current = lan.status();
      return { ...current, addresses: current.enabled && current.port ? lanAddressList(current.port) : [] };
    };

    const refreshLanRecentRuns = async (broadcast = false) => {
      const runs = bridge.listRecentRuns ? await bridge.listRecentRuns().catch(() => []) : [];
      const projected = projector.projectLanRecentRuns(runs);
      if (lanReady?.payload) lanReady.payload.recentRuns = projected;
      if (broadcast) {
        const runningRunIds = bridge.listActiveRunIds ? bridge.listActiveRunIds() : [];
        lan?.publish({ type: 'runs_updated', recentRuns: projected, runningRunIds });
      }
      return runs;
    };

    const broadcastRunsUpdated = async () => {
      const recentRuns = await refreshLanRecentRuns(false);
      const runningRunIds = bridge.listActiveRunIds ? bridge.listActiveRunIds() : [];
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
        artifacts.recordFromState(normalizedState, snap.runId);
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
      const runningIds = bridge.listActiveRunIds ? bridge.listActiveRunIds() : [];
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
      artifacts.recordFromState(normalizedState, targetRunId);
      return {
        runId: targetRunId,
        runDir: resolvedDir,
        ...(normalizedState ? { state: normalizedState } : {}),
        events,
        lastSeq: computeEventsLastSeq(events),
        running: runningIds.includes(targetRunId),
      };
    };

    const buildLanRunsMeta = async () => {
      const recentRuns = await refreshLanRecentRuns(false);
      const runningRunIds = bridge.listActiveRunIds ? bridge.listActiveRunIds() : [];
      const profiles = bridge.listModelProfiles
        ? projector.projectLanProfiles(bridge.listModelProfiles())
        : (lanReady?.payload?.profiles ?? []);
      const limits = bridge.getLimitsConfig ? bridge.getLimitsConfig() : (lanReady?.payload?.limits ?? {});
      const resources = bridge.getResourceStatus
        ? projector.projectLanResources(bridge.getResourceStatus())
        : (lanReady?.payload?.resources ?? null);
      const models = projector.projectLanModels(bridge.models);
      return {
        projectName: lanReady?.payload?.projectName ?? (basename(bridge.workspace) || bridge.workspace),
        recentRuns: projector.projectLanRecentRuns(recentRuns),
        runningRunIds,
        models,
        profiles,
        limits,
        resources,
      };
    };

    const buildLanRunSnapshot = async (rawRunId) => {
      const targetRunId = String(rawRunId ?? '').trim();
      if (!targetRunId || !/^[a-zA-Z0-9._-]+$/.test(targetRunId)) {
        throw Object.assign(new Error('Invalid run id'), { code: 'INVALID_RUN', status: 400 });
      }
      const runs = bridge.listRecentRuns ? await bridge.listRecentRuns().catch(() => []) : [];
      const runningIds = bridge.listActiveRunIds ? bridge.listActiveRunIds() : [];
      const known = runs.some((r) => r.runId === targetRunId) || runningIds.includes(targetRunId) || sessionId() === targetRunId;
      if (!known) {
        let onDisk = false;
        try { onDisk = existsSync(safeResolveRunDir(bridge.workspace, targetRunId, '')); } catch { onDisk = false; }
        if (!onDisk) {
          throw Object.assign(new Error('Unknown session in this workspace'), { code: 'RUN_NOT_FOUND', status: 404 });
        }
      }
      const raw = await loadRawRunSnapshot(targetRunId);
      const safeEvents = Array.isArray(raw.events) ? raw.events.map((ev) => projector.safeEvent(ev, raw.runId)) : [];
      const fromState = artifacts.recordFromState(raw.state, raw.runId);
      const fromEvents = artifacts.getForRun(raw.runId);
      const touchedFiles = [...new Set([...fromState, ...fromEvents])].sort();
      return {
        runId: raw.runId,
        state: projectLanSessionSnapshot(raw.state ?? {}, raw.runId),
        events: safeEvents,
        lastSeq: raw.lastSeq ?? computeEventsLastSeq(raw.events),
        touchedFiles,
        running: Boolean(raw.running),
      };
    };

    const MAX_LAN_HISTORY_FRAMES = 2500;
    captureLanFrame = (frame) => {
      let safe;
      if (frame.type === 'ready') {
        safe = {
          type: 'ready',
          payload: {
            projectName: frame.payload.projectName,
            runDir: frame.payload.runDir,
            models: projector.projectLanModels(frame.payload.models),
            profiles: projector.projectLanProfiles(frame.payload.profiles),
            limits: frame.payload.limits,
            resources: projector.projectLanResources(frame.payload.resources),
            recentRuns: projector.projectLanRecentRuns(frame.payload.recentRuns),
            runningRunIds: Array.isArray(frame.payload.runningRunIds) ? [...frame.payload.runningRunIds] : [],
          },
        };
        lanReady = safe;
        lanEvents = [];
        lanSession ??= projectLanSessionSnapshot({}, sessionId());
      } else if (frame.type === 'runs_updated') {
        const recentRuns = projector.projectLanRecentRuns(frame.recentRuns);
        const runningRunIds = Array.isArray(frame.runningRunIds) ? [...frame.runningRunIds] : [];
        if (lanReady?.payload) {
          lanReady.payload.recentRuns = recentRuns;
          lanReady.payload.runningRunIds = runningRunIds;
        }
        safe = { type: 'runs_updated', recentRuns, runningRunIds };
      } else if (frame.type === 'models_updated') {
        const nextModels = projector.projectLanModels(frame.models);
        const nextProfiles = frame.profiles !== undefined ? projector.projectLanProfiles(frame.profiles) : undefined;
        const nextResources = frame.resources !== undefined ? projector.projectLanResources(frame.resources) : undefined;
        if (lanReady?.payload) {
          lanReady.payload.models = nextModels;
          if (frame.profiles !== undefined) lanReady.payload.profiles = nextProfiles;
          if (frame.limits !== undefined) lanReady.payload.limits = frame.limits;
          if (nextResources !== undefined) lanReady.payload.resources = nextResources;
        }
        safe = {
          type: 'models_updated',
          models: nextModels,
          ...(frame.profiles !== undefined ? { profiles: nextProfiles } : {}),
          ...(frame.limits !== undefined ? { limits: frame.limits } : {}),
          ...(nextResources !== undefined ? { resources: nextResources } : {}),
        };
      } else if (frame.type === 'background_runs') {
        safe = { type: 'background_runs', runningRunIds: Array.isArray(frame.runningRunIds) ? [...frame.runningRunIds] : [] };
      } else if (frame.type === 'run_deleted') {
        safe = { type: 'run_deleted', runId: frame.runId };
      } else if (frame.type === 'event') {
        const evRunId = (typeof frame.event?.runId === 'string' && frame.event.runId.trim()) ? frame.event.runId.trim() : (sessionId() || undefined);
        safe = { type: 'event', ...(evRunId ? { runId: evRunId } : {}), event: projector.safeEvent(frame.event, evRunId), ...(frame.replay ? { replay: true } : {}) };
        if (!frame.event?.ephemeral) {
          lanEvents.push(safe);
          if (lanEvents.length > MAX_LAN_HISTORY_FRAMES) lanEvents.splice(0, lanEvents.length - MAX_LAN_HISTORY_FRAMES);
        }
      } else if (frame.type === 'events_batch') {
        const persistent = frame.events.filter((ev) => !ev?.ephemeral);
        const batchRunId = frame.runId || (typeof persistent[0]?.runId === 'string' ? persistent[0].runId : undefined) || sessionId() || undefined;
        safe = { type: 'events_batch', ...(batchRunId ? { runId: batchRunId } : {}), events: frame.events.map((ev) => projector.safeEvent(ev, batchRunId)), ...(frame.replay ? { replay: true } : {}) };
        if (persistent.length > 0) {
          lanEvents.push({ type: 'events_batch', ...(batchRunId ? { runId: batchRunId } : {}), events: persistent.map((ev) => projector.safeEvent(ev, batchRunId)), ...(frame.replay ? { replay: true } : {}) });
          if (lanEvents.length > MAX_LAN_HISTORY_FRAMES) lanEvents.splice(0, lanEvents.length - MAX_LAN_HISTORY_FRAMES);
        }
      } else if (frame.type === 'state') {
        const stRunId = (typeof frame.runId === 'string' && frame.runId.trim()) ? frame.runId.trim() : (sessionId() || undefined);
        lanSession = projectLanSessionSnapshot(frame.state, stRunId);
        safe = lanSession;
      } else if (frame.type === 'session_reset') {
        lanEvents = [];
        lanSession = undefined;
        safe = { type: 'session_reset' };
      } else if (frame.type === 'bridge_error') {
        safe = { type: 'bridge_error', ...(frame.runId ? { runId: frame.runId } : {}), error: '执行失败，请在电脑端查看详情' };
      }
      if (safe) lan?.publish(safe, safe.runId);
    };

    const hasGlobalRunHooks = typeof bridge.onRunEvent === 'function';
    const unsubEvent = hasGlobalRunHooks
      ? bridge.onRunEvent((event) => {
          const evRunId = (typeof event?.runId === 'string' && event.runId.trim()) ? event.runId.trim() : sessionId();
          const isFocused = !evRunId || !sessionId() || evRunId === sessionId();
          const shouldEmitDesktop = isDesktopSubscribed(evRunId);
          if (shouldEmitDesktop) {
            if (isFocused) {
              emitFrame({ type: 'event', runId: evRunId, event });
            } else {
              rawStdoutWrite(`${JSON.stringify({ type: 'event', runId: evRunId, event })}\n`);
            }
          }
          if (!shouldEmitDesktop || !isFocused) {
            const safe = { type: 'event', ...(evRunId ? { runId: evRunId } : {}), event: projector.safeEvent(event, evRunId) };
            if (isFocused && !event?.ephemeral) {
              lanEvents.push(safe);
              if (lanEvents.length > MAX_LAN_HISTORY_FRAMES) lanEvents.splice(0, lanEvents.length - MAX_LAN_HISTORY_FRAMES);
            }
            lan?.publish(safe, evRunId || undefined);
          }
          if (event?.type === 'runtime.start' || event?.type === 'runtime.complete' || event?.type === 'runtime.stop') {
            void broadcastRunsUpdated().catch(() => {});
          }
        })
      : bridge.onEvent((event) => {
          const evRunId = (typeof event?.runId === 'string' && event.runId.trim()) ? event.runId.trim() : sessionId();
          if (isDesktopSubscribed(evRunId)) {
            emitFrame({ type: 'event', ...(evRunId ? { runId: evRunId } : {}), event });
          } else {
            const safe = { type: 'event', ...(evRunId ? { runId: evRunId } : {}), event: projector.safeEvent(event, evRunId) };
            lan?.publish(safe, evRunId || undefined);
          }
          if (event?.type === 'runtime.start' || event?.type === 'runtime.complete' || event?.type === 'runtime.stop') {
            void broadcastRunsUpdated().catch(() => {});
          }
        });

    const unsubState = typeof bridge.onRunState === 'function'
      ? bridge.onRunState((stateRunId, state) => {
          const uiState = slimStateForUi(state);
          artifacts.recordFromState(uiState, stateRunId);
          const isFocused = !stateRunId || !sessionId() || stateRunId === sessionId();
          const projected = projectLanSessionSnapshot(uiState, stateRunId);
          const shouldEmitDesktop = isDesktopSubscribed(stateRunId);
          if (shouldEmitDesktop) {
            if (isFocused) {
              emitFrame({ type: 'state', runId: stateRunId, state: uiState });
            } else {
              rawStdoutWrite(`${JSON.stringify({ type: 'state', runId: stateRunId, state: uiState })}\n`);
            }
          }
          if (isFocused) lanSession = projected;
          if (!shouldEmitDesktop || !isFocused) {
            lan?.publish(projected, stateRunId);
          }
        })
      : bridge.onState((state) => {
          const uiState = slimStateForUi(state);
          const curId = sessionId();
          artifacts.recordFromState(uiState, curId);
          if (isDesktopSubscribed(curId)) {
            emitFrame({ type: 'state', ...(curId ? { runId: curId } : {}), state: uiState });
          } else {
            lanSession = projectLanSessionSnapshot(uiState, curId);
            lan?.publish(lanSession, curId);
          }
        });

    const unsubActiveRuns = bridge.onActiveRunsChange
      ? bridge.onActiveRunsChange((runningRunIds) => {
          emitFrame({ type: 'background_runs', runningRunIds });
          void broadcastRunsUpdated().catch(() => {});
        })
      : () => {};

    const serializePluginCommands = () =>
      bridge.listPluginCommands
        ? bridge.listPluginCommands().map((c) => ({
            name: c.name,
            ...(c.aliases?.length ? { aliases: [...c.aliases] } : {}),
            description: c.description,
            ...(c.argHint ? { argHint: c.argHint } : {}),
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
        runningRunIds: bridge.listActiveRunIds ? bridge.listActiveRunIds() : [],
        gitFiles,
      };
    };

    emitFrame({ type: 'ready', payload: await buildSnapshot({ deferGit: true }) });
    let closed = false;
    void listGitChangedFiles(bridge.workspace)
      .then((gitFiles) => {
        if (!closed) emitFrame({ type: 'git_updated', gitFiles });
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
        captureLanFrame = () => {};
        void lan?.stop();
        resolveHost();
      };
      rl.on('close', finish);

      const handleRpc = createBridgeRpcHandler({
        bridge,
        claw,
        artifacts,
        getLan: () => lan,
        lanStatus,
        sessionId,
        getSubscribedRunId: () => subscribedRunId,
        setSubscribedRunId: (next) => { subscribedRunId = next; },
        setLanSession: (next) => { lanSession = next; },
        emitFrame,
        rawStdoutWrite,
        emitEventsBatched,
        replayRunEvents,
        refreshLanRecentRuns,
        broadcastRunsUpdated,
        broadcastModelsUpdated,
        buildSnapshot,
        loadRawRunSnapshot,
        getProfileDirs,
        readProfileDoc,
      });

      const dispatchLanRpc = createLanRpcDispatcher({
        bridge,
        claw,
        artifacts,
        projector,
        handleRpc,
        getLan: () => lan,
        getLanReady: () => lanReady,
        refreshLanRecentRuns,
        buildLanRunSnapshot,
        readProfileDoc,
      });

      lan = createLanServer({
        workspace: () => bridge.workspace,
        getSessionId: sessionId,
        getSnapshot: () => [
          lanReady && { ...lanReady, payload: { ...lanReady.payload, runDir: bridge.runDir } },
          ...lanEvents,
          lanSession,
        ].filter(Boolean),
        getRunsMeta: () => buildLanRunsMeta(),
        getRunSnapshot: (targetRunId) => buildLanRunSnapshot(targetRunId),
        dispatch: dispatchLanRpc,
      });
      // The LAN gateway is a bridge service, not a per-session feature. Start it as
      // soon as the desktop bridge is ready so paired mobile clients can query runs
      // while the PC is still in standby with no focused session.
      void lan.start().then(() => {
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
          void handleRpc(msg);
        });
      }).catch((error) => {
        emitFrame({ type: 'bridge_error', error: `LAN 服务启动失败：${error instanceof Error ? error.message : String(error)}` });
        finish();
      });
    });
  };

  await claw.main(['--workspace', workspace], {
    tui: desktopTuiHost,
    isTTY: true,
    deferMcp: true,
  });
}

boot().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  emitFrame({ type: 'bridge_error', error: message, fatal: true });
  process.stderr.write(`ClawMinions Desktop Bridge fatal error: ${message}\n`);
  process.exitCode = 1;
});
