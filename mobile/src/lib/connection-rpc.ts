import type {
  ArtifactDiffPayload,
  ArtifactPreview,
  AttachmentRef,
  CompactConfig,
  CompactSettings,
  FetchRemoteModelsResult,
  LanMethod,
  LimitsConfig,
  ModelProfileInfo,
  RawModelProfileDocument,
  RawModelProfilePayload,
  ResourceStatusSummary,
  UpdateCheckResult,
} from '../types/lan';
import type { ConnectionState } from './stream-consumer';

export type RpcInvoker = <T>(
  method: LanMethod,
  params?: Record<string, unknown>,
  mutation?: boolean,
  suppressGlobalError?: boolean,
) => Promise<T>;

export type StatePublisher = (patch?: Partial<ConnectionState>) => void;

export interface SaveModelProfileInput {
  id: string;
  scope: 'global' | 'project';
  profile: RawModelProfileDocument;
  activate?: boolean;
  previousId?: string;
  previousScope?: 'global' | 'project';
  keepExistingApiKey?: boolean;
}

export interface FetchRemoteModelsInput {
  protocol: string;
  baseUrl: string;
  apiKey?: string;
  apiKeyEnv?: string;
  profileId?: string;
  headers?: Record<string, string>;
}

export interface ActiveSessionRef {
  runId: string;
  sessionKey?: string;
  question?: { text: string; at: number };
}

