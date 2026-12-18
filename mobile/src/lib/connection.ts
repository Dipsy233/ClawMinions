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
  LanSnapshot,
  LimitsConfig,
  ModelProfileInfo,
  RawModelProfileDocument,
  RawModelProfilePayload,
  RecentRun,
  ResourceStatusSummary,
  UpdateCheckResult,
} from '../types/lan';
import { LanError, LanTransport, loadCredentials, loadLastAddress, pairDevice, saveCredentials, saveLastAddress } from './transport';

export interface ConnectionState {
  status: ConnectionStatus;
  error: string | null;
  credentials: Credentials | null;
  address: string;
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
  private client: LanTransport | null = null;
  private generation = 0;
  private sequence = 0;
  private prices: Prices = {};
  private attempt = 0;
  private selecting = false;
  private restoring = false;
  private state: ConnectionState;

  constructor(credentials: Credentials | null = null, fallbackAddress = '') {
    this.state = {
      status: 'disconnected',
      error: null,
      credentials,
      address: credentials?.address || fallbackAddress,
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
    return status === 'connected' && !this.selecting && !this.restoring;
  }

  private publish(patch: Partial<ConnectionState> = {}) {
    this.state = { ...this.state, ...patch, revision: this.state.revision + 1 };
    for (const listener of this.listeners) listener();
  }

  private frame(frame: LanFrame) {
    const view = this.state.view;
    switch (frame.type) {
      case 'session_reset':
        this.restoring = true;
        this.state = { ...this.state, view: initialView(), canControl: false, canSend: false };
        syncPricingView(this.state.view, this.prices);
        break;
      case 'ready':
        view.runId = frame.payload.runDir.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || '';
        this.restoring = false;
        this.prices = frame.payload.models || {};
        syncPricingView(view, this.prices);
        this.state = {
          ...this.state,
          recentRuns: Array.isArray(frame.payload.recentRuns) && frame.payload.recentRuns.length > 0
            ? frame.payload.recentRuns
            : this.state.recentRuns,
          ...(Array.isArray(frame.payload.recentRuns) && frame.payload.recentRuns.length > 0 ? { runsError: null } : {}),
          projectName: frame.payload.projectName,
          ...(frame.payload.appVersion ? { appVersion: frame.payload.appVersion } : {}),
          ...(Array.isArray(frame.payload.profiles) ? { profiles: frame.payload.profiles } : {}),
          ...(frame.payload.limits ? { limits: frame.payload.limits } : {}),
          ...(frame.payload.resources !== undefined ? { resources: frame.payload.resources } : {}),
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
      case 'session_snapshot':
        hydrateRuntimeSnapshot(view, frame);
        break;
      case 'event':
        projectEvent(view, frame.event, this.prices);
        break;
      case 'events_batch':
        for (const event of frame.events) projectEvent(view, event, this.prices);
        break;
      case 'background_runs':
        this.state = { ...this.state, runningRunIds: Array.isArray(frame.runningRunIds) ? frame.runningRunIds : [] };
        break;
      case 'bridge_error':
        this.state = { ...this.state, error: frame.error };
        break;
    }
  }

  private snapshot(value: LanSnapshot) {
    if (!Number.isSafeInteger(value.sequence) || value.sequence < 0 || !Array.isArray(value.frames)) {
      throw new LanError('PC 会话快照格式错误', 'PROTOCOL');
    }
    this.restoring = false;
    this.state = { ...this.state, view: initialView() };
    for (const frame of value.frames) this.frame(frame);
    this.sequence = value.sequence;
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
      this.publish({ credentials, address: credentials.address });
      await this.connect();
    } catch (error) {
      if (generation === this.generation) {
        this.publish({ status: 'disconnected', error: String(error instanceof Error ? error.message : error) });
      }
      throw error;
    }
  };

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
      canControl: false,
      canSend: false,
      error: null,
    });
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
    try {
      const snapshot = await client.snapshot(controller.signal);
      if (generation !== this.generation) return;
      this.snapshot(snapshot);
      this.publish();
      // Opening the authenticated stream confirms replay coverage before controls unlock.
      void client.stream(this.sequence, controller.signal, event => {
        if (generation !== this.generation) return;
        if ('frames' in event) this.snapshot(event);
        else {
          if (!Number.isSafeInteger(event.sequence) || event.sequence < 1 || !event.frame || typeof event.frame !== 'object') {
            throw new LanError('PC 会话事件格式错误', 'PROTOCOL');
          }
          if (event.sequence <= this.sequence) return;
          if (event.sequence !== this.sequence + 1) throw new LanError('会话事件序号不连续，正在重新同步', 'GAP');
          this.sequence = event.sequence;
          this.frame(event.frame);
        }
        const ready = this.computeCanControl();
        this.publish({ canControl: ready, canSend: ready });
      }, syncedSequence => {
        if (generation !== this.generation) return;
        if (syncedSequence !== this.sequence) throw new LanError('PC 实时同步序号不匹配，正在重新同步', 'GAP');
        this.attempt = 0;
        const ready = this.computeCanControl('connected');
        this.publish({ status: 'connected', canControl: ready, canSend: ready, switchingSession: false });
        void this.loadSessionsAfterSync(generation);
      }).catch(failed);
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
    this.generation++;
    this.controller?.abort();
    this.controller = null;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.clearRunsRetry();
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
    sessionBound = mutation,
    suppressGlobalError = false,
  ): Promise<T> {
    if (!this.client || this.state.status !== 'connected' || (mutation && !this.state.canControl)) {
      throw new LanError('请等待当前 PC 会话同步完成后再操作', 'NOT_READY');
    }
    const generation = this.generation;
    try {
      return await this.client.rpc<T>(method, params, sessionBound ? this.state.view.runId || '' : undefined);
    } catch (error) {
      if (generation === this.generation) {
        if (!suppressGlobalError) {
          this.publish({
            error: error instanceof LanError && error.uncertain
              ? `${error.message}。发送结果未知，请查看会话后再决定是否重发。`
              : error instanceof Error ? error.message : String(error),
          });
        }
        if (error instanceof LanError && (error.code === 'UNAUTHORIZED' || error.code === 'SESSION_CHANGED' || error.uncertain)) {
          void this.connect();
        }
      }
      throw error;
    }
  }

  private async loadSessionsAfterSync(generation: number) {
    this.clearRunsRetry();
    this.publish({ loadingRuns: true, runsError: null });
    try {
      const recentRuns = await this.rpc<RecentRun[]>('listRecentRuns', {}, false, false, true);
      if (generation !== this.generation) return;
      this.publish({
        recentRuns: Array.isArray(recentRuns) ? recentRuns : this.state.recentRuns,
        loadingRuns: false,
        runsError: null,
      });
    } catch {
      if (generation !== this.generation || this.state.status !== 'connected') return;
      // Retry once after a short delay if the initial post-sync fetch failed.
      this.runsRetryTimer = setTimeout(() => {
        this.runsRetryTimer = null;
        if (generation !== this.generation || this.state.status !== 'connected') return;
        void this.rpc<RecentRun[]>('listRecentRuns', {}, false, false, true).then(
          recentRuns => {
            if (generation !== this.generation) return;
            this.publish({
              recentRuns: Array.isArray(recentRuns) ? recentRuns : this.state.recentRuns,
              loadingRuns: false,
              runsError: null,
            });
          },
          retryError => {
            if (generation !== this.generation) return;
            const message = retryError instanceof Error ? retryError.message : String(retryError);
            this.publish({ loadingRuns: false, runsError: message || '加载历史会话失败' });
          },
        );
      }, 800);
    }
  }

  refreshSessions = async () => {
    this.clearRunsRetry();
    const generation = this.generation;
    this.publish({ loadingRuns: true, runsError: null });
    try {
      const recentRuns = await this.rpc<RecentRun[]>('listRecentRuns', {}, false, false, true);
      if (generation === this.generation) {
        this.publish({
          recentRuns: Array.isArray(recentRuns) ? recentRuns : this.state.recentRuns,
          loadingRuns: false,
          runsError: null,
        });
      }
    } catch (error) {
      if (generation === this.generation) {
        const message = error instanceof Error ? error.message : String(error);
        this.publish({ loadingRuns: false, runsError: message || '加载历史会话失败' });
      }
      throw error;
    }
  };

  selectSession = async (runId: string) => {
    if (!this.client || !this.state.canControl || this.selecting) {
      throw new LanError('请先等待当前 PC 会话同步完成', 'NOT_READY');
    }
    const generation = this.generation;
    this.selecting = true;
    this.publish({ switchingSession: true, canControl: false, canSend: false, error: null });
    try {
      await this.client.rpc('switchSessionToRun', { runIdOrDir: runId }, this.state.view.runId || '');
    } finally {
      if (generation === this.generation) {
        this.selecting = false;
        await this.connect();
      }
    }
  };

  startNewSession = async (goal?: string) => {
    const trimmed = goal?.trim();
    const res = await this.rpc('startNewSession', trimmed ? { goal: trimmed } : {}, true);
    return res;
  };

  startGoal = (goal: string) => {
    if (!goal.trim()) throw new LanError('任务内容不能为空', 'INPUT');
    return this.rpc('startGoal', { goal: goal.trim() }, true);
  };

  send = async (content: string, targetId?: string) => {
    const trimmed = content.trim();
    if (!trimmed) throw new LanError('消息不能为空', 'INPUT');
    if (!this.state.view.runId || this.state.view.status === 'idle') {
      return this.rpc('startGoal', { goal: trimmed }, true);
    }
    const running = this.state.view.status === 'running';
    return this.rpc(
      running ? 'sendFromUser' : 'continueRun',
      { [running ? 'content' : 'followUp']: content, ...(targetId ? { targetId } : {}) },
      true,
    );
  };

  reply = (answer: string) => this.rpc('replyQuestion', { answer }, true);
  stop = () => this.rpc('stop', {}, true);
  readArtifact = (path: string) => this.rpc<ArtifactPreview>('readWorkspaceFile', { path }, false, true);
  readDiff = (path: string) => this.rpc<ArtifactDiffPayload>('getFileDiff', { path }, false, true);
  listFiles = () => this.rpc<Array<{ path: string; op?: 'A' | 'M' | 'D'; status?: string; additions?: number; deletions?: number }>>('listGitChangedFiles', {}, false, true);

  deleteRun = async (runId: string) => {
    const res = await this.rpc<{ ok: boolean; wasActive?: boolean }>('deleteRun', { runId }, false, false, true);
    this.publish({
      recentRuns: this.state.recentRuns.filter(r => r.runId !== runId),
    });
    void this.refreshSessions().catch(() => {});
    return res;
  };

  listModelProfiles = async () => {
    const profiles = await this.rpc<ModelProfileInfo[]>('listModelProfiles', {}, false, false, true);
    if (Array.isArray(profiles)) this.publish({ profiles });
    return Array.isArray(profiles) ? profiles : [];
  };

  getModelProfileRaw = (id: string) =>
    this.rpc<RawModelProfilePayload>('getModelProfileRaw', { id }, false, false, true);

  switchModelProfile = async (profileId: string) => {
    const res = await this.rpc<ModelProfileInfo>('switchModelProfile', { profileId }, false, false, true);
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
  }) => this.rpc<FetchRemoteModelsResult>('fetchRemoteModels', params, false, false, true);

  getLimitsConfig = async () => {
    const limits = await this.rpc<LimitsConfig>('getLimitsConfig', {}, false, false, true);
    if (limits && typeof limits === 'object') this.publish({ limits });
    return limits ?? {};
  };

  updateLimitsConfig = async (patch: LimitsConfig, persist: boolean) => {
    const limits = await this.rpc<LimitsConfig>('updateLimitsConfig', { patch, persist }, false, false, true);
    if (limits && typeof limits === 'object') this.publish({ limits });
    return limits ?? patch;
  };

  getCompactConfig = () =>
    this.rpc<CompactSettings>('getCompactConfig', {}, false, false, true);

  updateCompactConfig = (scope: 'global' | 'project', value: Partial<CompactConfig>) =>
    this.rpc<CompactSettings>('updateCompactConfig', { scope, value }, false, false, true);

  getResourceStatus = async () => {
    const resources = await this.rpc<ResourceStatusSummary | null>('getResourceStatus', {}, false, false, true);
    this.publish({ resources: resources ?? null });
    return resources ?? null;
  };

  toggleResource = async (kind: 'plugin' | 'mcp' | 'skill', id: string, enabled?: boolean) => {
    const res = await this.rpc<{ enabled: boolean; resources: ResourceStatusSummary | null }>(
      'toggleResource',
      { kind, id, ...(typeof enabled === 'boolean' ? { enabled } : {}) },
      false,
      false,
      true,
    );
    if (res && 'resources' in res) {
      this.publish({ resources: res.resources ?? null });
    }
    return res;
  };

  reloadResources = async () => {
    const resources = await this.rpc<ResourceStatusSummary | null>('reloadResources', {}, false, false, true);
    this.publish({ resources: resources ?? null });
    void this.listModelProfiles().catch(() => {});
    return resources ?? null;
  };

  checkForUpdates = (currentVersion?: string) =>
    this.rpc<UpdateCheckResult>(
      'checkForUpdates',
      currentVersion ? { currentVersion } : {},
      false,
      false,
      true,
    );
}

export function createStoredConnection() {
  return new LanConnection(loadCredentials(), loadLastAddress());
}
