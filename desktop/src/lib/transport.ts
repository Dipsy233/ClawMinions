import type {
  BridgeFrame,
  CompactSettings,
  CompactConfig,
  FetchRemoteModelsResult,
  FileDiffPayload,
  GitChangedFile,
  LimitsConfig,
  ModelProfileInfo,
  RawModelProfileDocument,
  RawModelProfilePayload,
  RecentRunSummary,
  ResourceStatusSummary,
  RunSnapshotPayload,
  UpdateCheckResult,
  WorkspaceFilePayload,
  WorkspaceRunGroup,
} from '../types/bridge';

type FrameListener = (frame: BridgeFrame) => void;
type ErrorListener = (message: string) => void;

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

class DesktopTransport {
  private readonly frameListeners = new Set<FrameListener>();
  private readonly stderrListeners = new Set<ErrorListener>();
  private readonly exitListeners = new Set<() => void>();
  private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private rpcSeq = 0;
  private initialized = false;
  private initPromise: Promise<boolean> | null = null;
  private unlisteners: Array<() => void> = [];

  async init(): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    if (this.initialized) return true;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const { listen } = await import('@tauri-apps/api/event');

      const unMsg = await listen<BridgeFrame>('claw://message', (ev) => {
        const frame = ev.payload;
        if (frame && frame.type === 'response') {
          const waiter = this.pending.get(frame.id);
          if (waiter) {
            this.pending.delete(frame.id);
            if (frame.ok) waiter.resolve(frame.result);
            else waiter.reject(new Error(frame.error || 'Bridge RPC failed'));
          }
          return;
        }
        for (const listener of this.frameListeners) {
          try {
            listener(frame);
          } catch {
            /* isolate listener errors */
          }
        }
      });

      const unErr = await listen<string>('claw://stderr', (ev) => {
        for (const listener of this.stderrListeners) listener(ev.payload);
      });

      const unExit = await listen<{ closed?: boolean }>('claw://exit', () => {
        for (const [, waiter] of this.pending) {
          waiter.reject(new Error('ClawMinions bridge process closed'));
        }
        this.pending.clear();
        for (const listener of this.exitListeners) listener();
      });

