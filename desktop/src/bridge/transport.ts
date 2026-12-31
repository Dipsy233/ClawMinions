import type {
  AttachmentRef,
  BridgeFrame,
  BridgeReadyPayload,
  CompactSettings,
  CompactConfig,
  CreatePluginScaffoldOptions,
  CreatePluginScaffoldResult,
  DroppedFile,
  FetchRemoteModelsResult,
  FileDiffPayload,
  GitChangedFile,
  LimitsConfig,
  LimitsSettings,
  ModelSettings,
  ResourceSettings,
  SettingsScopeId,
  MemberProfilePayload,
  ModelProfileInfo,
  PluginConfigPayload,
  RawModelProfileDocument,
  RawModelProfilePayload,
  RecentRunSummary,
  ResourceStatusSummary,
  RunHistoryPage,
  RunSnapshotPayload,
  UpdateCheckResult,
  WorkspaceFilePayload,
  WorkspaceRunGroup,
} from './types';

export interface SessionRoutingOptions {
  sessionKey?: string | null;
  workspaceKey?: string | null;
}
function routingParams(options?: SessionRoutingOptions): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof options?.sessionKey === 'string' && options.sessionKey.trim()) {
    out.sessionKey = options.sessionKey.trim();
  }
  if (typeof options?.workspaceKey === 'string' && options.workspaceKey.trim()) {
    out.workspaceKey = options.workspaceKey.trim();
  }
  return out;
}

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

  async pickSaveFile(defaultName: string, title = '导出会话归档 · ClawMinions'): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    const { save } = await import('@tauri-apps/plugin-dialog');
    const selected = await save({
      defaultPath: defaultName,
      title,
      filters: [{ name: 'ClawMinions 会话归档', extensions: ['clawrun.json', 'json'] }],
    });
    return typeof selected === 'string' ? selected : null;
  }

  async pickOpenFile(title = '导入会话归档 · ClawMinions'): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      directory: false,
      multiple: false,
      title,
      filters: [{ name: 'ClawMinions 会话归档', extensions: ['clawrun.json', 'json'] }],
    });
    return typeof selected === 'string' ? selected : null;
  }

  async pickImageFiles(defaultPath?: string): Promise<string[]> {
    if (!isTauriRuntime()) return [];
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      directory: false,
      multiple: true,
      defaultPath: defaultPath || undefined,
      title: '选择图片附件 · ClawMinions',
      filters: [{ name: '图片 (PNG / JPEG / GIF / WebP)', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }],
    });
    if (Array.isArray(selected)) return selected.filter((x): x is string => typeof x === 'string' && Boolean(x));
    return typeof selected === 'string' && selected ? [selected] : [];
  }

  async convertLocalFileSrc(filePath: string): Promise<string> {
    if (!isTauriRuntime()) return '';
    try {
      const { convertFileSrc } = await import('@tauri-apps/api/core');
      return convertFileSrc(filePath);
    } catch {
      return '';
    }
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

  async startBridge(workspace: string, forceRestart?: boolean): Promise<void> {
    if (!isTauriRuntime()) return;
    await this.init();
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('bridge_start', {
      workspace,
      ...(forceRestart !== undefined ? { forceRestart } : {}),
    });
  }

  async stopBridge(): Promise<void> {
    if (!isTauriRuntime()) return;
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('bridge_stop');
  }

  selectWorkspace(workspace: string, options: { emitReady?: boolean } = {}) {
    return this.rpc<BridgeReadyPayload>('selectWorkspace', {
      workspace,
      ...(options.emitReady !== undefined ? { emitReady: options.emitReady } : {}),
    });
  }

  registerWorkspaces(workspaces: string[]) {
    return this.rpc<{ ok: boolean; workspaces: Array<{ workspaceKey: string; workspace: string; name: string }> }>(
      'registerWorkspaces',
      { workspaces },
    );
  }

  unregisterWorkspace(workspace: string, workspaceKey?: string) {
    return this.rpc<{ ok: boolean; removed: boolean }>('unregisterWorkspace', {
      ...(workspace ? { workspace } : {}),
      ...(workspaceKey ? { workspaceKey } : {}),
    });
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

  getMemberProfile(runId: string, minionId: string, options?: SessionRoutingOptions) {
    return this.rpc<MemberProfilePayload>('getMemberProfile', { runId, minionId, ...routingParams(options) });
  }

  getRunHistory(runId: string, beforeSeq: number, options?: SessionRoutingOptions) {
    return this.rpc<RunHistoryPage>('getRunHistory', { runId, beforeSeq, ...routingParams(options) });
  }

  getRunSnapshot(runId: string, options?: SessionRoutingOptions) {
    return this.rpc<RunSnapshotPayload>('getRunSnapshot', {
      ...(runId ? { runId } : {}),
      ...routingParams(options),
    });
  }

  subscribeRun(runId: string | null, sinceSeq?: number, options?: SessionRoutingOptions) {
    return this.rpc<{ ok: boolean; runId: string | null; sessionKey?: string | null; resyncRequired?: boolean }>('subscribeRun', {
      runId,
      ...(typeof sinceSeq === 'number' && Number.isFinite(sinceSeq) ? { sinceSeq } : {}),
      ...(options?.sessionKey !== undefined ? { sessionKey: options.sessionKey } : {}),
      ...(options?.workspaceKey !== undefined ? { workspaceKey: options.workspaceKey } : {}),
    });
  }

  startGoal(goal: string, options: { detached?: boolean; workspaceKey?: string | null; attachments?: AttachmentRef[] } = {}) {
    return this.rpc<{
      ok: boolean;
      runId?: string;
      workspaceKey?: string;
      workspaceName?: string;
      sessionKey?: string;
      runDir?: string;
    }>('startGoal', {
      goal,
      ...(options.detached ? { detached: true } : {}),
      ...(options.attachments?.length ? { attachments: options.attachments } : {}),
      ...routingParams({ workspaceKey: options.workspaceKey }),
    });
  }

  startNewSession(goal?: string, options?: { workspaceKey?: string | null; attachments?: AttachmentRef[] }) {
    return this.rpc<{
      ok: boolean;
      runId?: string;
      workspaceKey?: string;
      sessionKey?: string;
      runDir?: string;
    }>('startNewSession', {
      ...(goal ? { goal } : {}),
      ...(options?.attachments?.length ? { attachments: options.attachments } : {}),
      ...routingParams({ workspaceKey: options?.workspaceKey }),
    });
  }

  replyQuestion(answer: string, runId?: string, options?: SessionRoutingOptions & { attachments?: AttachmentRef[]; expectedQuestion?: { text: string; at: number } }) {
    return this.rpc<{ ok: boolean; runId?: string; sessionKey?: string }>('replyQuestion', {
      answer,
      ...(options?.expectedQuestion ? { expectedQuestion: options.expectedQuestion } : {}),
      ...(runId ? { runId } : {}),
      ...(options?.attachments?.length ? { attachments: options.attachments } : {}),
      ...routingParams(options),
    });
  }

  continueRun(
    followUp: string,
    options: {
      maxTokens?: number;
      maxTurns?: number;
      onlyTarget?: boolean;
      runId?: string;
      detached?: boolean;
      attachments?: AttachmentRef[];
      sessionKey?: string | null;
      workspaceKey?: string | null;
    } & ({ targetId?: string; targetIds?: never } | { targetIds: string[]; targetId?: never }) = {},
  ) {
    const { sessionKey, workspaceKey, attachments, ...rest } = options;
    return this.rpc<{ ok: boolean; runId?: string; sessionKey?: string }>('continueRun', {
      followUp,
      ...rest,
      ...(attachments?.length ? { attachments: attachments } : {}),
      ...routingParams({ sessionKey, workspaceKey }),
    });
  }

  sendFromUser(content: string, target?: string | string[], runId?: string, options?: SessionRoutingOptions & { attachments?: AttachmentRef[] }) {
    return this.rpc<{ ok: boolean; runId?: string; sessionKey?: string }>('sendFromUser', {
      content,
      ...(Array.isArray(target) ? { targetIds: target } : target ? { targetId: target } : {}),
      ...(runId ? { runId } : {}),
      ...(options?.attachments?.length ? { attachments: options.attachments } : {}),
      ...routingParams(options),
    });
  }

  stageDroppedFile(path: string, options?: SessionRoutingOptions): Promise<DroppedFile> {
    return this.rpc<DroppedFile>('attachment.stageFile', { path, ...routingParams(options) });
  }

  stageAttachmentPath(path: string, options?: SessionRoutingOptions & { name?: string; caption?: string }) {
    return this.rpc<AttachmentRef>('attachment.stagePath', {
      path,
      ...(options?.name ? { name: options.name } : {}),
      ...(options?.caption ? { caption: options.caption } : {}),
      ...routingParams(options),
    });
  }

  stageAttachmentBytes(base64: string, options?: SessionRoutingOptions & { name?: string; caption?: string }) {
    return this.rpc<AttachmentRef>('attachment.stageBytes', {
      base64,
      ...(options?.name ? { name: options.name } : {}),
      ...(options?.caption ? { caption: options.caption } : {}),
      ...routingParams(options),
    });
  }

  resolveAttachmentPath(idOrUri: string, options?: SessionRoutingOptions & { sha256?: string }) {
    return this.rpc<{ id: string; uri: string; mime: string; sha256?: string; bytes: number; filePath: string }>('attachment.resolvePath', {
      idOrUri,
      ...(options?.sha256 ? { sha256: options.sha256 } : {}),
      ...routingParams(options),
    });
  }

  async stageAttachmentBlob(blob: Blob, options?: SessionRoutingOptions & { name?: string; caption?: string }) {
    const media = await this.rpc<{ origin: string; token: string }>('attachment.openMedia', routingParams(options));
    const url = new URL('/image', media.origin);
    if (options?.name) url.searchParams.set('name', options.name);
    if (options?.caption) url.searchParams.set('caption', options.caption);
    const response = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${media.token}` }, body: blob });
    if (!response.ok) throw new Error(`Image upload failed (${response.status})`);
    return await response.json() as AttachmentRef;
  }

  async readAttachmentBlob(idOrUri: string, options?: SessionRoutingOptions & { sha256?: string }): Promise<Blob> {
    const media = await this.rpc<{ origin: string; token: string; uri: string }>('attachment.read', {
      idOrUri,
      ...(options?.sha256 ? { sha256: options.sha256 } : {}),
      ...routingParams(options),
    });
    const url = new URL('/image', media.origin);
    url.searchParams.set('uri', media.uri);
    if (options?.sha256) url.searchParams.set('sha256', options.sha256);
    const response = await fetch(url, { headers: { Authorization: `Bearer ${media.token}` } });
    if (!response.ok) throw new Error(`Attachment preview failed (${response.status})`);
    return response.blob();
  }

  stopRun(reason?: string, runId?: string, options?: SessionRoutingOptions) {
    return this.rpc<{ ok: boolean; runId?: string; sessionKey?: string }>('stop', {
      ...(reason ? { reason } : {}),
      ...(runId ? { runId } : {}),
      ...routingParams(options),
    });
  }

  stopMinion(targetId: string, reason?: string, runId?: string, options?: SessionRoutingOptions) {
    return this.rpc<{ ok: boolean; minionId: string; wasRunning: boolean }>('stopMinion', {
      targetId,
      ...(reason ? { reason } : {}),
      ...(runId ? { runId } : {}),
      ...routingParams(options),
    });
  }

  retryMinion(targetId: string, runId?: string, options?: SessionRoutingOptions) {
    return this.rpc<{ ok: boolean; minionId: string; runId?: string }>('retryMinion', {
      targetId,
      ...(runId ? { runId } : {}),
      ...routingParams(options),
    });
  }

  compactMinion(
    targetId?: string,
    options: { runId?: string; resumeAfter?: boolean; sessionKey?: string | null; workspaceKey?: string | null } = {},
  ) {
    return this.rpc<{ minionId: string; applied: boolean; queued?: boolean; before?: number; after?: number; reason?: string }>('compactMinion', {
      ...(targetId ? { targetId } : {}),
      ...(options.runId ? { runId: options.runId } : {}),
      ...(options.resumeAfter === true ? { resumeAfter: true } : {}),
      ...routingParams({ sessionKey: options.sessionKey, workspaceKey: options.workspaceKey }),
    });
  }

  exportRunArchive(params: {
    runId: string;
    directory?: string;
    outputPath?: string;
    workspace?: string;
    sessionKey?: string | null;
    workspaceKey?: string | null;
  }) {
    const { sessionKey, workspaceKey, ...rest } = params;
    return this.rpc<{ ok: boolean; path?: string; archive?: unknown; runId: string; suggestedName: string }>('exportRunArchive', {
      ...rest,
      ...routingParams({ sessionKey, workspaceKey }),
    });
  }

  importRunArchive(params: { filePath?: string; archive?: unknown; workspaceKey?: string | null }) {
    const { workspaceKey, ...rest } = params;
    return this.rpc<{ ok: boolean; run: RecentRunSummary }>('importRunArchive', {
      ...rest,
      ...routingParams({ workspaceKey }),
    });
  }

  listRecentRuns(options?: { workspaceKey?: string | null }) {
    return this.rpc<RecentRunSummary[]>('listRecentRuns', routingParams({ workspaceKey: options?.workspaceKey }));
  }

  listWorkspacesRuns(workspaces: string[], limits?: Record<string, number>) {
    return this.rpc<WorkspaceRunGroup[]>('listWorkspacesRuns', { workspaces, limits });
  }

  switchSessionToRun(runIdOrDir: string, options?: SessionRoutingOptions) {
    return this.rpc<{ ok: boolean; runDir: string }>('switchSessionToRun', {
      runIdOrDir,
      ...routingParams(options),
    });
  }

  deleteRun(workspace: string, runId: string, directory?: string, options?: SessionRoutingOptions) {
    return this.rpc<{ ok: boolean; wasActive: boolean }>('deleteRun', {
      workspace,
      runId,
      ...(directory ? { directory } : {}),
      ...routingParams(options),
    });
  }

  getModelSettings(workspaceKey: string) {
    return this.rpc<ModelSettings>('getModelSettings', routingParams({ workspaceKey }));
  }

  switchModelProfile(profileId: string, options?: SessionRoutingOptions & { syncAllModels?: boolean; scope?: SettingsScopeId | 'inherit' }) {
    return this.rpc<ModelProfileInfo>('switchModelProfile', {
      ...(options?.scope === 'inherit' ? {} : { profileId }),
      scope: options?.scope,
      ...routingParams(options),
      ...(typeof options?.syncAllModels === 'boolean' ? { syncAllModels: options.syncAllModels } : {}),
    });
  }

  getModelProfileRaw(id: string, scope: SettingsScopeId, workspaceKey: string) {
    return this.rpc<RawModelProfilePayload>('getModelProfileRaw', { id, scope, ...routingParams({ workspaceKey }) });
  }

  saveModelProfile(params: {
    workspaceKey?: string;
    id: string;
    scope: 'global' | 'project';
    profile: RawModelProfileDocument;
    activate?: boolean;
    overwrite?: boolean;
    previousId?: string;
    previousScope?: 'global' | 'project';
  }) {
    return this.rpc<{ id: string; filePath: string; profiles: ModelProfileInfo[] }>('saveModelProfile', params);
  }

  deleteModelProfile(id: string, scope: SettingsScopeId, workspaceKey: string) {
    return this.rpc<{ ok: boolean; profiles: ModelProfileInfo[] }>('deleteModelProfile', { id, scope, ...routingParams({ workspaceKey }) });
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

  getCompactConfig(workspaceKey: string) {
    return this.rpc<CompactSettings>('getCompactConfig', routingParams({ workspaceKey }));
  }

  updateCompactConfig(scope: SettingsScopeId, value: Partial<CompactConfig>, workspaceKey: string) {
    return this.rpc<CompactConfig>('updateCompactConfig', { scope, value, ...routingParams({ workspaceKey }) });
  }

  getLimitsSettings(workspaceKey: string) {
    return this.rpc<LimitsSettings>('getLimitsSettings', routingParams({ workspaceKey }));
  }

  updateLimitsConfig(patch: LimitsConfig, persist = false, options?: SessionRoutingOptions & { scope?: SettingsScopeId; reset?: boolean; unset?: string[] }) {
    return this.rpc<LimitsConfig>('updateLimitsConfig', { patch, persist, scope: options?.scope, reset: options?.reset, unset: options?.unset, ...routingParams(options) });
  }

  getResourceStatus() {
    return this.rpc<ResourceStatusSummary | null>('getResourceStatus');
  }

  getResourceSettings(workspaceKey: string) {
    return this.rpc<ResourceSettings>('getResourceSettings', routingParams({ workspaceKey }));
  }

  toggleResource(kind: 'plugin' | 'mcp' | 'skill', id: string, enabled?: boolean, options?: SessionRoutingOptions & { scope?: SettingsScopeId | 'inherit' }) {
    return this.rpc<{ enabled: boolean; resources: ResourceStatusSummary | null }>('toggleResource', {
      ...routingParams(options),
      scope: options?.scope,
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

  getPluginConfig(pluginId: string, workspaceKey: string) {
    return this.rpc<PluginConfigPayload>('getPluginConfig', { pluginId, ...routingParams({ workspaceKey }) });
  }

  updatePluginConfig(
    pluginId: string,
    scope: 'global' | 'project',
    values: Record<string, unknown>,
    options?: SessionRoutingOptions & { reset?: boolean },
  ) {
    return this.rpc<{ config: PluginConfigPayload; resources: ResourceStatusSummary | null }>('updatePluginConfig', {
      ...routingParams(options),
      pluginId,
      scope,
      values,
      ...(options?.reset ? { reset: true } : {}),
    });
  }

  createPluginScaffold(options: CreatePluginScaffoldOptions, workspaceKey: string) {
    return this.rpc<{ created: CreatePluginScaffoldResult; resources: ResourceStatusSummary | null }>(
      'createPluginScaffold',
      { ...options, ...routingParams({ workspaceKey }) },
    );
  }
  exportTraceReport(outputPath?: string, runId?: string, options?: SessionRoutingOptions) {
    return this.rpc<{ path: string }>('exportTraceReport', {
      ...(outputPath ? { outputPath } : {}),
      ...(runId ? { runId } : {}),
      ...routingParams(options),
    });
  }

  getFileDiff(path: string, options?: SessionRoutingOptions & { offset?: number; limit?: number }) {
    return this.rpc<FileDiffPayload>('getFileDiff', {
      path,
      offset: options?.offset,
      limit: options?.limit,
      ...routingParams(options),
    });
  }

  readWorkspaceFile(path: string, options?: SessionRoutingOptions) {
    return this.rpc<WorkspaceFilePayload>('readWorkspaceFile', {
      path,
      ...routingParams(options),
    });
  }

  listGitChangedFiles(options?: SessionRoutingOptions) {
    return this.rpc<GitChangedFile[]>('listGitChangedFiles', routingParams(options));
  }

  checkForUpdates(currentVersion?: string) {
    return this.rpc<UpdateCheckResult>('checkForUpdates', currentVersion ? { currentVersion } : {});
  }
}

export const transport = new DesktopTransport();