export function createRunRpcActions(
  rpc: RpcInvoker,
  getActiveTarget: () => string | ActiveSessionRef,
) {
  const sessionParams = (): { sessionKey?: string; runId?: string } => {
    const raw = getActiveTarget();
    const runId = typeof raw === 'string' ? raw.trim() : raw.runId.trim();
    const sessionKey = typeof raw === 'string' ? '' : (raw.sessionKey?.trim() || '');
    return {
      ...(sessionKey ? { sessionKey } : {}),
      ...(runId ? { runId } : {}),
    };
  };

  const reply = (answer: string, attachments?: AttachmentRef[]) => {
    const target = getActiveTarget();
    return rpc('replyQuestion', {
      ...sessionParams(),
      answer,
      ...(typeof target !== 'string' && target.question ? { expectedQuestion: { text: target.question.text, at: target.question.at } } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    }, true);
  };

  const stop = () =>
    rpc('stop', sessionParams(), true);

  const stopMinion = (targetId: string, reason?: string) =>
    rpc<{ ok: boolean; minionId: string; wasRunning: boolean }>('stopMinion', {
      targetId,
      ...(reason ? { reason } : {}),
      ...sessionParams(),
    }, true);

  const retryMinion = (targetId: string) =>
    rpc<{ ok: boolean; minionId: string; runId?: string }>('retryMinion', {
      targetId,
      ...sessionParams(),
    }, true);

  const compactMinion = (targetId?: string, options?: { resumeAfter?: boolean }) =>
    rpc<{ minionId: string; applied: boolean; queued?: boolean; before?: number; after?: number; reason?: string }>('compactMinion', {
      ...(targetId ? { targetId } : {}),
      ...sessionParams(),
      ...(options?.resumeAfter === true ? { resumeAfter: true } : {}),
    }, true);

  const readArtifact = (path: string) =>
    rpc<ArtifactPreview>('readWorkspaceFile', { path, ...sessionParams() }, false, true);

  const readDiff = (path: string) =>
    rpc<ArtifactDiffPayload>('getFileDiff', { path, ...sessionParams() }, false, true);

  const listFiles = () =>
    rpc<Array<{ path: string; op?: 'A' | 'M' | 'D'; status?: string; additions?: number; deletions?: number }>>(
      'listGitChangedFiles',
      sessionParams(),
      false,
      true,
    );

  return {
    reply,
    stop,
    stopMinion,
    retryMinion,
    compactMinion,
    readArtifact,
    readDiff,
    listFiles,
  };
}

export function createConfigRpcActions(rpc: RpcInvoker, publish: StatePublisher) {
  const listModelProfiles = async () => {
    const profiles = await rpc<ModelProfileInfo[]>('listModelProfiles', {}, false, true);
    if (Array.isArray(profiles)) publish({ profiles });
    return Array.isArray(profiles) ? profiles : [];
  };

  const getModelProfileRaw = (id: string) =>
    rpc<RawModelProfilePayload>('getModelProfileRaw', { id }, false, true);

  const switchModelProfile = async (profileId: string) => {
    const res = await rpc<ModelProfileInfo>('switchModelProfile', { profileId }, false, true);
    void listModelProfiles().catch(() => {});
    return res;
  };

  const saveModelProfile = async (input: SaveModelProfileInput) => {
    const res = await rpc<{ id: string; profiles?: ModelProfileInfo[] }>(
      'saveModelProfile',
      input as unknown as Record<string, unknown>,
      false,
      true,
    );
    if (Array.isArray(res?.profiles)) {
      publish({ profiles: res.profiles });
    } else {
      void listModelProfiles().catch(() => {});
    }
    return res;
  };

  const deleteModelProfile = async (id: string) => {
    const res = await rpc<{ ok: boolean; profiles?: ModelProfileInfo[] }>(
      'deleteModelProfile',
      { id },
      false,
      true,
    );
    if (Array.isArray(res?.profiles)) {
      publish({ profiles: res.profiles });
    } else {
      void listModelProfiles().catch(() => {});
    }
    return res;
  };

  const fetchRemoteModels = (params: FetchRemoteModelsInput) =>
    rpc<FetchRemoteModelsResult>('fetchRemoteModels', params as unknown as Record<string, unknown>, false, true);

  const getLimitsConfig = async () => {
    const limits = await rpc<LimitsConfig>('getLimitsConfig', {}, false, true);
    if (limits && typeof limits === 'object') publish({ limits });
    return limits ?? {};
  };

  const updateLimitsConfig = async (patch: LimitsConfig, persist: boolean) => {
    const limits = await rpc<LimitsConfig>('updateLimitsConfig', { patch, persist }, false, true);
    if (limits && typeof limits === 'object') publish({ limits });
    return limits ?? patch;
  };

  const getCompactConfig = () =>
    rpc<CompactSettings>('getCompactConfig', {}, false, true);

  // The bridge mutation returns the effective CompactConfig, not the layered
  // document. Re-read the document so callers can keep the global/project
  // precedence model (and avoid treating a config object as CompactSettings).
  const updateCompactConfig = async (scope: 'global' | 'project', value: Partial<CompactConfig>) => {
    await rpc<CompactConfig>('updateCompactConfig', { scope, value }, false, true);
    return rpc<CompactSettings>('getCompactConfig', {}, false, true);
  };

  const getResourceStatus = async () => {
    const resources = await rpc<ResourceStatusSummary | null>('getResourceStatus', {}, false, true);
    publish({ resources: resources ?? null });
    return resources ?? null;
  };

  const toggleResource = async (kind: 'plugin' | 'mcp' | 'skill', id: string, enabled?: boolean) => {
    const res = await rpc<{ enabled: boolean; resources: ResourceStatusSummary | null }>(
      'toggleResource',
      { kind, id, ...(typeof enabled === 'boolean' ? { enabled } : {}) },
      false,
      true,
    );
    if (res && 'resources' in res) {
      publish({ resources: res.resources ?? null });
    }
    return res;
  };

  const reloadResources = async () => {
    const resources = await rpc<ResourceStatusSummary | null>('reloadResources', {}, false, true);
    publish({ resources: resources ?? null });
    void listModelProfiles().catch(() => {});
    return resources ?? null;
  };

  const checkForUpdates = (currentVersion?: string) =>
    rpc<UpdateCheckResult>(
      'checkForUpdates',
      currentVersion ? { currentVersion } : {},
      false,
      true,
    );

  return {
    listModelProfiles,
    getModelProfileRaw,
    switchModelProfile,
    saveModelProfile,
    deleteModelProfile,
    fetchRemoteModels,
    getLimitsConfig,
    updateLimitsConfig,
    getCompactConfig,
    updateCompactConfig,
    getResourceStatus,
    toggleResource,
    reloadResources,
    checkForUpdates,
  };
}
