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
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { networkInterfaces } from 'node:os';
import { createLanServer } from './lan/index.mjs';
import {
  sameWorkspace,
  safeResolveRunDir,
  getFileDiff,
  readWorkspaceFile,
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
import { sanitizeProfileId, fetchRemoteModels } from './remote-models.mjs';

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

      const handleRpc = async (msg, remote = false) => {
        const { id, method, params = {} } = msg;
        try {
          let result;
          switch (method) {
            case 'getLanStatus':
              result = lanStatus(); break;
            case 'startLan':
              await refreshLanRecentRuns(false);
              await lan.start(); result = lanStatus(); break;
            case 'stopLan':
              await lan.stop(); result = lanStatus(); break;
            case 'rotateLanPairing':
              lan.rotatePairing(); result = lanStatus(); break;
            case 'revokeLanClient':
              lan.revoke(String(params.clientId ?? '')); result = lanStatus(); break;
            case 'ping':
              result = { ok: true };
              break;
            case 'getSnapshot':
              result = await buildSnapshot();
              break;
            case 'getRunSnapshot': {
              const raw = await loadRawRunSnapshot(params.runId ?? params.runIdOrDir);
              result = {
                runId: raw.runId,
                runDir: raw.runDir,
                ...(raw.state ? { state: slimStateForUi(raw.state) } : {}),
                events: raw.events,
                lastSeq: computeEventsLastSeq(raw.events, raw.lastSeq),
                running: Boolean(raw.running),
              };
              break;
            }
            case 'subscribeRun': {
              const rawTarget = params.runId;
              const nextRunId = typeof rawTarget === 'string' && rawTarget.trim() ? rawTarget.trim() : null;
              subscribedRunId = nextRunId;
              let resyncRequired = false;
              const sinceSeq = typeof params.sinceSeq === 'number' && Number.isSafeInteger(params.sinceSeq) && params.sinceSeq >= 0
                ? params.sinceSeq
                : null;
              if (nextRunId && sinceSeq !== null) {
                let delta;
                if (typeof bridge.getRunEventsSince === 'function') {
                  delta = bridge.getRunEventsSince(nextRunId, sinceSeq);
                }
                if (Array.isArray(delta)) {
                  if (delta.length > 0) {
                    rawStdoutWrite(`${JSON.stringify({ type: 'events_batch', runId: nextRunId, events: delta, replay: false })}\n`);
                  }
                } else {
                  try {
                    const raw = await loadRawRunSnapshot(nextRunId);
                    const missed = Array.isArray(raw.events)
                      ? raw.events.filter((ev) => typeof ev?.seq === 'number' && ev.seq > sinceSeq)
                      : [];
                    if (missed.length > 0) {
                      rawStdoutWrite(`${JSON.stringify({ type: 'events_batch', runId: nextRunId, events: missed, replay: false })}\n`);
                    } else if (computeEventsLastSeq(raw.events, raw.lastSeq) > sinceSeq) {
                      resyncRequired = true;
                    }
                  } catch {
                    resyncRequired = true;
                  }
                }
              }
              result = { ok: true, runId: subscribedRunId, ...(resyncRequired ? { resyncRequired: true } : {}) };
              break;
            }
            case 'startGoal': {
              if (!bridge.startGoal) throw new Error('startGoal unavailable');
              if (typeof params.goal !== 'string' || !params.goal.trim() || params.goal.length > 20000) throw new Error('Invalid goal');
              const detached = remote || params.detached === true;
              const createdRunId = await bridge.startGoal(params.goal.trim(), detached ? { detached: true } : undefined);
              const resolvedRunId = typeof createdRunId === 'string' && createdRunId ? createdRunId : sessionId();
              result = { ok: true, ...(resolvedRunId ? { runId: resolvedRunId } : {}), ...(bridge.runDir ? { runDir: bridge.runDir } : {}) };
              break;
            }
            case 'startNewSession':
              if (!bridge.startNewSession) throw new Error('startNewSession unavailable');
              if (params.goal !== undefined && (typeof params.goal !== 'string' || params.goal.length > 20000)) throw new Error('Invalid goal');
              await bridge.startNewSession(typeof params.goal === 'string' && params.goal.trim() ? params.goal.trim() : undefined);
              result = { ok: true };
              break;
            case 'replyQuestion': {
              const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
              void Promise.resolve(bridge.replyQuestion(String(params.answer ?? ''), targetRunId)).catch((err) => {
                emitFrame({
                  type: 'bridge_error',
                  ...(targetRunId ? { runId: targetRunId } : {}),
                  error: err instanceof Error ? err.message : String(err),
                });
              });
              result = { ok: true, ...(targetRunId ? { runId: targetRunId } : {}) };
              break;
            }
            case 'continueRun': {
              const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
              const detached = remote || params.detached === true || Boolean(targetRunId);
              void bridge.continueRun(
                String(params.followUp ?? ''),
                {
                  ...(typeof params.maxTokens === 'number' ? { maxTokens: params.maxTokens } : {}),
                  ...(typeof params.maxTurns === 'number' ? { maxTurns: params.maxTurns } : {}),
                  ...(params.targetId ? { targetId: String(params.targetId) } : {}),
                  ...(params.onlyTarget === true ? { onlyTarget: true } : {}),
                  ...(targetRunId ? { runId: targetRunId } : {}),
                  ...(detached ? { detached: true } : {}),
                },
              ).catch((err) => {
                emitFrame({
                  type: 'bridge_error',
                  ...(targetRunId ? { runId: targetRunId } : {}),
                  error: err instanceof Error ? err.message : String(err),
                });
              });
              result = { ok: true, ...(targetRunId ? { runId: targetRunId } : {}) };
              break;
            }
            case 'sendFromUser': {
              const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
              bridge.sendFromUser(
                String(params.content ?? ''),
                params.targetId ? String(params.targetId) : undefined,
                targetRunId,
              );
              result = { ok: true, ...(targetRunId ? { runId: targetRunId } : {}) };
              break;
            }
            case 'stop': {
              const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
              bridge.stop(params.reason ? String(params.reason) : 'Stopped by user', targetRunId);
              result = { ok: true, ...(targetRunId ? { runId: targetRunId } : {}) };
              break;
            }
            case 'stopMinion': {
              if (!bridge.stopMinion) throw new Error('stopMinion unavailable');
              const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
              const targetId = String(params.targetId ?? '').trim();
              if (!targetId) throw new Error('targetId is required');
              result = await bridge.stopMinion(
                targetId,
                params.reason ? String(params.reason) : 'Stopped by user',
                targetRunId,
              );
              break;
            }
            case 'retryMinion': {
              if (!bridge.retryMinion) throw new Error('retryMinion unavailable');
              const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
              const targetId = String(params.targetId ?? '').trim();
              if (!targetId) throw new Error('targetId is required');
              void Promise.resolve(bridge.retryMinion(targetId, targetRunId)).catch((err) => {
                emitFrame({
                  type: 'bridge_error',
                  ...(targetRunId ? { runId: targetRunId } : {}),
                  error: err instanceof Error ? err.message : String(err),
                });
              });
              result = { ok: true, minionId: targetId, ...(targetRunId ? { runId: targetRunId } : {}) };
              break;
            }
            case 'compactMinion': {
              if (!bridge.compactMinion) throw new Error('compactMinion unavailable');
              const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
              const targetId = typeof params.targetId === 'string' && params.targetId.trim() ? params.targetId.trim() : undefined;
              result = await bridge.compactMinion(targetId, {
                ...(targetRunId ? { runId: targetRunId } : {}),
                ...(params.resumeAfter === true ? { resumeAfter: true } : {}),
              });
              break;
            }
            case 'exportRunArchive': {
              if (remote) throw new Error('exportRunArchive is only available on desktop');
              const runId = String(params.runId ?? '').trim();
              if (!runId) throw new Error('runId is required');
              const explicitDir = typeof params.directory === 'string' && params.directory.trim() ? params.directory.trim() : undefined;
              const archive = typeof bridge.exportRunArchive === 'function'
                ? await bridge.exportRunArchive(runId, explicitDir)
                : typeof claw.exportRunArchive === 'function'
                  ? await (async () => {
                      if (typeof bridge.flushSession === 'function') {
                        await bridge.flushSession(explicitDir || runId).catch(() => {});
                      }
                      return claw.exportRunArchive({
                        workspace: bridge.workspace,
                        runId,
                        ...(explicitDir ? { directory: explicitDir } : {}),
                        appVersion: bridge.appVersion,
                      });
                    })()
                  : (() => { throw new Error('exportRunArchive unavailable'); })();
              const suggestedName = `${runId.replace(/[^a-zA-Z0-9._-]+/g, '-')}.clawrun.json`;
              const outputPath = typeof params.outputPath === 'string' && params.outputPath.trim() ? resolve(params.outputPath.trim()) : '';
              if (outputPath) {
                await mkdir(dirname(outputPath), { recursive: true });
                const tmpPath = `${outputPath}.tmp-${process.pid}-${Date.now()}`;
                await writeFile(tmpPath, `${JSON.stringify(archive, null, 2)}\n`, 'utf8');
                try {
                  const { rename } = await import('node:fs/promises');
                  await rename(tmpPath, outputPath);
                } catch {
                  await writeFile(outputPath, `${JSON.stringify(archive, null, 2)}\n`, 'utf8');
                  await unlink(tmpPath).catch(() => {});
                }
                result = { ok: true, path: outputPath, runId: archive.runId || runId, suggestedName };
              } else {
                result = { ok: true, archive, runId: archive.runId || runId, suggestedName };
              }
              break;
            }
            case 'importRunArchive': {
              if (remote) throw new Error('importRunArchive is only available on desktop');
              let archivePayload = params.archive;
              const filePath = typeof params.filePath === 'string' && params.filePath.trim() ? resolve(params.filePath.trim()) : '';
              if (filePath) {
                const rawText = await readFile(filePath, 'utf8');
                archivePayload = JSON.parse(rawText);
              }
              if (!archivePayload || typeof archivePayload !== 'object') {
                throw new Error('archive or filePath is required');
              }
              const summary = typeof bridge.importRunArchive === 'function'
                ? await bridge.importRunArchive(archivePayload)
                : typeof claw.importRunArchive === 'function'
                  ? await claw.importRunArchive({ workspace: bridge.workspace, archive: archivePayload })
                  : (() => { throw new Error('importRunArchive unavailable'); })();
              await broadcastRunsUpdated();
              result = { ok: true, run: summary };
              break;
            }
            case 'listRecentRuns':
              result = bridge.listRecentRuns ? await bridge.listRecentRuns() : [];
              break;
            case 'listWorkspacesRuns':
            case 'listWorkspaceRuns': {
              const rawList = Array.isArray(params.workspaces) ? params.workspaces : [];
              const unique = [];
              const seen = new Set();
              for (const item of [bridge.workspace, ...rawList]) {
                if (typeof item !== 'string' || !item.trim()) continue;
                const normalized = resolve(item.trim());
                const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
                if (seen.has(key)) continue;
                seen.add(key);
                unique.push(normalized);
              }
              result = await Promise.all(
                unique.map(async (wsPath) => {
                  const runs = typeof claw.listRecentRuns === 'function'
                    ? await claw.listRecentRuns(wsPath).catch(() => [])
                    : wsPath === bridge.workspace && bridge.listRecentRuns
                      ? await bridge.listRecentRuns().catch(() => [])
                      : [];
                  return { workspace: wsPath, name: basename(wsPath) || wsPath, runs };
                }),
              );
              break;
            }
            case 'switchSessionToRun': {
              if (!bridge.switchSessionToRun) throw new Error('switchSessionToRun unavailable');
              const runIdOrDir = String(params.runIdOrDir ?? 'latest');
              const liveEvents = bridge.getSessionReplayEvents ? bridge.getSessionReplayEvents(runIdOrDir) : undefined;
              if (liveEvents) {
                if (liveEvents.length > 0) emitEventsBatched(liveEvents, true);
                await bridge.switchSessionToRun(runIdOrDir);
                lanSession = projectLanSessionSnapshot({}, sessionId());
                result = { ok: true, runDir: bridge.runDir };
                break;
              }
              let resolvedDir = '';
              if (typeof claw.resolveRunDirectory === 'function') {
                resolvedDir = await claw.resolveRunDirectory(runIdOrDir, bridge.workspace).catch(() => '');
              }
              if (resolvedDir) await replayRunEvents(resolvedDir);
              await bridge.switchSessionToRun(runIdOrDir);
              lanSession = projectLanSessionSnapshot({}, sessionId());
              result = { ok: true, runDir: bridge.runDir || resolvedDir };
              break;
            }
            case 'deleteRun': {
              const targetWorkspace = typeof params.workspace === 'string' && params.workspace.trim()
                ? resolve(params.workspace.trim())
                : bridge.workspace;
              const runId = String(params.runId ?? '').trim();
              const explicitDir = typeof params.directory === 'string' && params.directory.trim() ? params.directory.trim() : '';
              const targetDir = safeResolveRunDir(targetWorkspace, runId, explicitDir);
              let wasActive = false;
              if (sameWorkspace(targetWorkspace, bridge.workspace) && bridge.stopSession) {
                wasActive = await bridge.stopSession(runId || targetDir, 'Session deleted');
              }
              if (existsSync(targetDir)) {
                await rm(targetDir, { recursive: true, force: true });
              }
              if (runId && typeof claw.removeRunIndexEntry === 'function') {
                await claw.removeRunIndexEntry(targetWorkspace, runId).catch(() => {});
              }
              for (const latestFile of [
                join(targetWorkspace, '.clawminions', 'latest.json'),
                join(targetWorkspace, '.claw', 'latest.json'),
              ]) {
                if (!existsSync(latestFile)) continue;
                try {
                  const latest = JSON.parse(await readFile(latestFile, 'utf8'));
                  const latestMatch =
                    (runId && latest?.runId === runId) ||
                    (typeof latest?.directory === 'string' && sameWorkspace(latest.directory, targetDir));
                  if (latestMatch) await unlink(latestFile).catch(() => {});
                } catch { /* ignore corrupt latest.json */ }
              }
              if (runId && sameWorkspace(targetWorkspace, bridge.workspace)) {
                artifacts.removeRun(runId);
                if (subscribedRunId === runId) subscribedRunId = null;
                emitFrame({ type: 'run_deleted', runId });
              }
              result = { ok: true, wasActive };
              break;
            }
            case 'listModelProfiles':
              result = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
              break;
            case 'getModelProfileRaw': {
              const id = String(params.id ?? '').trim();
              const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
              const found = profiles.find((p) => p.id === id);
              if (!found) throw new Error(`未找到配置 "${id}"`);
              result = {
                id: found.id,
                source: found.source,
                filePath: found.filePath,
                active: found.active,
                raw: await readProfileDoc(found.filePath),
              };
              break;
            }
            case 'saveModelProfile': {
              const scope = params.scope === 'project' ? 'project' : 'global';
              const payload = params.profile;
              if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
                throw new Error('模型配置内容无效');
              }
              const { globalDir, projectDir } = getProfileDirs();
              let savedId;
              let savedFilePath;
              if (typeof claw.saveModelProfileFile === 'function') {
                const saved = await claw.saveModelProfileFile({
                  globalDir,
                  projectDir,
                  scope,
                  id: String(params.id ?? ''),
                  raw: payload,
                  keepExistingApiKey: params.keepExistingApiKey === true,
                  overwrite: true,
                  ...(typeof params.previousId === 'string' && params.previousId.trim() ? { previousId: params.previousId.trim() } : {}),
                  ...(params.previousScope === 'project' || params.previousScope === 'global' ? { previousScope: params.previousScope } : {}),
                });
                savedId = saved.id;
                savedFilePath = saved.filePath;
              } else {
                savedId = sanitizeProfileId(params.id);
                const modelsDir = join(scope === 'project' ? projectDir : globalDir, 'models');
                savedFilePath = join(modelsDir, `${savedId}.json`);
                if (typeof claw.parseModelProfileObject === 'function') {
                  claw.parseModelProfileObject(savedId, payload, savedFilePath, scope);
                }
                await mkdir(modelsDir, { recursive: true });
                const oldJsonc = join(modelsDir, `${savedId}.jsonc`);
                if (existsSync(oldJsonc) && savedFilePath !== oldJsonc) await unlink(oldJsonc).catch(() => {});
                if (typeof params.previousId === 'string' && params.previousId.trim() && params.previousId.trim() !== savedId) {
                  const prevBase = params.previousScope === 'project' ? projectDir : globalDir;
                  for (const ext of ['.json', '.jsonc']) {
                    const prevPath = join(prevBase, 'models', `${params.previousId.trim()}${ext}`);
                    if (existsSync(prevPath)) await unlink(prevPath).catch(() => {});
                  }
                }
                await writeFile(savedFilePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
              }
              if (bridge.reloadResources) await bridge.reloadResources();
              if (params.activate && bridge.switchModelProfile) await bridge.switchModelProfile(savedId);
              const nextProfiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
              emitFrame({
                type: 'models_updated',
                models: bridge.models,
                profiles: nextProfiles,
                limits: bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined,
                resources: bridge.getResourceStatus ? bridge.getResourceStatus() : undefined,
              });
              result = { id: savedId, filePath: savedFilePath, profiles: nextProfiles };
              break;
            }
            case 'deleteModelProfile': {
              const id = String(params.id ?? '').trim();
              const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
              const found = profiles.find((p) => p.id === id);
              if (!found) throw new Error(`未找到配置 "${id}"`);
              if (found.source === 'config') throw new Error('无法删除通过 --config 指定的单文件配置');
              if (typeof claw.deleteModelProfileFile === 'function' && (found.source === 'global' || found.source === 'project')) {
                const { globalDir, projectDir } = getProfileDirs();
                await claw.deleteModelProfileFile({ globalDir, projectDir, scope: found.source, id: found.id });
              } else {
                await unlink(found.filePath);
              }
              if (bridge.reloadResources) await bridge.reloadResources();
              const nextProfiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
              emitFrame({
                type: 'models_updated',
                models: bridge.models,
                profiles: nextProfiles,
                limits: bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined,
                resources: bridge.getResourceStatus ? bridge.getResourceStatus() : undefined,
              });
              result = { ok: true, profiles: nextProfiles };
              break;
            }
            case 'fetchRemoteModels':
              result = await fetchRemoteModels(params, claw.redactSecrets);
              break;
            case 'switchModelProfile': {
              if (!bridge.switchModelProfile) throw new Error('switchModelProfile unavailable');
              const switchOptions = typeof params.syncAllModels === 'boolean'
                ? { syncAllModels: params.syncAllModels }
                : undefined;
              const profile = await bridge.switchModelProfile(String(params.profileId ?? ''), switchOptions);
              emitFrame({
                type: 'models_updated',
                models: bridge.models,
                profiles: bridge.listModelProfiles ? bridge.listModelProfiles() : [],
                limits: bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined,
                resources: bridge.getResourceStatus ? bridge.getResourceStatus() : undefined,
              });
              result = profile;
              break;
            }
            case 'getLimitsConfig':
              result = bridge.getLimitsConfig ? bridge.getLimitsConfig() : {};
              break;
            case 'updateLimitsConfig': {
              if (!bridge.updateLimitsConfig) throw new Error('updateLimitsConfig unavailable');
              const updated = await bridge.updateLimitsConfig(params.patch ?? {}, Boolean(params.persist));
              emitFrame({
                type: 'models_updated',
                models: bridge.models,
                profiles: bridge.listModelProfiles ? bridge.listModelProfiles() : [],
                limits: updated,
                resources: bridge.getResourceStatus ? bridge.getResourceStatus() : undefined,
              });
              result = updated;
              break;
            }
            case 'getCompactConfig':
              result = bridge.getCompactConfig ? bridge.getCompactConfig() : null;
              break;
            case 'updateCompactConfig': {
              if (!bridge.updateCompactConfig) throw new Error('updateCompactConfig unavailable');
              const scope = params.scope === 'project' ? 'project' : 'global';
              const value = params.value && typeof params.value === 'object' && !Array.isArray(params.value) ? params.value : {};
              result = await bridge.updateCompactConfig(scope, value);
              break;
            }
            case 'getResourceStatus':
              result = bridge.getResourceStatus ? bridge.getResourceStatus() : null;
              break;
            case 'toggleResource': {
              if (!bridge.toggleResource) throw new Error('toggleResource unavailable');
              const toggled = await bridge.toggleResource(
                params.kind,
                String(params.id ?? ''),
                typeof params.enabled === 'boolean' ? params.enabled : undefined,
              );
              broadcastModelsUpdated(toggled.resources);
              result = toggled;
              break;
            }
            case 'reloadResources': {
              if (!bridge.reloadResources) throw new Error('reloadResources unavailable');
              const resources = await bridge.reloadResources();
              broadcastModelsUpdated(resources);
              result = resources;
              break;
            }
            case 'runPluginCommand': {
              if (!bridge.runPluginCommand) throw new Error('runPluginCommand unavailable');
              result = await bridge.runPluginCommand(String(params.name ?? ''), String(params.args ?? ''));
              break;
            }
            case 'expandSkillCommand':
            case 'expandSkill': {
              const fn = bridge.expandSkillCommand ?? bridge.expandSkill;
              if (!fn) throw new Error('expandSkillCommand unavailable');
              result = await fn(
                String(params.skillName ?? params.name ?? ''),
                params.taskText !== undefined ? String(params.taskText) : (params.args !== undefined ? String(params.args) : undefined),
              );
              break;
            }
            case 'exportTraceReport': {
              if (!bridge.exportTraceReport) throw new Error('exportTraceReport unavailable');
              result = {
                path: await bridge.exportTraceReport(
                  params.outputPath ? String(params.outputPath) : undefined,
                  typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined,
                ),
              };
              break;
            }
            case 'getFileDiff':
              result = await getFileDiff(bridge.workspace, String(params.path ?? ''));
              break;
            case 'readWorkspaceFile':
              result = await readWorkspaceFile(bridge.workspace, String(params.path ?? ''));
              break;
            case 'listGitChangedFiles':
              result = await listGitChangedFiles(bridge.workspace);
              break;
            case 'checkForUpdates': {
              const currentVersion = typeof params.currentVersion === 'string' && params.currentVersion.trim()
                ? params.currentVersion.trim()
                : undefined;
              if (typeof claw.checkForUpdates !== 'function') {
                result = {
                  status: 'error',
                  currentVersion: currentVersion ?? '0.2.0',
                  updateAvailable: false,
                  releaseUrl: 'https://github.com/clawminions/ClawMinions/releases',
                  assets: [],
                  checkedAt: new Date().toISOString(),
                  error: 'checkForUpdates unavailable in current SDK',
                };
              } else {
                result = await claw.checkForUpdates({ currentVersion });
              }
              break;
            }
            default:
              throw new Error(`Unknown bridge RPC method: ${method}`);
          }
          if (remote) return result;
          emitFrame({ type: 'response', id, ok: true, result });
        } catch (err) {
          if (remote) throw err;
          emitFrame({ type: 'response', id, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      };

      lan = createLanServer({
        workspace: () => bridge.workspace,
        getSessionId: sessionId,
        getSnapshot: () => [lanReady && { ...lanReady, payload: { ...lanReady.payload, runDir: bridge.runDir } }, ...lanEvents, lanSession].filter(Boolean),
        getRunsMeta: () => buildLanRunsMeta(),
        getRunSnapshot: (targetRunId) => buildLanRunSnapshot(targetRunId),
        dispatch: async (method, params = {}) => {
          const allowed = new Set([
            'listRecentRuns',
            'getRunSnapshot',
            'switchSessionToRun',
            'deleteRun',
            'replyQuestion',
            'continueRun',
            'sendFromUser',
            'stop',
            'stopMinion',
            'retryMinion',
            'compactMinion',
            'startNewSession',
            'startGoal',
            'readWorkspaceFile',
            'getFileDiff',
            'listGitChangedFiles',
            'listModelProfiles',
            'getModelProfileRaw',
            'switchModelProfile',
            'saveModelProfile',
            'deleteModelProfile',
            'fetchRemoteModels',
            'getLimitsConfig',
            'updateLimitsConfig',
            'getCompactConfig',
            'updateCompactConfig',
            'getResourceStatus',
            'toggleResource',
            'reloadResources',
            'checkForUpdates',
          ]);
          if (!allowed.has(method)) {
            const error = new Error(`Method not allowed over LAN: ${method}`);
            error.status = 403;
            throw error;
          }
          if (Object.keys(params).some((key) => ['workspace', 'workspaces', 'runDir', 'outputPath', 'directory'].includes(key))) {
            throw new Error('Workspace overrides are forbidden');
          }
          if (method === 'startGoal' || method === 'startNewSession') {
            if (Object.keys(params).some((key) => key !== 'goal' && key !== 'detached')) {
              throw new Error('Unsupported session parameters');
            }
          }
          if (method === 'listRecentRuns') {
            return projector.projectLanRecentRuns(await refreshLanRecentRuns(false));
          }
          if (method === 'getRunSnapshot') {
            return await buildLanRunSnapshot(String(params.runId ?? params.runIdOrDir ?? ''));
          }
          if (method === 'switchSessionToRun') {
            const runId = String(params.runIdOrDir ?? '').trim();
            const runs = await refreshLanRecentRuns(false);
            if (!runId || !runs.some((r) => r.runId === runId)) throw new Error('Unknown session in this workspace');
            return await handleRpc({ method, params: { runIdOrDir: runId } }, true);
          }
          if (method === 'deleteRun') {
            const runId = String(params.runId ?? '').trim();
            if (!runId || !/^[a-zA-Z0-9._-]+$/.test(runId)) throw new Error('Invalid run id');
            const res = await handleRpc({ method: 'deleteRun', params: { runId } }, true);
            return { ok: Boolean(res?.ok), wasActive: Boolean(res?.wasActive) };
          }
          if (method === 'readWorkspaceFile' || method === 'getFileDiff') {
            const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
            const path = await artifacts.assertAllowed(bridge.workspace, String(params.path ?? ''), targetRunId);
            if (method === 'readWorkspaceFile') {
              const file = await readWorkspaceFile(bridge.workspace, path);
              file.content = projector.redact(file.content);
              return file;
            }
            const diffResult = await getFileDiff(bridge.workspace, path);
            const safeLines = Array.isArray(diffResult?.lines) ? diffResult.lines.map((line) => projector.redact(String(line))) : [];
            return {
              path: diffResult?.path ?? path,
              op: diffResult?.op ?? 'M',
              isDiff: Boolean(diffResult?.isDiff),
              lines: safeLines,
              truncated: Boolean(diffResult?.truncated),
              additions: Number(diffResult?.additions) || 0,
              deletions: Number(diffResult?.deletions) || 0,
            };
          }
          if (method === 'listGitChangedFiles') {
            const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
            const files = await listGitChangedFiles(bridge.workspace);
            const approved = [];
            for (const file of files) {
              try {
                await artifacts.assertAllowed(bridge.workspace, file.path, targetRunId);
                approved.push(file);
              } catch { /* skip non-artifact files */ }
            }
            return approved;
          }
          if (method === 'listModelProfiles') {
            const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
            return projector.projectLanProfiles(profiles);
          }
          if (method === 'getModelProfileRaw') {
            const rawPayload = await handleRpc({ method: 'getModelProfileRaw', params: { id: String(params.id ?? '') } }, true);
            return projector.projectLanRawProfilePayload(rawPayload);
          }
          if (method === 'switchModelProfile') {
            const switched = await handleRpc({
              method: 'switchModelProfile',
              params: {
                profileId: String(params.profileId ?? ''),
                ...(typeof params.syncAllModels === 'boolean' ? { syncAllModels: params.syncAllModels } : {}),
              },
            }, true);
            return projector.projectLanProfiles(switched ? [switched] : [])[0] ?? { ok: true };
          }
          if (method === 'saveModelProfile') {
            const nextProfile = params.profile && typeof params.profile === 'object' && !Array.isArray(params.profile)
              ? structuredClone(params.profile)
              : null;
            if (!nextProfile) throw new Error('Invalid model profile payload');
            if (params.keepExistingApiKey === true && typeof claw.saveModelProfileFile !== 'function') {
              const lookupId = String(params.previousId ?? params.id ?? '').trim();
              if (lookupId) {
                const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
                const existing = profiles.find((p) => p.id === lookupId);
                if (existing?.filePath && existsSync(existing.filePath)) {
                  const oldDoc = await readProfileDoc(existing.filePath);
                  if (oldDoc && typeof oldDoc === 'object') {
                    if (!nextProfile.apiKey && !nextProfile.apiKeyEnv && typeof oldDoc.apiKey === 'string' && oldDoc.apiKey.trim()) {
                      nextProfile.apiKey = oldDoc.apiKey;
                    }
                    if (nextProfile.models && typeof nextProfile.models === 'object' && oldDoc.models && typeof oldDoc.models === 'object') {
                      for (const [alias, entry] of Object.entries(nextProfile.models)) {
                        const prevEntry = oldDoc.models[alias];
                        if (entry && typeof entry === 'object' && !entry.apiKey && !entry.apiKeyEnv && prevEntry && typeof prevEntry.apiKey === 'string' && prevEntry.apiKey.trim()) {
                          entry.apiKey = prevEntry.apiKey;
                        }
                      }
                    }
                  }
                }
              }
            }
            const saved = await handleRpc({
              method: 'saveModelProfile',
              params: {
                id: params.id,
                scope: params.scope,
                profile: nextProfile,
                keepExistingApiKey: params.keepExistingApiKey === true,
                activate: Boolean(params.activate),
                ...(typeof params.previousId === 'string' ? { previousId: params.previousId } : {}),
                ...(typeof params.previousScope === 'string' ? { previousScope: params.previousScope } : {}),
              },
            }, true);
            return {
              id: saved?.id,
              profiles: projector.projectLanProfiles(saved?.profiles ?? []),
            };
          }
          if (method === 'deleteModelProfile') {
            const deleted = await handleRpc({ method: 'deleteModelProfile', params: { id: String(params.id ?? '') } }, true);
            return { ok: Boolean(deleted?.ok), profiles: projector.projectLanProfiles(deleted?.profiles ?? []) };
          }
          if (method === 'fetchRemoteModels') {
            const fetchParams = {
              protocol: params.protocol,
              baseUrl: params.baseUrl,
              ...(typeof params.apiKey === 'string' && params.apiKey.trim() ? { apiKey: params.apiKey.trim() } : {}),
              ...(typeof params.apiKeyEnv === 'string' && params.apiKeyEnv.trim() ? { apiKeyEnv: params.apiKeyEnv.trim() } : {}),
            };
            if (!fetchParams.apiKey && !fetchParams.apiKeyEnv && typeof params.profileId === 'string' && params.profileId.trim()) {
              const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
              const existing = profiles.find((p) => p.id === params.profileId.trim());
              if (existing?.filePath && existsSync(existing.filePath)) {
                try {
                  const oldDoc = await readProfileDoc(existing.filePath);
                  if (typeof oldDoc?.apiKey === 'string' && oldDoc.apiKey.trim()) {
                    fetchParams.apiKey = oldDoc.apiKey.trim();
                  } else if (typeof oldDoc?.apiKeyEnv === 'string' && oldDoc.apiKeyEnv.trim()) {
                    fetchParams.apiKeyEnv = oldDoc.apiKeyEnv.trim();
                  }
                } catch { /* ignore unreadable profile */ }
              }
            }
            const fetched = await handleRpc({ method: 'fetchRemoteModels', params: fetchParams }, true);
            return {
              models: Array.isArray(fetched?.models) ? fetched.models : [],
              endpointUsed: typeof fetched?.endpointUsed === 'string' ? projector.redact(fetched.endpointUsed) : '',
            };
          }
          if (method === 'getLimitsConfig') {
            return await handleRpc({ method: 'getLimitsConfig', params: {} }, true);
          }
          if (method === 'updateLimitsConfig') {
            const updated = await handleRpc({
              method: 'updateLimitsConfig',
              params: { patch: params.patch ?? {}, persist: Boolean(params.persist) },
            }, true);
            if (lanReady && updated && typeof updated === 'object') {
              lanReady.payload.limits = updated;
              lan?.publish({ type: 'models_updated', models: lanReady.payload.models, limits: updated });
            }
            return updated;
          }
          if (method === 'getCompactConfig') {
            const cfg = await handleRpc({ method: 'getCompactConfig', params: {} }, true);
            return projector.projectLanCompactSettings(cfg);
          }
          if (method === 'updateCompactConfig') {
            await handleRpc({ method: 'updateCompactConfig', params: { scope: params.scope, value: params.value } }, true);
            const cfg = await handleRpc({ method: 'getCompactConfig', params: {} }, true);
            return projector.projectLanCompactSettings(cfg);
          }
          if (method === 'getResourceStatus') {
            const res = await handleRpc({ method: 'getResourceStatus', params: {} }, true);
            return projector.projectLanResources(res);
          }
          if (method === 'toggleResource') {
            const toggled = await handleRpc({
              method: 'toggleResource',
              params: {
                kind: params.kind,
                id: String(params.id ?? ''),
                ...(typeof params.enabled === 'boolean' ? { enabled: params.enabled } : {}),
              },
            }, true);
            return {
              id: toggled?.id,
              kind: toggled?.kind,
              enabled: Boolean(toggled?.enabled),
              resources: projector.projectLanResources(toggled?.resources),
            };
          }
          if (method === 'reloadResources') {
            const res = await handleRpc({ method: 'reloadResources', params: {} }, true);
            return projector.projectLanResources(res);
          }
          if (method === 'checkForUpdates') {
            return await handleRpc({
              method: 'checkForUpdates',
              params: typeof params.currentVersion === 'string' && params.currentVersion.trim()
                ? { currentVersion: params.currentVersion.trim() }
                : {},
            }, true);
          }
          return await handleRpc({ method, params }, true);
        },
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
        void handleRpc(msg);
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
