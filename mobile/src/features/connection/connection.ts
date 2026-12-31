import { attachmentOnlyText } from '@claw-web/lib/attachments';
import { attachmentScope } from '../../lib/attachments';
import { historyBeforeSeq, initialView, prependChatHistory, syncPricingView, type Prices } from '@claw-view';
import type {
  AttachmentRef,
  CompactConfig,
  Credentials,
  LanMethod,
  LanRunHistory,
  LimitsConfig,
} from '../../types/lan';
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
  isModelDeltaFrame,
  parseSessionKey,
  StreamFlushScheduler,
  workspaceSelection,
  type ConnectionState,
  type StreamProjectionContext,
} from './stream-consumer';
import {
  createConfigRpcActions,
  createRunRpcActions,
  type FetchRemoteModelsInput,
  type SaveModelProfileInput,
} from './connection-rpc';
export class LanConnection {
  private listeners = new Set<() => void>();
  private controller: AbortController | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private flushScheduler = new StreamFlushScheduler(40);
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
    this.runActions = createRunRpcActions(invokeRpc, () => ({
      runId: this.activeRunId(),
      sessionKey: this.state.activeSessionKey || undefined,
      question: this.state.view.question,
    }));
    const settingsRpc = async <T,>(...args: Parameters<typeof invokeRpc>) => {
      const [method, params, ...options] = args;
      if (method === 'checkForUpdates') return invokeRpc<T>(...args);
      const workspaceKey = this.state.activeWorkspaceKey;
      const generation = this.generation;
      const result = await invokeRpc<T>(method, workspaceKey ? { ...params, workspaceKey } : params, ...options);
      if (generation !== this.generation || workspaceKey !== this.state.activeWorkspaceKey) {
        throw new LanError('连接或工作区已切换，请刷新设置', 'WORKSPACE_CHANGED');
      }
      return result;
    };
    this.configActions = createConfigRpcActions(settingsRpc, patch => this.publish(patch));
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

  private activeSessionTarget(): string {
    return this.state.activeSessionKey || this.activeRunId();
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

  private scheduleStreamFlush(ready: boolean, delayMs?: number) {
    this.flushScheduler.schedule(ready, flushedReady => {
      const can = flushedReady && this.computeCanControl();
      this.state = { ...this.state, canControl: can, canSend: can, revision: this.state.revision + 1 };
      for (const listener of this.listeners) listener();
    }, delayMs);
  }

  private handleFailure(generation: number, signal: AbortSignal, error: unknown) {
    if (generation !== this.generation || signal.aborted) return;
    const unauthorized = error instanceof LanError && error.code === 'UNAUTHORIZED';
    // Retire this generation before listeners or buffered SSE callbacks can act on it.
    this.cancel();
    if (!unauthorized) {
      this.retry = setTimeout(() => { void this.connect(); }, Math.min(1000 * 2 ** this.attempt++, 15000));
    }
    this.publish({
      status: unauthorized ? 'unauthorized' : 'reconnecting',
      canControl: false,
      canSend: false,
      switchingSession: false,
      loadingRuns: false,
      error: error instanceof Error ? error.message : String(error),
    });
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
      this.publish({
        credentials,
        address: credentials.address,
        activeRunId: '',
        activeSessionKey: '',
        ...workspaceSelection(this.state, '', ''),
        view: initialView(),
      });
      await this.connect();
    } catch (error) {
      if (generation === this.generation) {
        this.publish({ status: 'disconnected', error: String(error instanceof Error ? error.message : error) });
      }
      throw error;
    }
  };

