import { initialView, syncPricingView, type Prices, type RunView } from '@claw-view';
import { projectEvent } from './projectEvent';
import { hydrateRuntimeSnapshot } from './runtimeSnapshot';
import type {
  ArtifactDiffPayload,
  ArtifactPreview,
  CompactConfig,
  CompactSettings,
  ConnectionStatus,
  Credentials,
  FetchRemoteModelsResult,
  LanFrame,
  LanMethod,
  LanRunSnapshot,
  LanRunsMeta,
  LimitsConfig,
  ModelProfileInfo,
  RawModelProfileDocument,
  RawModelProfilePayload,
  RecentRun,
  ResourceStatusSummary,
  UpdateCheckResult,
} from '../types/lan';
import {
  LanError,
  LanTransport,
  loadCredentials,
  loadLastAddress,
  pairDevice,
  saveCredentials,
  saveLastAddress,
} from './transport';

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

export class LanConnection {
  private listeners = new Set<() => void>();
  private controller: AbortController | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private runsRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private streamFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private streamPendingReady = false;
  private resyncing = false;
  private client: LanTransport | null = null;
  private generation = 0;
  private sequence = 0;
  private prices: Prices = {};
  private attempt = 0;
  private selecting = false;
  private state: ConnectionState;

  constructor(credentials: Credentials | null = null, fallbackAddress = '') {
    this.state = {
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

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private computeCanControl(status = this.state.status): boolean {
    return status === 'connected' && !this.selecting;
  }

  private publish(patch: Partial<ConnectionState> = {}) {
    this.clearStreamFlush();
    this.state = { ...this.state, ...patch, revision: this.state.revision + 1 };
    for (const listener of this.listeners) listener();
  }

  private clearStreamFlush() {
    if (this.streamFlushTimer) {
      clearTimeout(this.streamFlushTimer);
      this.streamFlushTimer = null;
    }
    this.streamPendingReady = false;
  }

  private scheduleStreamFlush(ready: boolean) {
    this.streamPendingReady = ready;
    if (this.streamFlushTimer) return;
    this.streamFlushTimer = setTimeout(() => {
      this.streamFlushTimer = null;
      const can = this.streamPendingReady && this.computeCanControl();
      this.streamPendingReady = false;
      this.state = { ...this.state, canControl: can, canSend: can, revision: this.state.revision + 1 };
      for (const listener of this.listeners) listener();
    }, 40);
  }

  private isEphemeralFrame(frame: LanFrame): boolean {
    if (frame.type !== 'event' || !frame.event) return false;
    const ev = frame.event as { type?: string; ephemeral?: boolean };
    return ev.ephemeral === true || ev.type === 'model.delta';
  }

  private applyRunsMeta(meta: LanRunsMeta) {
    if (meta.models && typeof meta.models === 'object') {
      this.prices = meta.models;
      syncPricingView(this.state.view, this.prices);
    }
    if (typeof meta.sequence === 'number' && Number.isSafeInteger(meta.sequence) && meta.sequence >= 0) {
      this.sequence = meta.sequence;
    }
    this.state = {
      ...this.state,
      projectName: meta.projectName || this.state.projectName,
      ...(meta.appVersion ? { appVersion: meta.appVersion } : {}),
      recentRuns: Array.isArray(meta.recentRuns) ? meta.recentRuns : this.state.recentRuns,
      runningRunIds: Array.isArray(meta.runningRunIds) ? meta.runningRunIds : this.state.runningRunIds,
      ...(Array.isArray(meta.profiles) ? { profiles: meta.profiles } : {}),
      ...(meta.limits ? { limits: meta.limits } : {}),
      ...(meta.resources !== undefined ? { resources: meta.resources } : {}),
      runsError: null,
    };
  }

  private applyRunSnapshot(snap: LanRunSnapshot) {
    const view = initialView();
    syncPricingView(view, this.prices);
    view.runId = snap.runId;
    if (Array.isArray(snap.events)) {
      for (const ev of snap.events) {
        projectEvent(view, ev, this.prices);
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
      this.sequence = snap.sequence;
    }
    this.state = {
      ...this.state,
      activeRunId: snap.runId,
      view,
    };
  }

  private frame(frame: LanFrame) {
    const view = this.state.view;
    const activeRunId = this.state.activeRunId;
    switch (frame.type) {
      case 'ready':
        if (frame.payload.models) {
          this.prices = frame.payload.models;
          syncPricingView(view, this.prices);
        }
        this.state = {
          ...this.state,
          recentRuns: Array.isArray(frame.payload.recentRuns) && frame.payload.recentRuns.length > 0
            ? frame.payload.recentRuns
            : this.state.recentRuns,
          ...(Array.isArray(frame.payload.recentRuns) && frame.payload.recentRuns.length > 0 ? { runsError: null } : {}),
          projectName: frame.payload.projectName || this.state.projectName,
          ...(frame.payload.appVersion ? { appVersion: frame.payload.appVersion } : {}),
          ...(Array.isArray(frame.payload.profiles) ? { profiles: frame.payload.profiles } : {}),
          ...(frame.payload.limits ? { limits: frame.payload.limits } : {}),
          ...(frame.payload.resources !== undefined ? { resources: frame.payload.resources } : {}),
        };
        break;
      case 'runs_updated':
        this.state = {
          ...this.state,
          recentRuns: Array.isArray(frame.recentRuns) ? frame.recentRuns : this.state.recentRuns,
          ...(Array.isArray(frame.runningRunIds) ? { runningRunIds: frame.runningRunIds } : {}),
          runsError: null,
        };
        break;
      case 'models_updated':
        this.prices = frame.models || {};
        syncPricingView(view, this.prices);
        this.state = {
          ...this.state,
          ...(Array.isArray(frame.profiles) ? { profiles: frame.profiles } : {}),
          ...(frame.limits ? { limits: frame.limits } : {}),
          ...(frame.resources !== undefined ? { resources: frame.resources } : {}),
        };
        break;
      case 'background_runs':
        this.state = {
          ...this.state,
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
        projectEvent(view, frame.event, this.prices);
        break;
      }
      case 'events_batch': {
        const batchRunId = frame.runId || frame.events[0]?.runId;
        if (!activeRunId || (batchRunId && batchRunId !== activeRunId)) return;
        for (const event of frame.events) projectEvent(view, event, this.prices);
        break;
      }
      case 'run_deleted': {
        const deletedId = typeof frame.runId === 'string' ? frame.runId.trim() : '';
        if (deletedId) {
          const nextRuns = this.state.recentRuns.filter(r => r.runId !== deletedId);
          const nextRunning = this.state.runningRunIds.filter(id => id !== deletedId);
          this.state = { ...this.state, recentRuns: nextRuns, runningRunIds: nextRunning };
          if (activeRunId && activeRunId === deletedId) {
            this.enterStandby();
          }
        }
        break;
      }
      case 'bridge_error': {
        const errRunId = typeof frame.runId === 'string' ? frame.runId.trim() : '';
        if (errRunId && errRunId !== activeRunId) return;
        this.state = { ...this.state, error: frame.error };
        break;
      }
      case 'session_reset':
        // Stateless mobile client ignores PC focus resets; activeRunId stays isolated.
        break;
    }
  }
  pair = async (address: string, code: string, clientName?: string) => {
    this.disconnect();
    const generation = this.generation;
    this.publish({ status: 'connecting', error: null });
    try {
      const credentials = await pairDevice(address, code, clientName);
      if (generation !== this.generation) return;
      saveCredentials(credentials);
      saveLastAddress(credentials.address);
      this.publish({ credentials, address: credentials.address, activeRunId: '', view: initialView() });
      await this.connect();
    } catch (error) {
      if (generation === this.generation) {
        this.publish({ status: 'disconnected', error: String(error instanceof Error ? error.message : error) });
      }
      throw error;
    }
  };

  private openStreamForCurrentRun(generation: number, client: LanTransport, controller: AbortController, since: number) {
    const failed = (error: unknown) => {
      if (generation !== this.generation || controller.signal.aborted) return;
      const unauthorized = error instanceof LanError && error.code === 'UNAUTHORIZED';
      this.publish({
        status: unauthorized ? 'unauthorized' : 'reconnecting',
        canControl: false,
        canSend: false,
        switchingSession: false,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!unauthorized) {
        this.retry = setTimeout(() => { void this.connect(); }, Math.min(1000 * 2 ** this.attempt++, 15000));
      }
    };

    const runId = this.state.activeRunId || null;
    void client.openStream({
      runId,
      since,
      signal: controller.signal,
      onFrame: (frame, seq) => {
        if (generation !== this.generation) return;
        if (typeof seq === 'number' && seq > this.sequence) this.sequence = seq;
        this.frame(frame);
        const ready = this.computeCanControl();
        if (this.isEphemeralFrame(frame)) {
          this.scheduleStreamFlush(ready);
        } else {
          this.publish({ canControl: ready, canSend: ready });
        }
      },
      onSynced: ({ sequence }) => {
        if (generation !== this.generation) return;
        if (sequence > this.sequence) this.sequence = sequence;
        this.attempt = 0;
        const ready = this.computeCanControl('connected');
        this.publish({ status: 'connected', canControl: ready, canSend: ready, switchingSession: false });
      },
      onResyncRequired: ({ sequence, runId: resyncRunId }) => {
        if (generation !== this.generation) return;
        if (typeof sequence === 'number' && sequence > this.sequence) this.sequence = sequence;
        const target = (resyncRunId && resyncRunId.trim()) || this.state.activeRunId;
        if (!target || target !== this.state.activeRunId || this.resyncing) return;
        this.resyncing = true;
        void client.runSnapshot(target, controller.signal)
          .then((snap) => {
            if (generation !== this.generation || this.state.activeRunId !== target) return;
            this.applyRunSnapshot(snap);
            const ready = this.computeCanControl();
            this.publish({ canControl: ready, canSend: ready });
          })
          .catch(() => { /* fallback: reconnect cycle will recover if needed */ })
          .finally(() => {
            this.resyncing = false;
          });
      },
    }).catch(failed);
  }

  connect = async () => {
    this.cancel();
    const credentials = this.state.credentials;
    if (!credentials) {
      this.publish({ status: 'disconnected', canControl: false, canSend: false, switchingSession: false });
      return;
    }
    const generation = this.generation;
    const controller = this.controller = new AbortController();
    const client = this.client = new LanTransport(credentials);
    this.publish({
      status: this.attempt ? 'reconnecting' : 'connecting',
      loadingRuns: true,
      canControl: false,
      canSend: false,
      error: null,
    });
    const failed = (error: unknown) => {
      if (generation !== this.generation || controller.signal.aborted) return;
      const unauthorized = error instanceof LanError && error.code === 'UNAUTHORIZED';
      this.publish({
        status: unauthorized ? 'unauthorized' : 'reconnecting',
        loadingRuns: false,
        canControl: false,
        canSend: false,
        switchingSession: false,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!unauthorized) {
        this.retry = setTimeout(() => { void this.connect(); }, Math.min(1000 * 2 ** this.attempt++, 15000));
      }
    };

    try {
      const meta = await client.runsMeta(controller.signal);
      if (generation !== this.generation) return;
      this.applyRunsMeta(meta);

      const targetRunId = this.state.activeRunId;
      if (targetRunId) {
        try {
          const snap = await client.runSnapshot(targetRunId, controller.signal);
          if (generation !== this.generation) return;
          this.applyRunSnapshot(snap);
        } catch (err) {
          if (generation !== this.generation) return;
          // If the previously viewed run was deleted, fall back cleanly to blank standby.
          if (err instanceof LanError && (err.code === 'RUN_NOT_FOUND' || err.code === 'HTTP_404')) {
            this.state = { ...this.state, activeRunId: '', view: initialView() };
          } else {
            throw err;
          }
        }
      }

      this.publish({ loadingRuns: false, runsError: null });
      this.openStreamForCurrentRun(generation, client, controller, this.sequence);
    } catch (error) {
      failed(error);
    }
  };

  private clearRunsRetry() {
    if (this.runsRetryTimer) clearTimeout(this.runsRetryTimer);
    this.runsRetryTimer = null;
  }

  private cancel() {
    this.selecting = false;
    this.resyncing = false;
    this.generation++;
    this.controller?.abort();
    this.controller = null;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.clearRunsRetry();
    this.clearStreamFlush();
  }

  disconnect = () => {
    this.cancel();
    this.client = null;
    this.attempt = 0;
    this.publish({ status: 'disconnected', canControl: false, canSend: false, switchingSession: false });
  };

  forget = () => {
    this.disconnect();
    saveCredentials(null);
    this.prices = {};
    this.publish({
      credentials: null,
      activeRunId: '',
      view: initialView(),
      recentRuns: [],
      runningRunIds: [],
      runsError: null,
      projectName: '',
      profiles: [],
      limits: {},
      resources: null,
      error: null,
    });
  };

  private async rpc<T>(
    method: LanMethod,
    params: Record<string, unknown> = {},
    mutation = false,
    suppressGlobalError = false,
  ): Promise<T> {
    if (!this.client || this.state.status !== 'connected' || (mutation && !this.state.canControl)) {
      throw new LanError('当前离线，请等待恢复连接后再试', 'NOT_READY');
    }
    const generation = this.generation;
    try {
      return await this.client.rpc<T>(method, params);
    } catch (error) {
      if (generation === this.generation) {
        if (!suppressGlobalError) {
          this.publish({
            error: error instanceof LanError && error.uncertain
              ? `${error.message}。发送结果未知，请查看会话后再决定是否重发。`
              : error instanceof Error ? error.message : String(error),
          });
        }
        if (error instanceof LanError && (error.code === 'UNAUTHORIZED' || error.uncertain)) {
          void this.connect();
        }
      }
      throw error;
    }
  }

  refreshSessions = async () => {
    this.clearRunsRetry();
    if (!this.client || this.state.status !== 'connected') {
      throw new LanError('当前离线，暂无法刷新会话', 'NOT_READY');
    }
    const generation = this.generation;
    this.publish({ loadingRuns: true, runsError: null });
    try {
      const meta = await this.client.runsMeta();
      if (generation !== this.generation) return;
      this.applyRunsMeta(meta);
      this.publish({ loadingRuns: false, runsError: null });
    } catch (error) {
      if (generation !== this.generation) return;
      const message = error instanceof Error ? error.message : String(error);
      this.publish({ loadingRuns: false, runsError: message || '加载历史会话失败' });
      throw error;
    }
  };

  /** Stateless session selection: loads run snapshot locally and switches SSE to ?runId= without disturbing PC focus. */
  selectSession = async (runId: string) => {
    const trimmed = runId.trim();
    if (!trimmed) throw new LanError('无效的会话 ID', 'INPUT');
    if (!this.client || this.state.status !== 'connected' || this.selecting) {
      throw new LanError('请等待当前会话就绪后再切换', 'NOT_READY');
    }
    const client = this.client;
    this.selecting = true;
    this.publish({ switchingSession: true, canControl: false, canSend: false, error: null });
    // Cancel previous SSE stream and start a new generation scoped to the selected runId.
    this.generation++;
    const generation = this.generation;
    this.controller?.abort();
    const controller = this.controller = new AbortController();
    try {
      const snap = await client.runSnapshot(trimmed, controller.signal);
      if (generation !== this.generation) return;
      this.applyRunSnapshot(snap);
      this.selecting = false;
      this.publish({ switchingSession: false, canControl: true, canSend: true });
      this.openStreamForCurrentRun(generation, client, controller, this.sequence);
    } catch (error) {
      if (generation === this.generation) {
        this.selecting = false;
        this.publish({
          switchingSession: false,
          canControl: this.computeCanControl(),
          canSend: this.computeCanControl(),
          error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  };

  /** Switch to local blank standby without resetting or disturbing the PC screen. */
  enterStandby = () => {
    if (!this.state.activeRunId && !this.state.view.runId) return;
    const blank = initialView();
    syncPricingView(blank, this.prices);
    this.state = { ...this.state, activeRunId: '', view: blank };
    if (this.client && this.state.status === 'connected') {
      const client = this.client;
      this.generation++;
      const generation = this.generation;
      this.controller?.abort();
      const controller = this.controller = new AbortController();
      this.publish({ canControl: true, canSend: true });
      this.openStreamForCurrentRun(generation, client, controller, this.sequence);
    } else {
      this.publish();
    }
  };

  startNewSession = async (goal?: string) => {
    const trimmed = goal?.trim();
    if (!trimmed) {
      this.enterStandby();
      return { ok: true };
    }
    return this.startGoal(trimmed);
  };

  startGoal = async (goal: string) => {
    const trimmed = goal.trim();
    if (!trimmed) throw new LanError('任务内容不能为空', 'INPUT');
    const res = await this.rpc<{ ok: boolean; runId?: string }>('startGoal', { goal: trimmed }, true);
    if (res?.runId) {
      await this.selectSession(res.runId);
    }
    return res;
  };

  send = async (content: string, targetId?: string) => {
    const trimmed = content.trim();
    if (!trimmed) throw new LanError('消息不能为空', 'INPUT');
    const runId = this.state.activeRunId || this.state.view.runId || '';
    if (!runId || this.state.view.status === 'idle') {
      return this.startGoal(trimmed);
    }
    const running = this.state.view.status === 'running';
    return this.rpc(
      running ? 'sendFromUser' : 'continueRun',
      {
        runId,
        [running ? 'content' : 'followUp']: content,
        ...(targetId ? { targetId } : {}),
        ...(!running && targetId ? { onlyTarget: true } : {}),
      },
      true,
    );
  };

  reply = (answer: string) => {
    const runId = this.state.activeRunId || this.state.view.runId || '';
    return this.rpc('replyQuestion', { ...(runId ? { runId } : {}), answer }, true);
  };

  stop = () => {
    const runId = this.state.activeRunId || this.state.view.runId || '';
    return this.rpc('stop', { ...(runId ? { runId } : {}) }, true);
  };

  stopMinion = (targetId: string, reason?: string) => {
    const runId = this.state.activeRunId || this.state.view.runId || '';
    return this.rpc<{ ok: boolean; minionId: string; wasRunning: boolean }>('stopMinion', {
      targetId,
      ...(reason ? { reason } : {}),
      ...(runId ? { runId } : {}),
    }, true);
  };

  retryMinion = (targetId: string) => {
    const runId = this.state.activeRunId || this.state.view.runId || '';
    return this.rpc<{ ok: boolean; minionId: string; runId?: string }>('retryMinion', {
      targetId,
      ...(runId ? { runId } : {}),
    }, true);
  };

  compactMinion = (targetId?: string, options?: { resumeAfter?: boolean }) => {
    const runId = this.state.activeRunId || this.state.view.runId || '';
    return this.rpc<{ minionId: string; applied: boolean; queued?: boolean; before?: number; after?: number; reason?: string }>('compactMinion', {
      ...(targetId ? { targetId } : {}),
      ...(runId ? { runId } : {}),
      ...(options?.resumeAfter === true ? { resumeAfter: true } : {}),
    }, true);
  };

  readArtifact = (path: string) => {
    const runId = this.state.activeRunId || this.state.view.runId || '';
    return this.rpc<ArtifactPreview>('readWorkspaceFile', { path, ...(runId ? { runId } : {}) }, false, true);
  };
  readDiff = (path: string) => {
    const runId = this.state.activeRunId || this.state.view.runId || '';
    return this.rpc<ArtifactDiffPayload>('getFileDiff', { path, ...(runId ? { runId } : {}) }, false, true);
  };
  listFiles = () => {
    const runId = this.state.activeRunId || this.state.view.runId || '';
    return this.rpc<Array<{ path: string; op?: 'A' | 'M' | 'D'; status?: string; additions?: number; deletions?: number }>>('listGitChangedFiles', { ...(runId ? { runId } : {}) }, false, true);
  };

  deleteRun = async (runId: string) => {
    const res = await this.rpc<{ ok: boolean; wasActive?: boolean }>('deleteRun', { runId }, false, true);
    const nextRuns = this.state.recentRuns.filter(r => r.runId !== runId);
    if (this.state.activeRunId === runId) {
      this.enterStandby();
    }
    this.publish({ recentRuns: nextRuns });
    void this.refreshSessions().catch(() => {});
    return res;
  };

  listModelProfiles = async () => {
    const profiles = await this.rpc<ModelProfileInfo[]>('listModelProfiles', {}, false, true);
    if (Array.isArray(profiles)) this.publish({ profiles });
    return Array.isArray(profiles) ? profiles : [];
  };

  getModelProfileRaw = (id: string) =>
    this.rpc<RawModelProfilePayload>('getModelProfileRaw', { id }, false, true);

  switchModelProfile = async (profileId: string) => {
    const res = await this.rpc<ModelProfileInfo>('switchModelProfile', { profileId }, false, true);
    void this.listModelProfiles().catch(() => {});
    return res;
  };

  saveModelProfile = async (input: {
    id: string;
    scope: 'global' | 'project';
    profile: RawModelProfileDocument;
    activate?: boolean;
    previousId?: string;
    previousScope?: 'global' | 'project';
    keepExistingApiKey?: boolean;
  }) => {
    const res = await this.rpc<{ id: string; profiles?: ModelProfileInfo[] }>(
      'saveModelProfile',
      input,
      false,
      true,
    );
    if (Array.isArray(res?.profiles)) {
      this.publish({ profiles: res.profiles });
    } else {
      void this.listModelProfiles().catch(() => {});
    }
    return res;
  };

  deleteModelProfile = async (id: string) => {
    const res = await this.rpc<{ ok: boolean; profiles?: ModelProfileInfo[] }>(
      'deleteModelProfile',
      { id },
      false,
      true,
    );
    if (Array.isArray(res?.profiles)) {
      this.publish({ profiles: res.profiles });
    } else {
      void this.listModelProfiles().catch(() => {});
    }
    return res;
  };

  fetchRemoteModels = (params: {
    protocol: string;
    baseUrl: string;
    apiKey?: string;
    apiKeyEnv?: string;
    profileId?: string;
    headers?: Record<string, string>;
  }) => this.rpc<FetchRemoteModelsResult>('fetchRemoteModels', params, false, true);

  getLimitsConfig = async () => {
    const limits = await this.rpc<LimitsConfig>('getLimitsConfig', {}, false, true);
    if (limits && typeof limits === 'object') this.publish({ limits });
    return limits ?? {};
  };

  updateLimitsConfig = async (patch: LimitsConfig, persist: boolean) => {
    const limits = await this.rpc<LimitsConfig>('updateLimitsConfig', { patch, persist }, false, true);
    if (limits && typeof limits === 'object') this.publish({ limits });
    return limits ?? patch;
  };

  getCompactConfig = () =>
    this.rpc<CompactSettings>('getCompactConfig', {}, false, true);

  updateCompactConfig = (scope: 'global' | 'project', value: Partial<CompactConfig>) =>
    this.rpc<CompactSettings>('updateCompactConfig', { scope, value }, false, true);

  getResourceStatus = async () => {
    const resources = await this.rpc<ResourceStatusSummary | null>('getResourceStatus', {}, false, true);
    this.publish({ resources: resources ?? null });
    return resources ?? null;
  };

  toggleResource = async (kind: 'plugin' | 'mcp' | 'skill', id: string, enabled?: boolean) => {
    const res = await this.rpc<{ enabled: boolean; resources: ResourceStatusSummary | null }>(
      'toggleResource',
      { kind, id, ...(typeof enabled === 'boolean' ? { enabled } : {}) },
      false,
      true,
    );
    if (res && 'resources' in res) {
      this.publish({ resources: res.resources ?? null });
    }
    return res;
  };

  reloadResources = async () => {
    const resources = await this.rpc<ResourceStatusSummary | null>('reloadResources', {}, false, true);
    this.publish({ resources: resources ?? null });
    void this.listModelProfiles().catch(() => {});
    return resources ?? null;
  };

  checkForUpdates = (currentVersion?: string) =>
    this.rpc<UpdateCheckResult>(
      'checkForUpdates',
      currentVersion ? { currentVersion } : {},
      false,
      true,
    );
}

export function createStoredConnection() {
  return new LanConnection(loadCredentials(), loadLastAddress());
}