      this.unlisteners = [unMsg, unErr, unExit];
      this.initialized = true;
      return true;
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  }

  dispose(): void {
    for (const waiter of this.pending.values()) waiter.reject(new Error('Desktop transport disposed'));
    this.pending.clear();
    for (const un of this.unlisteners) un();
    this.unlisteners = [];
    this.initialized = false;
    this.initPromise = null;
  }

  onFrame(listener: FrameListener): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  onStderr(listener: ErrorListener): () => void {
    this.stderrListeners.add(listener);
    return () => this.stderrListeners.delete(listener);
  }

  onExit(listener: () => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  async getDefaultWorkspace(): Promise<string> {
    if (!isTauriRuntime()) return '';
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<string>('get_default_workspace');
  }

  async pickWorkspaceFolder(defaultPath?: string): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      directory: true,
      multiple: false,
      defaultPath: defaultPath || undefined,
      title: '选择工作区目录 · ClawMinions',
    });
    return typeof selected === 'string' ? selected : null;
  }

  async openPathExternal(path: string): Promise<void> {
    if (!isTauriRuntime()) return;
    const { openPath } = await import('@tauri-apps/plugin-opener');
    await openPath(path);
  }

  async openUrlExternal(url: string): Promise<void> {
    if (!url) return;
    if (isTauriRuntime()) {
      const { openUrl } = await import('@tauri-apps/plugin-opener');
      await openUrl(url);
      return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  async startBridge(workspace: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await this.init();
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('bridge_start', { workspace });
  }

  async stopBridge(): Promise<void> {
    if (!isTauriRuntime()) return;
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('bridge_stop');
  }

  async rpc<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!isTauriRuntime()) {
      throw new Error('Desktop bridge requires Tauri runtime');
    }
    const { invoke } = await import('@tauri-apps/api/core');
    const id = `rpc_${++this.rpcSeq}`;
    const promise = new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`Bridge RPC timeout (${method})`));
        }
      }, 30000);
      this.pending.set(id, {
        resolve: (val) => {
          window.clearTimeout(timer);
          resolve(val as T);
        },
        reject: (err) => {
          window.clearTimeout(timer);
          reject(err);
        },
      });
    });
    // Attach rejection handling before IPC can fail or an exit can reject waiters.
    void invoke('bridge_send', { message: { id, method, params } }).catch((error: unknown) => {
      const waiter = this.pending.get(id);
      if (!waiter) return;
      this.pending.delete(id);
      waiter.reject(error instanceof Error ? error : new Error(String(error)));
    });
    return promise;
  }

  getRunSnapshot(runId: string) {
    return this.rpc<RunSnapshotPayload>('getRunSnapshot', { runId });
  }

  subscribeRun(runId: string | null, sinceSeq?: number) {
    return this.rpc<{ ok: boolean; runId: string | null; resyncRequired?: boolean }>('subscribeRun', {
      runId,
      ...(typeof sinceSeq === 'number' && Number.isFinite(sinceSeq) ? { sinceSeq } : {}),
    });
  }

  startGoal(goal: string, options: { detached?: boolean } = {}) {
    return this.rpc<{ ok: boolean; runId?: string; runDir?: string }>('startGoal', {
      goal,
      ...(options.detached ? { detached: true } : {}),
    });
  }

  startNewSession(goal?: string) {
    return this.rpc<{ ok: boolean; runDir?: string }>('startNewSession', goal ? { goal } : {});
  }

  replyQuestion(answer: string, runId?: string) {
    return this.rpc<{ ok: boolean; runId?: string }>('replyQuestion', {
      answer,
      ...(runId ? { runId } : {}),
    });
  }

  continueRun(followUp: string, options: { maxTokens?: number; targetId?: string; runId?: string; detached?: boolean } = {}) {
    return this.rpc<{ ok: boolean; runId?: string }>('continueRun', { followUp, ...options });
  }

  sendFromUser(content: string, targetId?: string, runId?: string) {
    return this.rpc<{ ok: boolean; runId?: string }>('sendFromUser', {
      content,
      ...(targetId ? { targetId } : {}),
      ...(runId ? { runId } : {}),
    });
  }

  stopRun(reason?: string, runId?: string) {
    return this.rpc<{ ok: boolean; runId?: string }>('stop', {
      ...(reason ? { reason } : {}),
      ...(runId ? { runId } : {}),
    });
  }

  listRecentRuns() {
    return this.rpc<RecentRunSummary[]>('listRecentRuns');
  }

  listWorkspacesRuns(workspaces: string[]) {
    return this.rpc<WorkspaceRunGroup[]>('listWorkspacesRuns', { workspaces });
  }

  switchSessionToRun(runIdOrDir: string) {
    return this.rpc<{ ok: boolean; runDir: string }>('switchSessionToRun', { runIdOrDir });
  }

  deleteRun(workspace: string, runId: string, directory?: string) {
    return this.rpc<{ ok: boolean; wasActive: boolean }>('deleteRun', {
      workspace,
      runId,
      ...(directory ? { directory } : {}),
    });
  }

  switchModelProfile(profileId: string) {
    return this.rpc<ModelProfileInfo>('switchModelProfile', { profileId });
  }

  getModelProfileRaw(id: string) {
    return this.rpc<RawModelProfilePayload>('getModelProfileRaw', { id });
  }

  saveModelProfile(params: {
    id: string;
    scope: 'global' | 'project';
    profile: RawModelProfileDocument;
    activate?: boolean;
    previousId?: string;
    previousScope?: 'global' | 'project';
  }) {
    return this.rpc<{ id: string; filePath: string; profiles: ModelProfileInfo[] }>('saveModelProfile', params);
  }

  deleteModelProfile(id: string) {
    return this.rpc<{ ok: boolean; profiles: ModelProfileInfo[] }>('deleteModelProfile', { id });
  }

  fetchRemoteModels(params: {
    protocol: string;
    baseUrl?: string;
    apiKey?: string;
    apiKeyEnv?: string;
    headers?: Record<string, string>;
  }) {
    return this.rpc<FetchRemoteModelsResult>('fetchRemoteModels', params);
  }

  getCompactConfig() {
    return this.rpc<CompactSettings>('getCompactConfig');
  }

  updateCompactConfig(scope: 'global' | 'project', value: Partial<CompactConfig>) {
    return this.rpc<CompactConfig>('updateCompactConfig', { scope, value });
  }

  updateLimitsConfig(patch: LimitsConfig, persist = false) {
    return this.rpc<LimitsConfig>('updateLimitsConfig', { patch, persist });
  }

  getResourceStatus() {
    return this.rpc<ResourceStatusSummary | null>('getResourceStatus');
  }

  toggleResource(kind: 'plugin' | 'mcp' | 'skill', id: string, enabled?: boolean) {
    return this.rpc<{ enabled: boolean; resources: ResourceStatusSummary | null }>('toggleResource', {
      kind,
      id,
      ...(enabled !== undefined ? { enabled } : {}),
    });
  }

  reloadResources() {
    return this.rpc<ResourceStatusSummary | null>('reloadResources');
  }

  expandSkillCommand(skillName: string, taskText?: string) {
    return this.rpc<string>('expandSkillCommand', taskText ? { skillName, taskText } : { skillName });
  }

  runPluginCommand(name: string, args = '') {
    return this.rpc<{ output: string; notifications: string[]; limits?: LimitsConfig }>('runPluginCommand', {
      name,
      args,
    });
  }

  exportTraceReport(outputPath?: string, runId?: string) {
    return this.rpc<{ path: string }>('exportTraceReport', {
      ...(outputPath ? { outputPath } : {}),
      ...(runId ? { runId } : {}),
    });
  }

  getFileDiff(path: string) {
    return this.rpc<FileDiffPayload>('getFileDiff', { path });
  }

  readWorkspaceFile(path: string) {
    return this.rpc<WorkspaceFilePayload>('readWorkspaceFile', { path });
  }

  listGitChangedFiles() {
    return this.rpc<GitChangedFile[]>('listGitChangedFiles');
  }

  checkForUpdates(currentVersion?: string) {
    return this.rpc<UpdateCheckResult>('checkForUpdates', currentVersion ? { currentVersion } : {});
  }
}

export const transport = new DesktopTransport();
