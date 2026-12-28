import { initialView, syncPricingView, type Prices, type RawEvent, type RunView } from '@claw-view';
import { MOBILE_APP_VERSION } from './version';
import { projectEvent } from './projectEvent';
import { hydrateRuntimeSnapshot } from './runtimeSnapshot';
import type {
  ConnectionStatus,
  Credentials,
  LanFrame,
  LanRunSnapshot,
  LanRunsMeta,
  LanWorkspaceSummary,
  LimitsConfig,
  ModelProfileInfo,
  RecentRun,
  ResourceStatusSummary,
} from '../types/lan';

export const SESSION_KEY_RE = /^(ws_[0-9a-f]{16})__([a-zA-Z0-9._-]+)$/;

export function parseSessionKey(value?: string | null): { workspaceKey: string; runId: string } | null {
  if (typeof value !== 'string') return null;
  const match = SESSION_KEY_RE.exec(value.trim());
  if (!match || !match[1] || !match[2]) return null;
  return { workspaceKey: match[1], runId: match[2] };
}

export interface ConnectionState {
  status: ConnectionStatus;
  error: string | null;
  credentials: Credentials | null;
  address: string;
  activeRunId: string;
  activeSessionKey: string;
  activeWorkspaceKey: string;
  activeWorkspaceName: string;
  view: RunView;
  revision: number;
  recentRuns: RecentRun[];
  runningRunIds: string[];
  runningSessionKeys: string[];
  workspaces: LanWorkspaceSummary[];
  loadingRuns: boolean;
  runsError: string | null;
  switchingSession: boolean;
  projectName: string;
  appVersion: string;
  profiles: ModelProfileInfo[];
  limits: LimitsConfig;
  resources: ResourceStatusSummary | null;
  canControl: boolean;
  canSend: boolean;
}

export interface StreamProjectionContext {
  state: ConnectionState;
  prices: Prices;
  sequence: number;
  /** Per-run event cursor, distinct from the global LAN frame sequence. */
  snapshotLastSeq?: number;
  onActiveRunDeleted: () => void;
}

export function createInitialConnectionState(
  credentials: Credentials | null = null,
  fallbackAddress = '',
): ConnectionState {
  return {
    status: 'disconnected',
    error: null,
    credentials,
    address: credentials?.address || fallbackAddress,
    activeRunId: '',
    activeSessionKey: '',
    activeWorkspaceKey: '',
    activeWorkspaceName: '',
    view: initialView(),
    revision: 0,
    recentRuns: [],
    runningRunIds: [],
    runningSessionKeys: [],
    workspaces: [],
    loadingRuns: false,
    runsError: null,
    switchingSession: false,
    projectName: '',
    appVersion: MOBILE_APP_VERSION,
    profiles: [],
    limits: {},
    resources: null,
    canControl: false,
    canSend: false,
  };
}

export function isModelDeltaFrame(frame: LanFrame): boolean {
  if (frame.type === 'event' && frame.event) {
    return (frame.event as { type?: string }).type === 'model.delta';
  }
  if (frame.type === 'events_batch' && Array.isArray(frame.events) && frame.events.length > 0) {
    return frame.events.every(ev => (ev as { type?: string })?.type === 'model.delta');
  }
  return false;
}

export function isEphemeralFrame(frame: LanFrame): boolean {
  if (isModelDeltaFrame(frame)) return true;
  if (frame.type !== 'event' || !frame.event) return false;
  const ev = frame.event as { type?: string; ephemeral?: boolean };
  return ev.ephemeral === true;
}

export function workspaceSelection(state: ConnectionState, key: string, name: string) {
  return {
    activeWorkspaceKey: key,
    activeWorkspaceName: name,
    ...(key !== state.activeWorkspaceKey ? { profiles: [], limits: {}, resources: null } : {}),
  };
}

function settingsSummary(source: Pick<LanRunsMeta, 'profiles' | 'limits' | 'resources'>) {
  return {
    ...(Array.isArray(source.profiles) ? { profiles: source.profiles } : {}),
    ...(source.limits ? { limits: source.limits } : {}),
    ...(source.resources !== undefined ? { resources: source.resources } : {}),
  };
}

