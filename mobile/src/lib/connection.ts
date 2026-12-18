import { initialView, syncPricingView, type Prices } from '@claw-view';
import type {
  CompactConfig,
  Credentials,
  LanMethod,
  LimitsConfig,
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
import {
  applyLanFrameToState,
  applyRunSnapshotToState,
  applyRunsMetaToState,
  createInitialConnectionState,
  isEphemeralFrame,
  StreamFlushScheduler,
  type ConnectionState,
  type StreamProjectionContext,
} from './stream-consumer';
import {
  createConfigRpcActions,
  createRunRpcActions,
  type FetchRemoteModelsInput,
  type SaveModelProfileInput,
} from './connection-rpc';

export type { ConnectionState } from './stream-consumer';

export class LanConnection {
  private listeners = new Set<() => void>();
  private controller: AbortController | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private flushScheduler = new StreamFlushScheduler(40);
  private resyncing = false;
  private client: LanTransport | null = null;
  private generation = 0;
  private attempt = 0;
  private selecting = false;
  private projection: StreamProjectionContext;
  private runActions: ReturnType<typeof createRunRpcActions>;
  private configActions: ReturnType<typeof createConfigRpcActions>;

  constructor(credentials: Credentials | null = null, fallbackAddress = '') {
    this.projection = {
      state: createInitialConnectionState(credentials, fallbackAddress),
      prices: {} as Prices,
      sequence: 0,
      onActiveRunDeleted: () => {
        this.enterStandby();
      },
    };
    const invokeRpc = <T,>(
      method: LanMethod,
      params?: Record<string, unknown>,
      mutation?: boolean,
      suppressGlobalError?: boolean,
    ) => this.rpc<T>(method, params, mutation, suppressGlobalError);
    this.runActions = createRunRpcActions(invokeRpc, () => this.activeRunId());
    this.configActions = createConfigRpcActions(invokeRpc, patch => this.publish(patch));
  }

  private get state(): ConnectionState {
    return this.projection.state;
  }

  private set state(next: ConnectionState) {
    this.projection.state = next;
  }

  private activeRunId(): string {
    return this.state.activeRunId || this.state.view.runId || '';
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
    this.flushScheduler.clear();
    this.state = { ...this.state, ...patch, revision: this.state.revision + 1 };
    for (const listener of this.listeners) listener();
  }

  private scheduleStreamFlush(ready: boolean) {
    this.flushScheduler.schedule(ready, flushedReady => {
      const can = flushedReady && this.computeCanControl();
      this.state = { ...this.state, canControl: can, canSend: can, revision: this.state.revision + 1 };
      for (const listener of this.listeners) listener();
    });
  }

  private handleFailure(generation: number, signal: AbortSignal, error: unknown, extra: Partial<ConnectionState> = {}) {
    if (generation !== this.generation || signal.aborted) return;
    const unauthorized = error instanceof LanError && error.code === 'UNAUTHORIZED';
    this.publish({
      status: unauthorized ? 'unauthorized' : 'reconnecting',
      canControl: false,
      canSend: false,
      switchingSession: false,
      ...extra,
      error: error instanceof Error ? error.message : String(error),
    });
    if (!unauthorized) {
      this.retry = setTimeout(() => { void this.connect(); }, Math.min(1000 * 2 ** this.attempt++, 15000));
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
    const runId = this.state.activeRunId || null;
    void client.openStream({
      runId,
      since,
      signal: controller.signal,
      onFrame: (frame, seq) => {
        if (generation !== this.generation) return;
        if (typeof seq === 'number' && seq > this.projection.sequence) this.projection.sequence = seq;
        applyLanFrameToState(this.projection, frame);
        const ready = this.computeCanControl();
        if (isEphemeralFrame(frame)) {
          this.scheduleStreamFlush(ready);
        } else {
          this.publish({ canControl: ready, canSend: ready });
        }
      },
      onSynced: ({ sequence }) => {
        if (generation !== this.generation) return;
        if (sequence > this.projection.sequence) this.projection.sequence = sequence;
        this.attempt = 0;
        const ready = this.computeCanControl('connected');
        this.publish({ status: 'connected', canControl: ready, canSend: ready, switchingSession: false });
      },
      onResyncRequired: ({ sequence, runId: resyncRunId }) => {
        if (generation !== this.generation) return;
        if (typeof sequence === 'number' && sequence > this.projection.sequence) this.projection.sequence = sequence;
        const target = (resyncRunId && resyncRunId.trim()) || this.state.activeRunId;
        if (!target || target !== this.state.activeRunId || this.resyncing) return;
        this.resyncing = true;
        void client.runSnapshot(target, controller.signal)
          .then((snap) => {
            if (generation !== this.generation || this.state.activeRunId !== target) return;
            applyRunSnapshotToState(this.projection, snap);
            const ready = this.computeCanControl();
            this.publish({ canControl: ready, canSend: ready });
          })
          .catch(() => { /* fallback: reconnect cycle will recover if needed */ })
          .finally(() => {
            this.resyncing = false;
          });
      },
    }).catch(error => this.handleFailure(generation, controller.signal, error));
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

    try {
      const meta = await client.runsMeta(controller.signal);
      if (generation !== this.generation) return;
      applyRunsMetaToState(this.projection, meta);

      const targetRunId = this.state.activeRunId;
      if (targetRunId) {
        try {
          const snap = await client.runSnapshot(targetRunId, controller.signal);
          if (generation !== this.generation) return;
          applyRunSnapshotToState(this.projection, snap);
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
      this.openStreamForCurrentRun(generation, client, controller, this.projection.sequence);
    } catch (error) {
      this.handleFailure(generation, controller.signal, error, { loadingRuns: false });
    }
  };

  private cancel() {
    this.selecting = false;
    this.resyncing = false;
    this.generation++;
    this.controller?.abort();
    this.controller = null;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.flushScheduler.clear();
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
    this.projection.prices = {};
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
    if (!this.client || this.state.status !== 'connected') {
      throw new LanError('当前离线，暂无法刷新会话', 'NOT_READY');
    }
    const generation = this.generation;
    this.publish({ loadingRuns: true, runsError: null });
    try {
      const meta = await this.client.runsMeta();
      if (generation !== this.generation) return;
      applyRunsMetaToState(this.projection, meta);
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
    this.generation++;
    const generation = this.generation;
    this.controller?.abort();
    const controller = this.controller = new AbortController();
    try {
      const snap = await client.runSnapshot(trimmed, controller.signal);
      if (generation !== this.generation) return;
      applyRunSnapshotToState(this.projection, snap);
      this.selecting = false;
      this.publish({ switchingSession: false, canControl: true, canSend: true });
      this.openStreamForCurrentRun(generation, client, controller, this.projection.sequence);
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
    syncPricingView(blank, this.projection.prices);
    this.state = { ...this.state, activeRunId: '', view: blank };
    if (this.client && this.state.status === 'connected') {
      const client = this.client;
      this.generation++;
      const generation = this.generation;
      this.controller?.abort();
      const controller = this.controller = new AbortController();
      this.publish({ canControl: true, canSend: true });
      this.openStreamForCurrentRun(generation, client, controller, this.projection.sequence);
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
    const runId = this.activeRunId();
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

  reply = (answer: string) => this.runActions.reply(answer);
  stop = () => this.runActions.stop();
  stopMinion = (targetId: string, reason?: string) => this.runActions.stopMinion(targetId, reason);
  retryMinion = (targetId: string) => this.runActions.retryMinion(targetId);
  compactMinion = (targetId?: string, options?: { resumeAfter?: boolean }) =>
    this.runActions.compactMinion(targetId, options);
  readArtifact = (path: string) => this.runActions.readArtifact(path);
  readDiff = (path: string) => this.runActions.readDiff(path);
  listFiles = () => this.runActions.listFiles();

  listModelProfiles = () => this.configActions.listModelProfiles();
  getModelProfileRaw = (id: string) => this.configActions.getModelProfileRaw(id);
  switchModelProfile = (profileId: string) => this.configActions.switchModelProfile(profileId);
  saveModelProfile = (input: SaveModelProfileInput) => this.configActions.saveModelProfile(input);
  deleteModelProfile = (id: string) => this.configActions.deleteModelProfile(id);
  fetchRemoteModels = (params: FetchRemoteModelsInput) => this.configActions.fetchRemoteModels(params);
  getLimitsConfig = () => this.configActions.getLimitsConfig();
  updateLimitsConfig = (patch: LimitsConfig, persist: boolean) => this.configActions.updateLimitsConfig(patch, persist);
  getCompactConfig = () => this.configActions.getCompactConfig();
  updateCompactConfig = (scope: 'global' | 'project', value: Partial<CompactConfig>) =>
    this.configActions.updateCompactConfig(scope, value);
  getResourceStatus = () => this.configActions.getResourceStatus();
  toggleResource = (kind: 'plugin' | 'mcp' | 'skill', id: string, enabled?: boolean) =>
    this.configActions.toggleResource(kind, id, enabled);
  reloadResources = () => this.configActions.reloadResources();
  checkForUpdates = (currentVersion?: string) => this.configActions.checkForUpdates(currentVersion);
}

export function createStoredConnection() {
  return new LanConnection(loadCredentials(), loadLastAddress());
}
