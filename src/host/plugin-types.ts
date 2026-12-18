import type { ClawConfig, ClawLimitsConfig } from '../config/index.js';
import type {
  Capability,
  JsonObject,
  ModelAdapter,
  ModelConfig,
  Runner,
  RuntimeEvent,
  SnapshotAdapter,
} from '../core/types/index.js';

import type {
  PluginConfigField,
  PluginConfigFieldType,
  PluginConfigOption,
  PluginConfigSchema,
} from '../shared/plugin-entry.js';

export type {
  PluginConfigField,
  PluginConfigFieldType,
  PluginConfigOption,
  PluginConfigSchema,
};

export type PluginSourceKind = 'global' | 'project' | 'cli' | 'config' | 'inline';
export type PluginScope = 'global' | 'project';
export type PluginTemplateKind = 'minimal' | 'tool-command' | 'personalize' | 'model-hook';
export type PluginUiSlot = 'plugin-detail' | 'extensions-header' | 'workbench-badge';

export interface PluginUiCardContribution {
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

export interface PluginUiActionContribution {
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

export interface PluginUiThemeContribution {
  id: string;
  pluginId: string;
  kind: 'theme';
  label: string;
  accent: string;
  description?: string;
}

export type PluginUiContribution =
  | PluginUiCardContribution
  | PluginUiActionContribution
  | PluginUiThemeContribution;

export type PluginUiContributionInput =
  | Omit<PluginUiCardContribution, 'pluginId'>
  | Omit<PluginUiActionContribution, 'pluginId'>
  | Omit<PluginUiThemeContribution, 'pluginId'>;

export interface PluginManifest {
  id?: string;
  name: string;
  version?: string;
  description?: string;
  author?: string;
  homepage?: string;
  tags?: string[];
  configSchema?: PluginConfigSchema;
}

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

export interface PluginCommandSummary {
  name: string;
  aliases?: string[];
  description: string;
  argHint?: string;
  group?: string;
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
  source: PluginSourceKind;
  enabled: boolean;
  entryPath: string;
  error?: string;
  version?: string;
  description?: string;
  author?: string;
  homepage?: string;
  tags?: string[];
  loaded: boolean;
  status: 'active' | 'disabled' | 'error';
  loadTimeMs?: number;
  hasConfigSchema: boolean;
  configSchema?: PluginConfigSchema;
  hasGlobalConfig?: boolean;
  hasProjectConfig?: boolean;
  tools: string[];
  capabilities: PluginCapabilityInfo[];
  commands: PluginCommandSummary[];
  snapshotModes: string[];
  hooks: PluginHookKind[];
  uiContributions: PluginUiContribution[];
  diagnostics: PluginDiagnostic[];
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

export interface CreatePluginScaffoldOptions {
  id: string;
  name?: string;
  description?: string;
  scope: PluginScope;
  template?: PluginTemplateKind;
}

export interface CreatePluginScaffoldResult {
  id: string;
  name: string;
  scope: PluginScope;
  directory: string;
  entryPath: string;
}

export interface PluginCommandContext {
  readonly workspace: string;
  readonly activeProfileId?: string;
  getLimits(): ClawLimitsConfig;
  setLimits(patch: ClawLimitsConfig): void;
  loadLimitsFile(path: string): Promise<ClawLimitsConfig>;
  notify(message: string): void;
  getPluginConfig?(): Readonly<Record<string, unknown>>;
}

export interface PluginSlashCommand {
  name: string;
  aliases?: string[];
  description: string;
  argHint?: string;
  group?: string;
  pluginId?: string;
  execute(args: string, ctx: PluginCommandContext): void | string | Promise<void | string>;
}

export interface ModelSwitchContext {
  readonly profile: Readonly<{
    id: string;
    name: string;
    description?: string;
    source: 'global' | 'project' | 'config';
    filePath: string;
    defaultModel: string;
    models: Record<string, ModelConfig>;
    meta?: JsonObject;
  }>;
  readonly previousProfileId?: string;
  readonly workspace: string;
  getLimits(): ClawLimitsConfig;
  setLimits(patch: ClawLimitsConfig): void;
  loadLimitsFile(path: string): Promise<ClawLimitsConfig>;
}

export interface PluginApplyMetadata {
  id?: string;
  name?: string;
  source?: PluginSourceKind;
  entryPath?: string;
  enabled?: boolean;
  version?: string;
  description?: string;
  author?: string;
  homepage?: string;
  tags?: string[];
  configSchema?: PluginConfigSchema;
  pluginConfig?: Record<string, unknown>;
  hasGlobalConfig?: boolean;
  hasProjectConfig?: boolean;
}

export type ClawPluginCleanup = () => void | Promise<void>;

export type PluginConfigChangeListener = (
  nextConfig: Readonly<Record<string, unknown>>,
  prevConfig: Readonly<Record<string, unknown>>,
) => void | Promise<void>;

/**
 * Unified, dependency-free extension API (inspired by Pi & DSH):
 * built-in features and user extensions compose through the exact same slots without core privileges.
 */
export interface ClawPluginAPI<TUiHost = unknown> {
  readonly pluginId: string;
  readonly config: Readonly<ClawConfig>;
  readonly workspace: string;
  /** Read validated & merged plugin-scoped configuration (defaults + global + project). */
  getConfig<T extends Record<string, unknown> = Record<string, unknown>>(): Readonly<T>;
  /** Subscribe to live plugin configuration changes from desktop/CLI/TUI. */
  onConfigChange(listener: PluginConfigChangeListener): void;
  /** Register an agent capability. Capabilities with `bundle` start deferred unless `immediate: true`. */
  addCapability(capability: Capability, options?: { immediate?: boolean }): void;
  /** Register a custom interactive `/command` exposed in the CLI TUI & Desktop. */
  addCommand(command: PluginSlashCommand): void;
  /** Override the ModelAdapter factory used by LlmRunner. */
  setModelAdapter(factory: (models: Record<string, ModelConfig>, config: ClawConfig) => ModelAdapter): void;
  /** Wrap the HTTP `fetch` transport used by the built-in LLM adapter (e.g. forward proxy pooling or per-URL routing). */
  setModelFetch(wrapper: (defaultFetch: typeof globalThis.fetch, config: ClawConfig) => typeof globalThis.fetch): void;
  /** Wrap or replace the Runner (e.g. route specific aliases/minions to external CLI harnesses). */
  setRunner(factory: (defaultRunner: Runner, adapter: ModelAdapter, config: ClawConfig) => Runner): void;
  /** Register a named workspace snapshot mode (selectable via config.snapshot or --snapshot). */
  addSnapshotMode(mode: string, factory: (workspace: string, config: ClawConfig) => SnapshotAdapter): void;
  /** Subscribe to model profile activation & `/model` switches (e.g. to swap a companion limits JSON). */
  onModelSwitch(listener: (ctx: ModelSwitchContext) => void | Promise<void>): void;
  /** Subscribe to every RuntimeEvent emitted during the session. */
  onEvent(listener: (event: RuntimeEvent & { runId?: string }) => void): void;
  /** Subscribe to in-memory state snapshots flushed on state changes. */
  onState(listener: (state: JsonObject) => void): void;
  /** Register an interactive TUI host activated when stdin/stdout are TTY and neither --plain nor --verbose is set. */
  setTuiHost(host: TUiHost): void;
  /** Contribute a declarative UI info card (strictly presentation-only; never injected into LLM prompts). */
  addUiCard(card: Omit<PluginUiCardContribution, 'pluginId' | 'kind'>): void;
  /** Contribute a declarative UI action button wired to a plugin command. */
  addUiAction(action: Omit<PluginUiActionContribution, 'pluginId' | 'kind'>): void;
  /** Contribute a declarative UI accent theme preset. */
  addUiTheme(theme: Omit<PluginUiThemeContribution, 'pluginId' | 'kind'>): void;
  /** Unified declarative UI contribution helper. */
  contributeUi(contribution: PluginUiContributionInput): void;
  /** Record a structured diagnostic log entry owned by this plugin without polluting stdout. */
  log(level: 'info' | 'warn' | 'error', message: string): void;
}
