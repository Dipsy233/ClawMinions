import { initialView, syncPricingView, type Prices, type RunView } from '@claw-view';
import { projectEvent } from './projectEvent';
import { hydrateRuntimeSnapshot } from './runtimeSnapshot';
import type {
  ConnectionStatus,
  Credentials,
  LanFrame,
  LanRunSnapshot,
  LanRunsMeta,
  LimitsConfig,
  ModelProfileInfo,
  RecentRun,
  ResourceStatusSummary,
} from '../types/lan';

export interface ConnectionState {
  status: ConnectionStatus;
  error: string | null;
  credentials: Credentials | null;
  address: string;
  activeRunId: string;
  view: RunView;
  revision: number;
  recentRuns: RecentRun[];
  runningRunIds: string[];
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
    view: initialView(),
    revision: 0,
    recentRuns: [],
    runningRunIds: [],
    loadingRuns: false,
    runsError: null,
    switchingSession: false,
    projectName: '',
    appVersion: '0.2.0',
    profiles: [],
    limits: {},
    resources: null,
    canControl: false,
    canSend: false,
  };
}

export function isEphemeralFrame(frame: LanFrame): boolean {
  if (frame.type !== 'event' || !frame.event) return false;
  const ev = frame.event as { type?: string; ephemeral?: boolean };
  return ev.ephemeral === true || ev.type === 'model.delta';
}

export function applyRunsMetaToState(ctx: StreamProjectionContext, meta: LanRunsMeta): void {
  if (meta.models && typeof meta.models === 'object') {
    ctx.prices = meta.models;
    syncPricingView(ctx.state.view, ctx.prices);
  }
  if (typeof meta.sequence === 'number' && Number.isSafeInteger(meta.sequence) && meta.sequence >= 0) {
    ctx.sequence = meta.sequence;
  }
  ctx.state = {
    ...ctx.state,
    projectName: meta.projectName || ctx.state.projectName,
    ...(meta.appVersion ? { appVersion: meta.appVersion } : {}),
    recentRuns: Array.isArray(meta.recentRuns) ? meta.recentRuns : ctx.state.recentRuns,
    runningRunIds: Array.isArray(meta.runningRunIds) ? meta.runningRunIds : ctx.state.runningRunIds,
    ...(Array.isArray(meta.profiles) ? { profiles: meta.profiles } : {}),
    ...(meta.limits ? { limits: meta.limits } : {}),
    ...(meta.resources !== undefined ? { resources: meta.resources } : {}),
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
  ctx.state = {
    ...ctx.state,
    activeRunId: snap.runId,
    view,
  };
}

export function applyLanFrameToState(ctx: StreamProjectionContext, frame: LanFrame): void {
  const view = ctx.state.view;
  const activeRunId = ctx.state.activeRunId;
  switch (frame.type) {
    case 'ready':
      if (frame.payload.models) {
        ctx.prices = frame.payload.models;
        syncPricingView(view, ctx.prices);
      }
      ctx.state = {
        ...ctx.state,
        recentRuns: Array.isArray(frame.payload.recentRuns) && frame.payload.recentRuns.length > 0
          ? frame.payload.recentRuns
          : ctx.state.recentRuns,
        ...(Array.isArray(frame.payload.recentRuns) && frame.payload.recentRuns.length > 0 ? { runsError: null } : {}),
        projectName: frame.payload.projectName || ctx.state.projectName,
        ...(frame.payload.appVersion ? { appVersion: frame.payload.appVersion } : {}),
        ...(Array.isArray(frame.payload.profiles) ? { profiles: frame.payload.profiles } : {}),
        ...(frame.payload.limits ? { limits: frame.payload.limits } : {}),
        ...(frame.payload.resources !== undefined ? { resources: frame.payload.resources } : {}),
      };
      break;
    case 'runs_updated':
      ctx.state = {
        ...ctx.state,
        recentRuns: Array.isArray(frame.recentRuns) ? frame.recentRuns : ctx.state.recentRuns,
        ...(Array.isArray(frame.runningRunIds) ? { runningRunIds: frame.runningRunIds } : {}),
        runsError: null,
      };
      break;
    case 'models_updated':
      ctx.prices = frame.models || {};
      syncPricingView(view, ctx.prices);
      ctx.state = {
        ...ctx.state,
        ...(Array.isArray(frame.profiles) ? { profiles: frame.profiles } : {}),
        ...(frame.limits ? { limits: frame.limits } : {}),
        ...(frame.resources !== undefined ? { resources: frame.resources } : {}),
      };
      break;
    case 'background_runs':
      ctx.state = {
        ...ctx.state,
        runningRunIds: Array.isArray(frame.runningRunIds) ? frame.runningRunIds : [],
      };
      break;
    case 'session_snapshot':
      if (!activeRunId || (frame.runId && frame.runId !== activeRunId)) return;
      hydrateRuntimeSnapshot(view, frame);
      break;
    case 'event': {
      const evRunId = frame.runId || frame.event?.runId;
      if (!activeRunId || (evRunId && evRunId !== activeRunId)) return;
      projectEvent(view, frame.event, ctx.prices);
      break;
    }
    case 'events_batch': {
      const batchRunId = frame.runId || frame.events[0]?.runId;
      if (!activeRunId || (batchRunId && batchRunId !== activeRunId)) return;
      for (const event of frame.events) projectEvent(view, event, ctx.prices);
      break;
    }
    case 'run_deleted': {
      const deletedId = typeof frame.runId === 'string' ? frame.runId.trim() : '';
      if (deletedId) {
        const nextRuns = ctx.state.recentRuns.filter(r => r.runId !== deletedId);
        const nextRunning = ctx.state.runningRunIds.filter(id => id !== deletedId);
        ctx.state = { ...ctx.state, recentRuns: nextRuns, runningRunIds: nextRunning };
        if (activeRunId && activeRunId === deletedId) {
          ctx.onActiveRunDeleted();
        }
      }
      break;
    }
    case 'bridge_error': {
      const errRunId = typeof frame.runId === 'string' ? frame.runId.trim() : '';
      if (errRunId && errRunId !== activeRunId) return;
      ctx.state = { ...ctx.state, error: frame.error };
      break;
    }
    case 'session_reset':
      // Stateless mobile client ignores PC focus resets; activeRunId stays isolated.
      break;
  }
}

export class StreamFlushScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pendingReady = false;

  constructor(private readonly delayMs = 40) {}

  clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pendingReady = false;
  }

  schedule(ready: boolean, onFlush: (ready: boolean) => void): void {
    this.pendingReady = ready;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const flushedReady = this.pendingReady;
      this.pendingReady = false;
      onFlush(flushedReady);
    }, this.delayMs);
  }
}
