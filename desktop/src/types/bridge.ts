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
  contextWindowTokens?: number;
  maxTokens?: number;
}

export interface FetchRemoteModelsResult {
  models: FetchedRemoteModel[];
  endpointUsed: string;
}

export interface LanInterfaceInfo {
  name: string;
  address: string;
}

export interface LanEndpointInput {
  host: string;
  port?: number;
  pairingCode?: string;
}

export interface LanEndpointStatus {
  id: string;
  host: string;
  port: number;
  addresses: string[];
  pairing?: { code: string; expiresAt: number };
  preferredPort?: number;
}

export interface LanStatus {
  enabled: boolean;
  autoStart?: boolean;
  restoreError?: string;
  host?: string;
  port?: number;
  addresses: string[];
  interfaces?: LanInterfaceInfo[];
  endpoints?: LanEndpointStatus[];
  pairing?: { code: string; expiresAt: number };
  clients: Array<{ id: string; name: string; pairedAt?: number; expiresAt: number | null }>;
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

export type PluginConfigFieldType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'select'
  | 'multiselect'
  | 'string[]'
  | 'json';

export interface PluginConfigOption {
  label: string;
  value: string;
  description?: string;
}

export interface PluginConfigField {
  key: string;
  type: PluginConfigFieldType;
  label: string;
  description?: string;
  group?: string;
  placeholder?: string;
  default?: unknown;
  required?: boolean;
  secret?: boolean;
  min?: number;
  max?: number;
  step?: number;
  options?: PluginConfigOption[];
}

export interface PluginConfigSchema {
  title?: string;
  description?: string;
  fields: PluginConfigField[];
}

export type PluginUiSlot = 'plugin-detail' | 'extensions-header' | 'workbench-badge';

export type PluginUiContribution =
  | {
      id: string;
      pluginId: string;
      kind: 'card';
      slot: PluginUiSlot;
      title: string;
      description?: string;
      badge?: string;
      tone?: 'default' | 'success' | 'warning' | 'error';
      items?: Array<{ label: string; value: string }>;
    }
  | {
      id: string;
      pluginId: string;
      kind: 'action';
      slot: PluginUiSlot;
      label: string;
      description?: string;
      command: string;
      defaultArgs?: string;
      confirm?: boolean;
    }
  | {
      id: string;
      pluginId: string;
      kind: 'theme';
      label: string;
      accent: string;
      description?: string;
    };

export interface PluginDiagnostic {
  level: 'info' | 'warn' | 'error';
  stage: 'discover' | 'load' | 'config' | 'setup' | 'runtime' | 'dispose';
  message: string;
  timestamp?: string;
}

export interface PluginCapabilityInfo {
  name: string;
  description: string;
  bundle?: string;
  readOnly?: boolean;
  immediate?: boolean;
}

export interface PluginCommandInfo {
  name: string;
  aliases?: string[];
  description: string;
  argHint?: string;
  group?: string;
  pluginId?: string;
}

export type PluginHookKind =
  | 'modelSwitch'
  | 'event'
  | 'state'
  | 'runner'
  | 'modelAdapter'
  | 'modelFetch'
  | 'tuiHost'
  | 'configChange';

export interface PluginDescriptor {
  id: string;
  name: string;
  source: 'global' | 'project' | 'cli' | 'config' | 'inline';
  enabled: boolean;
  entryPath: string;
  error?: string;
  version?: string;
  description?: string;
  author?: string;
  homepage?: string;
  tags?: string[];
  loaded?: boolean;
  status?: 'active' | 'disabled' | 'error';
  loadTimeMs?: number;
  hasConfigSchema?: boolean;
  configSchema?: PluginConfigSchema;
  hasGlobalConfig?: boolean;
  hasProjectConfig?: boolean;
  tools?: string[];
  capabilities?: PluginCapabilityInfo[];
  commands?: Array<{ name: string; aliases?: string[]; description: string; argHint?: string; group?: string }>;
  snapshotModes?: string[];
  hooks?: PluginHookKind[];
  uiContributions?: PluginUiContribution[];
  diagnostics?: PluginDiagnostic[];
}

export interface PluginConfigPayload {
  pluginId: string;
  schema?: PluginConfigSchema;
  defaults: Record<string, unknown>;
  global: Record<string, unknown>;
  project: Record<string, unknown>;
  effective: Record<string, unknown>;
  globalFile?: string;
  projectFile?: string;
}

export type PluginScaffoldTemplate = 'minimal' | 'tool-command' | 'personalize' | 'model-hook';

export interface CreatePluginScaffoldOptions {
  id: string;
  name?: string;
  description?: string;
  scope: 'global' | 'project';
  template?: PluginScaffoldTemplate;
}

export interface CreatePluginScaffoldResult {
  id: string;
  name: string;
  scope: 'global' | 'project';
  directory: string;
  entryPath: string;
}

export interface ResourceStatusSummary {
  globalDir?: string;
  projectDir?: string;
  activeProfileId?: string;
  activeProfileName?: string;
  plugins: PluginDescriptor[];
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

export type SettingsScopeId = 'project' | 'global';
export interface LimitsSettings {
  globalFile: string;
  projectFile: string;
  global: LimitsConfig;
  project: LimitsConfig;
}
export interface ResourceSettings {
  globalFile: string;
  projectFile: string;
  global: Record<string, boolean>;
  project: Record<string, boolean>;
}
export interface ModelSettings {
  globalIds: string[];
  globalFile: string;
  projectFile: string;
  global?: string;
  project?: string;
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
  totalLines?: number;
  nextOffset?: number;
  additions?: number;
  deletions?: number;
}

export interface WorkspaceFilePayload {
  path: string;
  mime: string;
  size: number;
  content: string;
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

export interface MemberProfilePayload {
  minionId: string;
  /** When source is 'current', only the last recorded instructions could be recovered. */
  initialInstructions?: string;
  source: 'original' | 'preview' | 'current' | 'unavailable';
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

export interface AttachmentRef {
  id: string;
  kind: 'workspace' | 'staged';
  uri: string;
  mime: string;
  bytes: number;
  sha256?: string;
  width?: number;
  height?: number;
  name?: string;
  caption?: string;
}

export interface StagedDraftAttachment extends AttachmentRef {
  previewUrl?: string;
}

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