export function applyRunsMetaToState(ctx: StreamProjectionContext, meta: LanRunsMeta): void {
  // /v1/runs carries PC focus metadata, not necessarily the phone's current project.
  const workspaces = Array.isArray(meta.workspaces) ? meta.workspaces : ctx.state.workspaces;
  const selected = ctx.state.activeWorkspaceKey;
  const keepSelection = selected && (ctx.state.activeRunId || !meta.workspaces || workspaces.some(w => w.workspaceKey === selected));
  const key = keepSelection ? selected : (meta.activeWorkspaceKey || '');
  const name = workspaces.find(w => w.workspaceKey === key)?.name || (key === selected ? ctx.state.activeWorkspaceName : '');
  const matches = !meta.activeWorkspaceKey || key === meta.activeWorkspaceKey;
  if (matches && meta.models && typeof meta.models === 'object') {
    ctx.prices = meta.models;
    syncPricingView(ctx.state.view, ctx.prices);
  }
  if (typeof meta.sequence === 'number' && Number.isSafeInteger(meta.sequence) && meta.sequence >= 0) {
    ctx.sequence = meta.sequence;
  }
  ctx.state = {
    ...ctx.state,
    projectName: meta.projectName || ctx.state.projectName,
    ...workspaceSelection(ctx.state, key, name),
    workspaces,
    ...(meta.appVersion ? { appVersion: meta.appVersion } : {}),
    recentRuns: Array.isArray(meta.recentRuns) ? meta.recentRuns : ctx.state.recentRuns,
    runningRunIds: Array.isArray(meta.runningRunIds) ? meta.runningRunIds : ctx.state.runningRunIds,
    ...(Array.isArray(meta.runningSessionKeys) ? { runningSessionKeys: meta.runningSessionKeys } : {}),
    ...(matches ? settingsSummary(meta) : {}),
    runsError: null,
  };
}

export function applyRunSnapshotToState(ctx: StreamProjectionContext, snap: LanRunSnapshot): void {
  const view = initialView();
  syncPricingView(view, ctx.prices);
  view.runId = snap.runId;
  if (Array.isArray(snap.events)) {
    for (const ev of snap.events) {
      projectEvent(view, ev, ctx.prices);
    }
  }
  if (snap.state) {
    hydrateRuntimeSnapshot(view, snap.state);
  }
  if (Array.isArray(snap.touchedFiles) && snap.touchedFiles.length > 0) {
    const rootMemberId = view.order[0];
    const rootMember = rootMemberId ? view.members[rootMemberId] : undefined;
    if (rootMember) {
      const merged = new Set(rootMember.touchedFiles);
      for (const f of snap.touchedFiles) {
        if (typeof f === 'string' && f) merged.add(f);
      }
      rootMember.touchedFiles = [...merged];
    }
  }
  if (typeof snap.sequence === 'number' && Number.isSafeInteger(snap.sequence) && snap.sequence >= 0) {
    ctx.sequence = snap.sequence;
  }
  ctx.snapshotLastSeq = Number.isSafeInteger(snap.lastSeq) ? snap.lastSeq : undefined;
  const sessionKey = (snap.sessionKey || snap.state?.sessionKey || '').trim();
  const parsed = parseSessionKey(sessionKey);
  const workspaceKey = (snap.workspaceKey || snap.state?.workspaceKey || parsed?.workspaceKey || '').trim();
  const matchedRun = sessionKey
    ? ctx.state.recentRuns.find(r => r.sessionKey === sessionKey)
    : ctx.state.recentRuns.find(r => r.runId === snap.runId && (!workspaceKey || r.workspaceKey === workspaceKey));
  const matchedWs = workspaceKey
    ? ctx.state.workspaces.find(w => w.workspaceKey === workspaceKey)
    : undefined;
  const workspaceName = (snap.workspaceName || matchedRun?.workspaceName || matchedWs?.name || '').trim();
  ctx.state = {
    ...ctx.state,
    activeRunId: snap.runId,
    activeSessionKey: sessionKey,
    ...workspaceSelection(ctx.state, workspaceKey, workspaceName),
    view,
  };
}

