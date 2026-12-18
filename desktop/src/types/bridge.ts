import type { Prices, RawEvent } from '@claw-view';

export type ModelProtocol =
  | 'openai-chat'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-gemini';

export interface ModelAliasEntry {
  model?: string;
  protocol?: string;
  description?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  contextWindowTokens?: number;
  maxTokens?: number;
  thinkingLevel?: string;
  thinkingField?: string;
  stream?: boolean;
  headers?: Record<string, string>;
  requestOptions?: Record<string, unknown>;
  inputCostPerMillion?: number;
  cachedInputCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  outputCostPerMillion?: number;
}

export interface ModelProfileInfo {
  id: string;
  name: string;
  description?: string;
  source: 'global' | 'project' | 'config';
  filePath: string;
  defaultModel: string;
  aliases: string[];
  models?: Record<string, ModelAliasEntry>;
  ready: boolean;
  missingEnv: string[];
  active: boolean;
}

export interface RawModelProfileDocument extends ModelAliasEntry {
  name?: string;
  description?: string;
  defaultModel: string;
  models: Record<string, ModelAliasEntry>;
}

export interface RawModelProfilePayload {
  id: string;
  source: 'global' | 'project' | 'config';
  filePath: string;
  active: boolean;
  raw: RawModelProfileDocument;
}

export interface FetchedRemoteModel {
  id: string;
  ownedBy: string | null;
  isChat: boolean;
  contextWindowTokens?: number;
  maxTokens?: number;
}

export interface FetchRemoteModelsResult {
  models: FetchedRemoteModel[];
  endpointUsed: string;
}

export interface LanStatus {
  enabled: boolean;
  host?: string;
  port?: number;
  addresses: string[];
  pairing?: { code: string; expiresAt: number };
  clients: Array<{ id: string; name: string; expiresAt: number }>;
}

export interface RecentRunSummary {
  runId: string;
  workspaceKey?: string;
  workspaceName?: string;
  sessionKey?: string;
  directory: string;
  status: string;
  goal: string;
  updatedAt: string;
  minions?: number;
  totalTokens?: number;
}

export interface WorkspaceRunGroup {
  workspace: string;
  workspaceKey?: string;
  name: string;
  runs: RecentRunSummary[];
}

export interface ResourceStatusSummary {
  globalDir?: string;
  projectDir?: string;
  activeProfileId?: string;
  activeProfileName?: string;
  plugins: Array<{
    id: string;
    name: string;
    source: 'global' | 'project' | 'cli';
    enabled: boolean;
    entryPath: string;
    error?: string;
  }>;
  mcp: Array<{
    name: string;
    connected: boolean;
    toolCount: number;
    error?: string;
    source: 'global' | 'project' | 'config';
    enabled: boolean;
  }>;
  skills: Array<{
    name: string;
    description: string;
    source: 'global' | 'project';
    enabled: boolean;
    disableModelInvocation?: boolean;
  }>;
  warnings: string[];
}

export interface LimitsConfig {
  limits?: {
    maxMinions?: number;
    maxConcurrent?: number;
    maxTurns?: number;
    maxTokens?: number;
    warnTokens?: number;
    maxDeadlockWakeups?: number;
  };
  snapshot?: string;
  maxSteps?: number;
  maxStalledSteps?: number;
  commandTimeoutMs?: number;
  requestTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
}

export interface GitChangedFile {
  path: string;
  op: 'A' | 'M' | 'D';
}

export interface FileDiffPayload {
  path: string;
  op: 'A' | 'M' | 'D';
  isDiff: boolean;
  lines: string[];
  truncated?: boolean;
  additions?: number;
  deletions?: number;
}

export interface WorkspaceFilePayload {
  path: string;
  mime: string;
  size: number;
  content: string;
}

export interface PluginCommandInfo {
  name: string;
  aliases?: string[];
  description: string;
  argHint?: string;
}

export type UpdateCheckStatus =
  | 'update-available'
  | 'up-to-date'
  | 'not-published'
  | 'error';

export interface ReleaseAssetInfo {
  name: string;
  downloadUrl: string;
  size: number;
}

export interface UpdateCheckResult {
  status: UpdateCheckStatus;
  currentVersion: string;
  latestVersion?: string;
  updateAvailable: boolean;
  releaseName?: string;
  releaseNotes?: string;
  releaseUrl: string;
  publishedAt?: string;
  assets: ReleaseAssetInfo[];
  checkedAt: string;
  error?: string;
}

export interface BridgeReadyPayload {
  appVersion?: string;
  repoUrl?: string;
  workspace: string;
  workspaceKey?: string;
  projectName: string;
  runDir: string;
  globalModelsDir?: string;
  projectModelsDir?: string;
  models: Prices;
  profiles: ModelProfileInfo[];
  limits: LimitsConfig;
  resources: ResourceStatusSummary | null;
  pluginCommands?: PluginCommandInfo[];
  recentRuns: RecentRunSummary[];
  runningRunIds?: string[];
  runningSessionKeys?: string[];
  gitFiles: GitChangedFile[];
}

export interface RunSnapshotPayload {
  runId: string;
  workspaceKey?: string;
  workspaceName?: string;
  sessionKey?: string;
  runDir?: string;
  state?: Record<string, unknown>;
  events: RawEvent[];
  lastSeq?: number;
  running: boolean;
}

export type BridgeFrame =
  | { type: 'ready'; payload: BridgeReadyPayload }
  | { type: 'event'; runId?: string; workspaceKey?: string; sessionKey?: string; event: RawEvent; replay?: boolean }
  | { type: 'events_batch'; runId?: string; workspaceKey?: string; sessionKey?: string; events: RawEvent[]; replay?: boolean }
  | { type: 'background_runs'; runningRunIds: string[]; runningSessionKeys?: string[]; workspaceKey?: string }
  | {
      type: 'runs_updated';
      recentRuns?: RecentRunSummary[];
      runningRunIds?: string[];
      runningSessionKeys?: string[];
      workspaceKey?: string;
    }
  | { type: 'git_updated'; workspaceKey?: string; workspace?: string; gitFiles: GitChangedFile[] }
  | { type: 'run_deleted'; runId: string; workspaceKey?: string; sessionKey?: string }
  | { type: 'state'; runId?: string; workspaceKey?: string; sessionKey?: string; state: Record<string, unknown> }
  | { type: 'session_snapshot'; runId?: string; workspaceKey?: string; sessionKey?: string; state?: Record<string, unknown> }
  | { type: 'session_reset'; runDir: string; workspaceKey?: string }
  | {
      type: 'models_updated';
      workspaceKey?: string;
      models: Prices;
      profiles: ModelProfileInfo[];
      limits?: LimitsConfig;
      resources?: ResourceStatusSummary | null;
      pluginCommands?: PluginCommandInfo[];
    }
  | { type: 'response'; id: string; ok: boolean; result?: unknown; error?: string }
  | { type: 'bridge_error'; runId?: string; workspaceKey?: string; sessionKey?: string; error: string; fatal?: boolean };

export type AppMode = 'live' | 'demo';
export type DrawerTab = 'preview' | 'diff' | 'trace';
export interface CompactConfig {
  enabled: boolean;
  thresholdPercent: number;
  maxRequests: number;
}
export interface CompactSettings {
  global: CompactConfig;
  project: Partial<CompactConfig>;
  globalFile: string;
  projectFile: string;
}
export type ModalKind = null | 'models' | 'runs' | 'resources' | 'budget' | 'compact' | 'preferences' | 'help' | 'about';