  private openStreamForCurrentRun(generation: number, client: LanTransport, controller: AbortController, since: number) {
    const sessionKey = this.state.activeSessionKey || null;
    const runId = sessionKey ? null : (this.state.activeRunId || null);
    void client.openStream({
      sessionKey,
      runId,
      since,
      signal: controller.signal,
      onFrame: (frame, seq) => {
        if (generation !== this.generation) return;
        if (typeof seq === 'number' && seq > this.projection.sequence) this.projection.sequence = seq;
        applyLanFrameToState(this.projection, frame);
        const ready = this.computeCanControl();
        if (isModelDeltaFrame(frame)) {
          this.scheduleStreamFlush(ready, 80);
        } else if (isEphemeralFrame(frame)) {
          this.scheduleStreamFlush(ready, 40);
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
      onResyncRequired: ({ sequence, runId: requestedRun, sessionKey: requestedSession }) => {
        if (generation !== this.generation) return;
        if (requestedSession ? requestedSession !== sessionKey : requestedRun && requestedRun !== this.state.activeRunId) return;
        // A gap replaces `synced`, even in standby. Rebuild the subscription from fresh
        // metadata and snapshot rather than applying live frames over a pending snapshot.
        this.projection.sequence = sequence;
        if (this.attempt > 0) {
          this.handleFailure(generation, controller.signal, new LanError('会话同步进度已过期，正在重试'));
          return;
        }
        this.attempt++;
        void this.connect();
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

      const targetSession = this.activeSessionTarget();
      if (targetSession) {
        try {
          const snap = await client.runSnapshot(targetSession, controller.signal);
          if (generation !== this.generation) return;
          applyRunSnapshotToState(this.projection, snap);
        } catch (err) {
          if (generation !== this.generation) return;
          // If the previously viewed run was deleted, fall back cleanly to blank standby.
          if (err instanceof LanError && (err.code === 'RUN_NOT_FOUND' || err.code === 'UNKNOWN_WORKSPACE' || err.code === 'HTTP_404')) {
            this.state = {
              ...this.state,
              activeRunId: '',
              activeSessionKey: '',
              view: initialView(),
            };
          } else {
            throw err;
          }
        }
      }

      this.publish({ loadingRuns: false, runsError: null });
      this.openStreamForCurrentRun(generation, client, controller, this.projection.sequence);
    } catch (error) {
      this.handleFailure(generation, controller.signal, error);
    }
  };

  private cancel() {
    this.selecting = false;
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
      activeSessionKey: '',
      activeWorkspaceKey: '',
      activeWorkspaceName: '',
      view: initialView(),
      recentRuns: [],
      runningRunIds: [],
      runningSessionKeys: [],
      workspaces: [],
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

  /** Fetch only earlier communications; do not reset the live SSE cursor or replay member state. */
  loadOlderChat = async (): Promise<boolean> => {
    const { view, activeSessionKey, activeWorkspaceKey } = this.state;
    const runId = this.activeRunId();
    const generation = this.generation;
    const beforeSeq = historyBeforeSeq(view);
    if (!runId || beforeSeq === undefined) return false;
    const page = await this.rpc<LanRunHistory>('getRunHistory', {
      runId, beforeSeq,
      ...(activeSessionKey ? { sessionKey: activeSessionKey } : {}),
      ...(activeWorkspaceKey ? { workspaceKey: activeWorkspaceKey } : {}),
    }, false, true);
    if (generation !== this.generation || this.state.view !== view || this.state.activeSessionKey !== activeSessionKey
      || this.state.activeWorkspaceKey !== activeWorkspaceKey || historyBeforeSeq(view) !== beforeSeq) return false;
    if (page.runId !== runId || (activeSessionKey && page.sessionKey && page.sessionKey !== activeSessionKey)
      || (activeWorkspaceKey && page.workspaceKey && page.workspaceKey !== activeWorkspaceKey)) {
      throw new LanError('收到其他会话的聊天记录', 'SESSION_CHANGED');
    }
    if (!Array.isArray(page.events) || typeof page.hasMore !== 'boolean' || !prependChatHistory(view, page, beforeSeq)) {
      throw new LanError('聊天记录分页无效，请重新加载', 'PROTOCOL');
    }
    this.publish();
    return true;
  };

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

  /** Stateless session selection: loads run snapshot locally and switches SSE to ?sessionKey= (or ?runId=) without disturbing PC focus. */
  selectSession = async (sessionKeyOrRunId: string) => {
    const trimmed = sessionKeyOrRunId.trim();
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
      // The old SSE stream was closed before requesting the new snapshot. Recover
      // the previous session through connect() instead of exposing a stale live view.
      this.handleFailure(generation, controller.signal, error);
      throw error;
    }
  };

  /** Switch to local blank standby without resetting or disturbing the PC screen. */
  enterStandby = (workspaceKey?: string) => {
    const nextWsKey = workspaceKey?.trim();
    const matchedWs = nextWsKey
      ? this.state.workspaces.find(w => w.workspaceKey === nextWsKey)
      : undefined;
    const workspacePatch = nextWsKey
      ? workspaceSelection(this.state, nextWsKey, matchedWs?.name || '')
      : {};
    if (!this.state.activeRunId && !this.state.activeSessionKey && !this.state.view.runId) {
      if (nextWsKey && nextWsKey !== this.state.activeWorkspaceKey) {
        this.publish(workspacePatch);
      }
      return;
    }
    const blank = initialView();
    syncPricingView(blank, this.projection.prices);
    this.state = {
      ...this.state,
      activeRunId: '',
      activeSessionKey: '',
      ...workspacePatch,
      view: blank,
    };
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

  startNewSession = async (goal?: string, workspaceKey?: string, attachments?: AttachmentRef[]) => {
    const trimmed = goal?.trim();
    const cleanAttachments = attachments && attachments.length > 0 ? attachments : undefined;
    if (!trimmed && !cleanAttachments) {
      this.enterStandby(workspaceKey);
      return { ok: true };
    }
    return this.startGoal(trimmed || '', workspaceKey, cleanAttachments);
  };

  startGoal = async (goal: string, workspaceKey?: string, attachments?: AttachmentRef[]) => {
    const cleanAttachments = attachments && attachments.length > 0 ? attachments : undefined;
    const trimmed = goal.trim() || attachmentOnlyText(cleanAttachments);
    if (!trimmed) throw new LanError('任务内容不能为空', 'INPUT');
    const resolvedWsKey = (workspaceKey ?? this.state.activeWorkspaceKey ?? '').trim();
    const res = await this.rpc<{ ok: boolean; runId?: string; sessionKey?: string; workspaceKey?: string; workspaceName?: string }>(
      'startGoal',
      {
        goal: trimmed,
        ...(resolvedWsKey ? { workspaceKey: resolvedWsKey } : {}),
        ...(cleanAttachments ? { attachments: cleanAttachments } : {}),
      },
      true,
    );
    const nextTarget = res?.sessionKey || res?.runId;
    if (nextTarget) {
      await this.selectSession(nextTarget);
    }
    return res;
  };

  send = async (content: string, targetId?: string, attachments?: AttachmentRef[]) => {
    const cleanAttachments = attachments && attachments.length > 0 ? attachments : undefined;
    const trimmed = content.trim() || attachmentOnlyText(cleanAttachments);
    if (!trimmed) throw new LanError('消息不能为空', 'INPUT');
    const runId = this.activeRunId();
    if (!runId || this.state.view.status === 'idle') {
      return this.startGoal(trimmed, this.state.activeWorkspaceKey || undefined, cleanAttachments);
    }
    const sessionKey = this.state.activeSessionKey || '';
    const running = this.state.view.status === 'running';
    return this.rpc(
      running ? 'sendFromUser' : 'continueRun',
      {
        ...(sessionKey ? { sessionKey } : {}),
        runId,
        [running ? 'content' : 'followUp']: trimmed,
        ...(targetId ? { targetId } : {}),
        ...(!running && targetId ? { onlyTarget: true } : {}),
        ...(cleanAttachments ? { attachments: cleanAttachments } : {}),
      },
      true,
    );
  };

  uploadAttachment = async (
    bytes: Uint8Array,
    options: { mime: string; name?: string; signal?: AbortSignal },
  ): Promise<AttachmentRef> => {
    if (!this.client || this.state.status !== 'connected' || !this.state.canControl) {
      throw new LanError('当前离线，请等待恢复连接后再试', 'NOT_READY');
    }
    return this.client.uploadAttachment(bytes, {
      ...options,
      workspaceKey: this.state.activeWorkspaceKey || undefined,
      sessionKey: this.state.activeSessionKey || undefined,
    });
  };

  fetchAttachmentBlob = async (ref: AttachmentRef, scope: string, signal?: AbortSignal): Promise<Blob> => {
    if (!this.client || this.state.status !== 'connected') {
      throw new LanError('当前离线，暂无法加载附件', 'NOT_READY');
    }
    if (scope !== attachmentScope(this.state)) throw new LanError('工作区或会话已变更', 'NOT_READY');
    return this.client.fetchAttachmentBlob(ref, {
      workspaceKey: this.state.activeWorkspaceKey || undefined,
      sessionKey: this.state.activeSessionKey || undefined,
      signal,
    });
  };

  deleteRun = async (sessionKeyOrRunId: string) => {
    const trimmed = sessionKeyOrRunId.trim();
    const parsed = parseSessionKey(trimmed);
    const matched = parsed
      ? this.state.recentRuns.find(r => r.sessionKey === trimmed)
      : this.state.recentRuns.find(r => r.runId === trimmed);
    const sessionKey = parsed ? trimmed : (matched?.sessionKey?.trim() || '');
    const runId = parsed ? parsed.runId : trimmed;
    const res = await this.rpc<{ ok: boolean; wasActive?: boolean }>(
      'deleteRun',
      {
        ...(sessionKey ? { sessionKey } : {}),
        runId,
      },
      false,
      true,
    );
    const nextRuns = this.state.recentRuns.filter(r => {
      if (sessionKey && r.sessionKey) return r.sessionKey !== sessionKey;
      return r.runId !== runId;
    });
    const nextRunningSessionKeys = sessionKey
      ? this.state.runningSessionKeys.filter(sk => sk !== sessionKey)
      : this.state.runningSessionKeys;
    const hitActive = sessionKey && this.state.activeSessionKey
      ? this.state.activeSessionKey === sessionKey
      : this.state.activeRunId === runId;
    if (hitActive) {
      this.enterStandby();
    }
    this.publish({ recentRuns: nextRuns, runningSessionKeys: nextRunningSessionKeys });
    void this.refreshSessions().catch(() => {});
    return res;
  };
  reply = (answer: string, attachments?: AttachmentRef[]) => this.runActions.reply(answer || attachmentOnlyText(attachments), attachments);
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