function matchesActiveSession(
  activeRunId: string,
  activeSessionKey: string,
  frameRunId?: string,
  frameSessionKey?: string,
): boolean {
  if (!activeRunId && !activeSessionKey) return false;
  const incomingSessionKey = typeof frameSessionKey === 'string' ? frameSessionKey.trim() : '';
  if (activeSessionKey && incomingSessionKey) {
    return activeSessionKey === incomingSessionKey;
  }
  const incomingRunId = typeof frameRunId === 'string' ? frameRunId.trim() : '';
  if (incomingRunId) {
    return Boolean(activeRunId && activeRunId === incomingRunId);
  }
  return Boolean(activeRunId);
}

// The LAN cursor is captured before loading the snapshot, so replay may overlap it.
function projectStreamEvent(ctx: StreamProjectionContext, event: RawEvent & { ephemeral?: boolean }) {
  if (ctx.snapshotLastSeq !== undefined && event.ephemeral !== true && event.type !== 'model.delta'
    && typeof event.seq === 'number' && event.seq <= ctx.snapshotLastSeq) return;
  projectEvent(ctx.state.view, event, ctx.prices);
}

export function applyLanFrameToState(ctx: StreamProjectionContext, frame: LanFrame): void {
  const view = ctx.state.view;
  const activeRunId = ctx.state.activeRunId;
  const activeSessionKey = ctx.state.activeSessionKey;
  switch (frame.type) {
    case 'ready': {
      const matches = !frame.payload.workspaceKey || !ctx.state.activeWorkspaceKey || frame.payload.workspaceKey === ctx.state.activeWorkspaceKey;
      if (matches && frame.payload.models) {
        ctx.prices = frame.payload.models;
        syncPricingView(view, ctx.prices);
      }
      ctx.state = {
        ...ctx.state,
        recentRuns: Array.isArray(frame.payload.recentRuns) && frame.payload.recentRuns.length > 0
          ? frame.payload.recentRuns
          : ctx.state.recentRuns,
        ...(Array.isArray(frame.payload.recentRuns) && frame.payload.recentRuns.length > 0 ? { runsError: null } : {}),
        ...(Array.isArray(frame.payload.workspaces) ? { workspaces: frame.payload.workspaces } : {}),
        ...(Array.isArray(frame.payload.runningSessionKeys) ? { runningSessionKeys: frame.payload.runningSessionKeys } : {}),
        projectName: frame.payload.projectName || ctx.state.projectName,
        ...(frame.payload.appVersion ? { appVersion: frame.payload.appVersion } : {}),
        ...(matches ? settingsSummary(frame.payload) : {}),
      };
      break;
    }
    case 'runs_updated':
      ctx.state = {
        ...ctx.state,
        recentRuns: Array.isArray(frame.recentRuns) ? frame.recentRuns : ctx.state.recentRuns,
        ...(Array.isArray(frame.runningRunIds) ? { runningRunIds: frame.runningRunIds } : {}),
        ...(Array.isArray(frame.runningSessionKeys) ? { runningSessionKeys: frame.runningSessionKeys } : {}),
        ...(Array.isArray(frame.workspaces) ? { workspaces: frame.workspaces } : {}),
        runsError: null,
      };
      break;
    case 'models_updated':
      if (frame.workspaceKey && frame.workspaceKey !== ctx.state.activeWorkspaceKey) return;
      ctx.prices = frame.models || {};
      syncPricingView(view, ctx.prices);
      ctx.state = { ...ctx.state, ...settingsSummary(frame) };
      break;
    case 'background_runs':
      ctx.state = {
        ...ctx.state,
        runningRunIds: Array.isArray(frame.runningRunIds) ? frame.runningRunIds : [],
        ...(Array.isArray(frame.runningSessionKeys) ? { runningSessionKeys: frame.runningSessionKeys } : {}),
      };
      break;
    case 'session_snapshot':
      if (!matchesActiveSession(activeRunId, activeSessionKey, frame.runId, frame.sessionKey)) return;
      hydrateRuntimeSnapshot(view, frame);
      break;
    case 'event': {
      const evRunId = frame.runId || frame.event?.runId;
      if (!matchesActiveSession(activeRunId, activeSessionKey, evRunId, frame.sessionKey)) return;
      projectStreamEvent(ctx, frame.event);
      break;
    }
    case 'events_batch': {
      const batchRunId = frame.runId || frame.events[0]?.runId;
      if (!matchesActiveSession(activeRunId, activeSessionKey, batchRunId, frame.sessionKey)) return;
      for (const event of frame.events) projectStreamEvent(ctx, event);
      break;
    }
    case 'run_deleted': {
      const deletedSessionKey = typeof frame.sessionKey === 'string' ? frame.sessionKey.trim() : '';
      const deletedId = typeof frame.runId === 'string' ? frame.runId.trim() : '';
      if (deletedSessionKey || deletedId) {
        const nextRuns = ctx.state.recentRuns.filter(r => {
          if (deletedSessionKey && r.sessionKey) return r.sessionKey !== deletedSessionKey;
          return r.runId !== deletedId;
        });
        const nextRunningSessionKeys = deletedSessionKey
          ? ctx.state.runningSessionKeys.filter(sk => sk !== deletedSessionKey)
          : ctx.state.runningSessionKeys;
        const stillRunningSameRunId = Boolean(
          deletedSessionKey
          && deletedId
          && nextRunningSessionKeys.some(sk => parseSessionKey(sk)?.runId === deletedId),
        );
        const nextRunning = stillRunningSameRunId
          ? ctx.state.runningRunIds
          : ctx.state.runningRunIds.filter(id => id !== deletedId);
        ctx.state = {
          ...ctx.state,
          recentRuns: nextRuns,
          runningRunIds: nextRunning,
          runningSessionKeys: nextRunningSessionKeys,
        };
        const hitActive = deletedSessionKey && activeSessionKey
          ? activeSessionKey === deletedSessionKey
          : Boolean(activeRunId && deletedId && activeRunId === deletedId);
        if (hitActive) {
          ctx.onActiveRunDeleted();
        }
      }
      break;
    }
    case 'bridge_error': {
      const errSessionKey = typeof frame.sessionKey === 'string' ? frame.sessionKey.trim() : '';
      const errRunId = typeof frame.runId === 'string' ? frame.runId.trim() : '';
      if (errSessionKey && activeSessionKey) {
        if (errSessionKey !== activeSessionKey) return;
      } else if (errSessionKey && !activeSessionKey) {
        const parsed = parseSessionKey(errSessionKey);
        if (!activeRunId || (parsed?.runId ?? errRunId) !== activeRunId) return;
      } else if (errRunId && errRunId !== activeRunId) {
        return;
      }
      ctx.state = { ...ctx.state, error: frame.error };
      break;
    }
    case 'session_reset':
      // Stateless mobile client ignores PC focus resets; activeSessionKey / activeRunId stays isolated.
      break;
  }
}
export class StreamFlushScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private scheduledAt = 0;
  private scheduledDelay = 0;
  private pendingReady = false;

  constructor(private readonly delayMs = 40) {}

  clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.scheduledAt = 0;
    this.scheduledDelay = 0;
    this.pendingReady = false;
  }

  schedule(ready: boolean, onFlush: (ready: boolean) => void, overrideDelayMs?: number): void {
    this.pendingReady = ready;
    const requestedDelay = overrideDelayMs ?? this.delayMs;
    const now = Date.now();
    if (this.timer) {
      const remaining = Math.max(0, this.scheduledAt + this.scheduledDelay - now);
      if (requestedDelay >= remaining) return;
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.scheduledAt = now;
    this.scheduledDelay = requestedDelay;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.scheduledAt = 0;
      this.scheduledDelay = 0;
      const flushedReady = this.pendingReady;
      this.pendingReady = false;
      onFlush(flushedReady);
    }, requestedDelay);
  }
}
