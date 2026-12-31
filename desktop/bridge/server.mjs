#!/usr/bin/env node
/**
 * ClawMinions Long-Lived Desktop Host & LAN Gateway
 *
 * Spawned once by Tauri for the lifetime of the desktop app.
 * Owns:
 *  1. Desktop NDJSON stdio transport (stdin/stdout)
 *  2. WorkspaceHost (WorkspaceRegistry + lazy per-workspace WorkspaceWorker pool)
 *  3. Permanent LAN HTTP/SSE Gateway (never restarts when PC switches workspaces)
 *  4. Cross-workspace ArtifactRegistry & LanProjector
 */
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDesktopMediaServer } from './media/desktop-media.mjs';
import { homedir } from 'node:os';
import { createLanServer } from './lan/index.mjs';
import {
  safeResolveRunDir,
  listGitChangedFiles,
} from './files/workspace-files.mjs';
import {
  ArtifactRegistry,
  computeEventsLastSeq,
  projectLanSessionSnapshot,
  slimStateForUi,
  createLanProjector,
} from './lan/lan-projector.mjs';
import { createBridgeRpcHandler } from './rpc/rpc-handlers.mjs';
import { createLanRpcDispatcher } from './lan/lan-rpc.mjs';
import {
  createWorkspaceHost,
  parseSessionKey,
  RUN_ID_RE,
  WORKSPACE_KEY_RE,
} from './workspaces/workspace-host.mjs';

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
function emitEventsBatched(events, replay = true, meta = {}) {
  for (let i = 0; i < events.length; i += REPLAY_BATCH_SIZE) {
    emitFrame({
      type: 'events_batch',
      ...(meta.runId ? { runId: meta.runId } : {}),
      ...(meta.workspaceKey ? { workspaceKey: meta.workspaceKey } : {}),
      ...(meta.sessionKey ? { sessionKey: meta.sessionKey } : {}),
      events: events.slice(i, i + REPLAY_BATCH_SIZE),
      replay,
    });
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
      throw new Error(`ClawMinions SDK entry not found: ${cliEntry}`);
    }
    return await import(pathToFileURL(cliEntry).href);
  }
  const candidates = [
    process.env.CLAW_CLI_ENTRY,
    process.env.CLAWMINIONS_SDK_PATH,
    resolve(__dirname, '../clawminions-sdk.mjs'),
    resolve(__dirname, '../src-tauri/resources/clawminions-sdk.mjs'),
    resolve(__dirname, '../../dist/index.js'),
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

async function boot() {
  const { workspace, cliEntry } = parseBridgeArgs(process.argv.slice(2));
  const claw = await loadSdk(cliEntry);
  if (typeof claw.openBackend !== 'function') {
    throw new Error('ClawMinions SDK must export openBackend; CLI-only entries are not supported.');
  }

  const workspaceHost = createWorkspaceHost({
    workspace,
    cliEntry,
    claw,
    workerScript: resolve(__dirname, 'workspaces/workspace-worker.mjs'),
  });
  const initialReadyPayload = await workspaceHost.start();

  const runDesktopHost = async (bridge) => {
    let lan;
    let lanReady;
    let lanSession;
    let lanEvents = [];
    // Undefined until desktop explicitly calls subscribeRun (keeps legacy bridge tests working).
    let subscribedRunId = undefined;
    let subscribedSessionKey = undefined;

    const isDesktopSubscribed = (runId, sessionKey, workspaceKey) => {
      if (subscribedRunId === undefined && subscribedSessionKey === undefined) {
        // Legacy default before subscribeRun: only active workspace frames reach Desktop stdout
        return !workspaceKey || workspaceKey === bridge.workspaceKey;
      }
      if (subscribedSessionKey) {
        return Boolean(sessionKey && sessionKey === subscribedSessionKey);
      }
      if (subscribedRunId === null) return false;
      if (workspaceKey && workspaceKey !== bridge.workspaceKey) return false;
      return Boolean(runId && runId === subscribedRunId);
    };

    const sessionId = () => basename(bridge.runDir || '') || '';
    const artifacts = new ArtifactRegistry();
    const projector = createLanProjector({
      bridge,
      claw,
      artifacts,
      getSessionId: sessionId,
    });

    const lanStatus = () => lan.status();

    const refreshLanRecentRuns = async (broadcast = false) => {
      const { runs, workspaces } = await bridge.listAllRecentRuns();
      const projected = projector.projectLanRecentRuns(runs);
      const runningRunIds = bridge.listAllRunningRunIds();
      const runningSessionKeys = bridge.listAllRunningSessionKeys();
      if (lanReady?.payload) {
        lanReady.payload.recentRuns = projected;
        lanReady.payload.runningRunIds = runningRunIds;
        lanReady.payload.runningSessionKeys = runningSessionKeys;
        lanReady.payload.activeWorkspaceKey = bridge.workspaceKey;
        lanReady.payload.workspaces = workspaces;
      }
      if (broadcast) {
        lan?.publish({
          type: 'runs_updated',
          recentRuns: projected,
          runningRunIds,
          runningSessionKeys,
          workspaces,
        });
      }
      return { runs, projected, workspaces, runningRunIds, runningSessionKeys };
    };

    const broadcastRunsUpdated = async () => {
      const [{ runs: allRuns, projected: lanProjected, workspaces, runningRunIds: allRunningRunIds, runningSessionKeys }, activeRecentRuns] = await Promise.all([
        refreshLanRecentRuns(false),
        bridge.listRecentRuns().catch(() => []),
      ]);
      const activeRunningRunIds = bridge.listActiveRunIds();
      // Desktop receives active workspace recentRuns + global runningSessionKeys
      rawStdoutWrite(`${JSON.stringify({
        type: 'runs_updated',
        recentRuns: activeRecentRuns,
        runningRunIds: activeRunningRunIds,
        runningSessionKeys,
      })}\n`);
      // LAN receives unified multi-workspace recentRuns + workspaces summary
      lan?.publish({
        type: 'runs_updated',
        recentRuns: lanProjected,
        runningRunIds: allRunningRunIds,
        runningSessionKeys,
        workspaces,
      });
      return allRuns;
    };

    const loadRawRunSnapshot = async (rawTargetId, options = {}) => {
      const targetStr = String(rawTargetId ?? '').trim();
      const parsedFromTarget = parseSessionKey(targetStr);
      const sessionKey = options.sessionKey
        ? String(options.sessionKey).trim()
        : (parsedFromTarget ? targetStr : undefined);
      const runId = parsedFromTarget ? parsedFromTarget.runId : targetStr;
      if (!runId || runId === 'latest' || runId === '.' || runId === '..') {
        throw Object.assign(new Error('Invalid run id'), { code: 'INVALID_RUN', status: 400 });
      }
      const snap = await bridge.getRunSnapshotForTarget({
        sessionKey,
        workspaceKey: options.workspaceKey,
        workspace: options.workspace,
        runId,
        allowUnregisteredPath: Boolean(options.allowUnregisteredPath),
      });
      const artifactKey = snap.sessionKey || snap.runId;
      artifacts.recordFromState(snap.state, artifactKey);
      return snap;
    };

    const buildLanRunsMeta = async ({ workspaceKey: filterWsKey } = {}) => {
      const { runs, workspaces } = await bridge.listAllRecentRuns(filterWsKey);
      const projected = projector.projectLanRecentRuns(runs);
      const runningRunIds = filterWsKey
        ? (bridge.getEntryByKey(filterWsKey)?.worker?.runningRunIds ?? [])
        : bridge.listAllRunningRunIds();
      const runningSessionKeys = filterWsKey
        ? bridge.listAllRunningSessionKeys().filter((sk) => sk.startsWith(`${filterWsKey}__`))
        : bridge.listAllRunningSessionKeys();
      const profiles = bridge.listModelProfiles
        ? projector.projectLanProfiles(bridge.listModelProfiles())
        : (lanReady?.payload?.profiles ?? []);
      const limits = bridge.getLimitsConfig ? bridge.getLimitsConfig() : (lanReady?.payload?.limits ?? {});
      const resources = bridge.getResourceStatus
        ? projector.projectLanResources(bridge.getResourceStatus())
        : (lanReady?.payload?.resources ?? null);
      const models = projector.projectLanModels(bridge.models);
      const appVersion = (typeof bridge.appVersion === 'string' && bridge.appVersion.trim())
        || (typeof claw?.APP_VERSION === 'string' && claw.APP_VERSION.trim())
        || undefined;
      return {
        ...(appVersion ? { appVersion } : {}),
        projectName: bridge.workspaceName,
        activeWorkspaceKey: bridge.workspaceKey,
        workspaces,
        recentRuns: projected,
        runningRunIds,
        runningSessionKeys,
        models,
        profiles,
        limits,
        resources,
      };
    };

    const buildLanRunSnapshot = async (rawTargetId, { workspaceKey: queryWsKey } = {}) => {
      const targetStr = String(rawTargetId ?? '').trim();
      if (!targetStr || !RUN_ID_RE.test(targetStr) || targetStr === '.' || targetStr === '..') {
        throw Object.assign(new Error('Invalid run id'), { code: 'INVALID_RUN', status: 400 });
      }
      const parsed = parseSessionKey(targetStr);
      const resolved = bridge.resolveEntry({
        sessionKey: parsed ? targetStr : undefined,
        workspaceKey: queryWsKey,
        runId: parsed ? parsed.runId : targetStr,
        allowUnregisteredPath: false,
      });
      const entry = resolved.entry;
      const targetRunId = resolved.runId;
      const runs = await bridge.listRecentRuns(entry.workspaceKey).catch(() => []);
      const runningIds = entry.worker ? entry.worker.runningRunIds : [];
      const activeRunIdInEntry = basename(entry.worker?.ready?.runDir || '') || '';
      const known = runs.some((r) => r.runId === targetRunId)
        || runningIds.includes(targetRunId)
        || activeRunIdInEntry === targetRunId;
      if (!known) {
        let onDisk = false;
        try { onDisk = existsSync(safeResolveRunDir(entry.workspace, targetRunId, '')); } catch { onDisk = false; }
        if (!onDisk) {
          throw Object.assign(new Error('Unknown session in this workspace'), { code: 'RUN_NOT_FOUND', status: 404 });
        }
      }
      const raw = await loadRawRunSnapshot(resolved.sessionKey || targetRunId, {
        sessionKey: resolved.sessionKey,
        workspaceKey: entry.workspaceKey,
        allowUnregisteredPath: false,
      });
      const artifactKey = raw.sessionKey || raw.runId;
      const safeEvents = Array.isArray(raw.events)
        ? raw.events.map((ev) => projector.safeEvent(ev, raw.runId, artifactKey))
        : [];
      const fromState = artifacts.recordFromState(raw.state, artifactKey);
      const fromEvents = artifacts.getForRun(artifactKey);
      const touchedFiles = [...new Set([...fromState, ...fromEvents])].sort();
      return {
        runId: raw.runId,
        workspaceKey: raw.workspaceKey,
        workspaceName: raw.workspaceName,
        sessionKey: raw.sessionKey,
        state: projectLanSessionSnapshot(raw.state ?? {}, raw.runId, {
          workspaceKey: raw.workspaceKey,
          sessionKey: raw.sessionKey,
        }),
        events: safeEvents,
        lastSeq: raw.lastSeq ?? computeEventsLastSeq(raw.events),
        touchedFiles,
        running: Boolean(raw.running),
      };
    };

    const MAX_LAN_HISTORY_FRAMES = 2500;
    const recordLanHistory = (safeFrame) => {
      lanEvents.push(safeFrame);
      if (lanEvents.length > MAX_LAN_HISTORY_FRAMES) {
        lanEvents.splice(0, lanEvents.length - MAX_LAN_HISTORY_FRAMES);
      }
    };

    captureLanFrame = (frame) => {
      let safe;
      let targetRef;
      if (frame.type === 'ready') {
        const wsKey = frame.payload.workspaceKey || bridge.workspaceKey;
        const curRunId = basename(frame.payload.runDir || '') || '';
        const curSk = curRunId ? bridge.sessionKeyFor(wsKey, curRunId) : undefined;
        const appVersion = (typeof frame.payload.appVersion === 'string' && frame.payload.appVersion.trim())
          || (typeof bridge.appVersion === 'string' && bridge.appVersion.trim())
          || (typeof claw?.APP_VERSION === 'string' && claw.APP_VERSION.trim())
          || undefined;
        safe = {
          type: 'ready',
          payload: {
            ...(appVersion ? { appVersion } : {}),
            projectName: frame.payload.projectName,
            workspaceKey: wsKey,
            activeWorkspaceKey: wsKey,
            runDir: frame.payload.runDir,
            models: projector.projectLanModels(frame.payload.models),
            profiles: projector.projectLanProfiles(frame.payload.profiles),
            limits: frame.payload.limits,
            resources: projector.projectLanResources(frame.payload.resources),
            recentRuns: projector.projectLanRecentRuns(frame.payload.recentRuns),
            runningRunIds: Array.isArray(frame.payload.runningRunIds) ? [...frame.payload.runningRunIds] : [],
            runningSessionKeys: Array.isArray(frame.payload.runningSessionKeys) ? [...frame.payload.runningSessionKeys] : [],
          },
        };
        lanReady = safe;
        lanEvents = [];
        lanSession ??= projectLanSessionSnapshot({}, curRunId, { workspaceKey: wsKey, sessionKey: curSk });
      } else if (frame.type === 'runs_updated') {
        const recentRuns = projector.projectLanRecentRuns(frame.recentRuns);
        const runningRunIds = Array.isArray(frame.runningRunIds) ? [...frame.runningRunIds] : [];
        const runningSessionKeys = Array.isArray(frame.runningSessionKeys) ? [...frame.runningSessionKeys] : [];
        if (lanReady?.payload) {
          lanReady.payload.recentRuns = recentRuns;
          lanReady.payload.runningRunIds = runningRunIds;
          lanReady.payload.runningSessionKeys = runningSessionKeys;
        }
        safe = {
          type: 'runs_updated',
          recentRuns,
          runningRunIds,
          runningSessionKeys,
          ...(Array.isArray(frame.workspaces) ? { workspaces: frame.workspaces } : {}),
        };
      } else if (frame.type === 'models_updated') {
        const nextModels = projector.projectLanModels(frame.models);
        const nextProfiles = frame.profiles !== undefined ? projector.projectLanProfiles(frame.profiles) : undefined;
        const nextResources = frame.resources !== undefined ? projector.projectLanResources(frame.resources) : undefined;
        if (lanReady?.payload && (!frame.workspaceKey || frame.workspaceKey === bridge.workspaceKey)) {
          lanReady.payload.models = nextModels;
          if (frame.profiles !== undefined) lanReady.payload.profiles = nextProfiles;
          if (frame.limits !== undefined) lanReady.payload.limits = frame.limits;
          if (nextResources !== undefined) lanReady.payload.resources = nextResources;
        }
        safe = {
          type: 'models_updated',
          ...(frame.workspaceKey ? { workspaceKey: frame.workspaceKey } : {}),
          models: nextModels,
          ...(frame.profiles !== undefined ? { profiles: nextProfiles } : {}),
          ...(frame.limits !== undefined ? { limits: frame.limits } : {}),
          ...(nextResources !== undefined ? { resources: nextResources } : {}),
        };
      } else if (frame.type === 'background_runs') {
        safe = {
          type: 'background_runs',
          runningRunIds: Array.isArray(frame.runningRunIds) ? [...frame.runningRunIds] : [],
          ...(Array.isArray(frame.runningSessionKeys) ? { runningSessionKeys: [...frame.runningSessionKeys] } : {}),
          ...(frame.workspaceKey ? { workspaceKey: frame.workspaceKey } : {}),
        };
      } else if (frame.type === 'run_deleted') {
        safe = {
          type: 'run_deleted',
          runId: frame.runId,
          ...(frame.workspaceKey ? { workspaceKey: frame.workspaceKey } : {}),
          ...(frame.sessionKey ? { sessionKey: frame.sessionKey } : {}),
        };
      } else if (frame.type === 'event') {
        const wsKey = frame.workspaceKey || bridge.workspaceKey;
        const evRunId = (typeof frame.runId === 'string' && frame.runId.trim())
          ? frame.runId.trim()
          : (typeof frame.event?.runId === 'string' && frame.event.runId.trim())
            ? frame.event.runId.trim()
            : (sessionId() || undefined);
        const sk = frame.sessionKey || (evRunId ? bridge.sessionKeyFor(wsKey, evRunId) : undefined);
        const artifactKey = sk || evRunId;
        safe = {
          type: 'event',
          ...(evRunId ? { runId: evRunId } : {}),
          ...(wsKey ? { workspaceKey: wsKey } : {}),
          ...(sk ? { sessionKey: sk } : {}),
          event: projector.safeEvent(frame.event, evRunId, artifactKey),
          ...(frame.replay ? { replay: true } : {}),
        };
        targetRef = { runId: evRunId, workspaceKey: wsKey, sessionKey: sk };
        if (!frame.event?.ephemeral && wsKey === bridge.workspaceKey) {
          recordLanHistory(safe);
        }
      } else if (frame.type === 'events_batch') {
        const wsKey = frame.workspaceKey || bridge.workspaceKey;
        const persistent = frame.events.filter((ev) => !ev?.ephemeral);
        const batchRunId = frame.runId || (typeof persistent[0]?.runId === 'string' ? persistent[0].runId : undefined) || sessionId() || undefined;
        const sk = frame.sessionKey || (batchRunId ? bridge.sessionKeyFor(wsKey, batchRunId) : undefined);
        const artifactKey = sk || batchRunId;
        safe = {
          type: 'events_batch',
          ...(batchRunId ? { runId: batchRunId } : {}),
          ...(wsKey ? { workspaceKey: wsKey } : {}),
          ...(sk ? { sessionKey: sk } : {}),
          events: frame.events.map((ev) => projector.safeEvent(ev, batchRunId, artifactKey)),
          ...(frame.replay ? { replay: true } : {}),
        };
        targetRef = { runId: batchRunId, workspaceKey: wsKey, sessionKey: sk };
        if (persistent.length > 0 && wsKey === bridge.workspaceKey) {
          recordLanHistory({
            type: 'events_batch',
            ...(batchRunId ? { runId: batchRunId } : {}),
            ...(wsKey ? { workspaceKey: wsKey } : {}),
            ...(sk ? { sessionKey: sk } : {}),
            events: persistent.map((ev) => projector.safeEvent(ev, batchRunId, artifactKey)),
            ...(frame.replay ? { replay: true } : {}),
          });
        }
      } else if (frame.type === 'state') {
        const wsKey = frame.workspaceKey || bridge.workspaceKey;
        const stRunId = (typeof frame.runId === 'string' && frame.runId.trim()) ? frame.runId.trim() : (sessionId() || undefined);
        const sk = frame.sessionKey || (stRunId ? bridge.sessionKeyFor(wsKey, stRunId) : undefined);
        safe = projectLanSessionSnapshot(frame.state, stRunId, { workspaceKey: wsKey, sessionKey: sk });
        targetRef = { runId: stRunId, workspaceKey: wsKey, sessionKey: sk };
        if (wsKey === bridge.workspaceKey) lanSession = safe;
      } else if (frame.type === 'session_reset') {
        lanEvents = [];
        lanSession = undefined;
        safe = { type: 'session_reset' };
      } else if (frame.type === 'bridge_error') {
        const wsKey = frame.workspaceKey || undefined;
        const sk = frame.sessionKey || (wsKey && frame.runId ? bridge.sessionKeyFor(wsKey, frame.runId) : undefined);
        safe = {
          type: 'bridge_error',
          ...(frame.runId ? { runId: frame.runId } : {}),
          ...(wsKey ? { workspaceKey: wsKey } : {}),
          ...(sk ? { sessionKey: sk } : {}),
          error: '执行失败，请在电脑端查看详情',
        };
        targetRef = { runId: frame.runId, workspaceKey: wsKey, sessionKey: sk };
      }
      if (safe) lan?.publish(safe, targetRef ?? safe.runId);
    };

    // Subscribe to all worker live streams via WorkspaceHost
    const unsubHostFrame = bridge.onFrame((frame, wsMeta) => {
      if (frame.type === 'events_batch') {
        if (isDesktopSubscribed(frame.runId, frame.sessionKey, frame.workspaceKey)) {
          rawStdoutWrite(`${JSON.stringify(frame)}\n`);
        }
        captureLanFrame(frame);
        return;
      }
      if (frame.type === 'git_updated') {
        if (frame.workspaceKey === bridge.workspaceKey) {
          rawStdoutWrite(`${JSON.stringify(frame)}\n`);
        }
        return;
      }
      if (frame.type === 'bridge_error') {
        const isUnscopedActiveError = !frame.runId && frame.workspaceKey === bridge.workspaceKey;
        if (isUnscopedActiveError || isDesktopSubscribed(frame.runId, frame.sessionKey, frame.workspaceKey)) {
          const out = isUnscopedActiveError
            ? { type: 'bridge_error', error: frame.error, ...(frame.fatal ? { fatal: true } : {}) }
            : frame;
          rawStdoutWrite(`${JSON.stringify(out)}\n`);
        }
        captureLanFrame(frame);
        return;
      }
      if (frame.type === 'session_reset') {
        if (frame.workspaceKey === bridge.workspaceKey) {
          emitFrame(frame);
        }
        return;
      }
      if (wsMeta?.workspaceKey === bridge.workspaceKey) {
        rawStdoutWrite(`${JSON.stringify(frame)}\n`);
      }
    });

    const unsubEvent = bridge.onRunEvent((event, meta) => {
      const wsKey = meta.workspaceKey;
      const evRunId = meta.runId || (typeof event?.runId === 'string' && event.runId.trim() ? event.runId.trim() : '');
      const sk = meta.sessionKey || (evRunId ? bridge.sessionKeyFor(wsKey, evRunId) : undefined);
      const artifactKey = sk || evRunId;
      const desktopFrame = {
        type: 'event',
        ...(evRunId ? { runId: evRunId } : {}),
        workspaceKey: wsKey,
        ...(sk ? { sessionKey: sk } : {}),
        event,
      };
      if (isDesktopSubscribed(evRunId, sk, wsKey)) {
        rawStdoutWrite(`${JSON.stringify(desktopFrame)}\n`);
      }
      const safe = {
        type: 'event',
        ...(evRunId ? { runId: evRunId } : {}),
        workspaceKey: wsKey,
        ...(sk ? { sessionKey: sk } : {}),
        event: projector.safeEvent(event, evRunId, artifactKey),
      };
      if (meta.isActiveWorkspace && !event?.ephemeral) {
        const focusedId = sessionId();
        if (!evRunId || !focusedId || evRunId === focusedId) {
          recordLanHistory(safe);
        }
      }
      lan?.publish(safe, { runId: evRunId || undefined, workspaceKey: wsKey, sessionKey: sk });
      if (['runtime.start', 'runtime.complete', 'runtime.stop', 'runtime.persistence_error'].includes(event?.type)) {
        void broadcastRunsUpdated().catch(() => {});
      }
    });

    const unsubState = bridge.onRunState((stateRunId, state, meta) => {
      const wsKey = meta.workspaceKey;
      const uiState = slimStateForUi(state);
      const resolvedRunId = stateRunId || (meta.isActiveWorkspace ? sessionId() : '');
      const sk = meta.sessionKey || (resolvedRunId ? bridge.sessionKeyFor(wsKey, resolvedRunId) : undefined);
      const artifactKey = sk || resolvedRunId;
      artifacts.recordFromState(uiState, artifactKey);

      const desktopFrame = {
        type: 'state',
        ...(resolvedRunId ? { runId: resolvedRunId } : {}),
        workspaceKey: wsKey,
        ...(sk ? { sessionKey: sk } : {}),
        state: uiState,
      };
      if (isDesktopSubscribed(resolvedRunId, sk, wsKey)) {
        rawStdoutWrite(`${JSON.stringify(desktopFrame)}\n`);
      }

      const projected = projectLanSessionSnapshot(uiState, resolvedRunId, {
        workspaceKey: wsKey,
        sessionKey: sk,
      });
      if (meta.isActiveWorkspace && (!resolvedRunId || !sessionId() || resolvedRunId === sessionId())) {
        lanSession = projected;
      }
      lan?.publish(projected, { runId: resolvedRunId || undefined, workspaceKey: wsKey, sessionKey: sk });
    });

    const unsubActiveRuns = bridge.onActiveRunsChange((info) => {
      rawStdoutWrite(`${JSON.stringify({
        type: 'background_runs',
        runningRunIds: info.activeRunningRunIds,
        runningSessionKeys: info.runningSessionKeys,
        workspaceKey: info.workspaceKey,
      })}\n`);
      lan?.publish({
        type: 'background_runs',
        runningRunIds: info.allRunningRunIds,
        runningSessionKeys: info.runningSessionKeys,
        workspaceKey: info.workspaceKey,
      });
      void broadcastRunsUpdated().catch(() => {});
    });

    const unsubRunsUpdated = bridge.onRunsUpdated(() => {
      void broadcastRunsUpdated().catch(() => {});
    });

    const unsubRunDeleted = bridge.onRunDeleted((info) => {
      if (info.sessionKey) artifacts.removeRun(info.sessionKey);
      if (info.runId) artifacts.removeRun(info.runId);
      emitFrame({
        type: 'run_deleted',
        runId: info.runId,
        workspaceKey: info.workspaceKey,
        ...(info.sessionKey ? { sessionKey: info.sessionKey } : {}),
      });
    });

    const unsubResources = bridge.onResourcesChange((frame, wsMeta) => {
      const out = {
        type: 'models_updated',
        workspaceKey: wsMeta.workspaceKey,
        models: frame.models,
        ...(frame.profiles !== undefined ? { profiles: frame.profiles } : {}),
        ...(frame.limits !== undefined ? { limits: frame.limits } : {}),
        ...(frame.resources !== undefined ? { resources: frame.resources } : {}),
        ...(frame.pluginCommands !== undefined ? { pluginCommands: frame.pluginCommands } : {}),
      };
      if (wsMeta.workspaceKey === bridge.workspaceKey) emitFrame(out);
      else captureLanFrame(out); // A phone may be viewing a different workspace.
    });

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
        workspaceKey: bridge.workspaceKey,
        models: bridge.models,
        profiles: bridge.listModelProfiles ? bridge.listModelProfiles() : [],
        limits: bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined,
        resources: nextResources,
        pluginCommands: serializePluginCommands(),
      });
    };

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

    const desktopMedia = createDesktopMediaServer();
    const buildSnapshot = async () => bridge.getSnapshotPayload();

    // LAN restore completes before advertising readiness so clients see a stable endpoint.
    let closed = false;
    void listGitChangedFiles(bridge.workspace)
      .then((gitFiles) => {
        if (!closed) {
          rawStdoutWrite(`${JSON.stringify({
            type: 'git_updated',
            workspaceKey: bridge.workspaceKey,
            workspace: bridge.workspace,
            gitFiles,
          })}\n`);
        }
      })
      .catch(() => {});

    await new Promise(async (resolveHost) => {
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
        unsubRunsUpdated();
        unsubRunDeleted();
        unsubResources();
        unsubHostFrame();
        captureLanFrame = () => {};
        desktopMedia.close();
        void lan.shutdown().then(resolveHost);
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
        getSubscribedSessionKey: () => subscribedSessionKey,
        setSubscribedSessionKey: (next) => { subscribedSessionKey = next; },
        setLanSession: (next) => { lanSession = next; },
        emitFrame,
        rawStdoutWrite,
        emitEventsBatched,
        replayRunEvents: async () => {},
        refreshLanRecentRuns,
        broadcastRunsUpdated,
        broadcastModelsUpdated,
        buildSnapshot,
        desktopMedia,
        loadRawRunSnapshot,
        redactLanText: projector.redact,
        getProfileDirs,
        readProfileDoc,
        isWorker: false,
      });

      const dispatchLanRpc = createLanRpcDispatcher({
        bridge,
        artifacts,
        projector,
        handleRpc,
        refreshLanRecentRuns,
        buildLanRunSnapshot,
      });

      lan = createLanServer({
        configPath: join(process.env.CLAWMINIONS_DIR?.trim() || join(homedir(), '.clawminions'), 'desktop-lan.json'),
        workspace: () => bridge.workspace,
        workspaceKeyFor: bridge.workspaceKeyFor,
        attachmentAccess: artifacts.attachments,
        redactAttachment: projector.redact,
        resolveWorkspace: (params = {}) => {
          const target = bridge.resolveEntry({
            sessionKey: typeof params.sessionKey === 'string' && params.sessionKey.trim() ? params.sessionKey.trim() : undefined,
            workspaceKey: typeof params.workspaceKey === 'string' && params.workspaceKey.trim() ? params.workspaceKey.trim() : undefined,
            runId: typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined,
            allowUnregisteredPath: false,
          });
          return target.entry.workspace;
        },
        getSessionId: sessionId,
        getSnapshot: () => [
          lanReady && { ...lanReady, payload: { ...lanReady.payload, runDir: bridge.runDir } },
          ...lanEvents,
          lanSession,
        ].filter(Boolean),
        getRunsMeta: (opts) => buildLanRunsMeta(opts),
        getRunSnapshot: (targetId, opts) => buildLanRunSnapshot(targetId, opts),
        dispatch: dispatchLanRpc,
      });

      // LAN restores the persisted global preference before the bridge becomes ready.
      try {
        await lan.restore();
      } catch (error) {
        emitFrame({ type: 'bridge_error', error: `LAN 服务恢复失败：${error instanceof Error ? error.message : String(error)}` });
      }
      emitFrame({ type: 'ready', payload: initialReadyPayload });
      rl.on('line', async (line) => {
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
        void handleRpc(msg, false);
      });
    });
  };

  try {
    await runDesktopHost(workspaceHost.bridge);
  } finally {
    await workspaceHost.stop();
  }
}

boot().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  emitFrame({ type: 'bridge_error', error: message, fatal: true });
  process.stderr.write(`ClawMinions Desktop Bridge fatal error: ${message}\n`);
  process.exitCode = 1;
});
