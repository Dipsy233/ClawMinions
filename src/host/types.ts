import type { McpServerStatus } from '../capabilities/mcp/index.js';
import type { ClawLimitsConfig, ClawRunArchiveV1, RecentRunSummary } from '../config/index.js';
import type { AttachmentRef, CompactConfig, JsonObject, ModelConfig, RuntimeEvent } from '../core/types/index.js';
import type { UpdateCheckResult } from '../shared/update.js';
import type {
  ClawPluginAPI as GenericClawPluginAPI,
  ClawPluginCleanup,
  CreatePluginScaffoldOptions,
  CreatePluginScaffoldResult,
  ModelSwitchContext,
  PluginCommandContext,
  PluginConfigPayload,
  PluginDescriptor,
  PluginManifest,
  PluginScope,
  PluginSlashCommand,
} from './plugin-types.js';

export type {
  ClawPluginCleanup,
  CreatePluginScaffoldOptions,
  CreatePluginScaffoldResult,
  ModelSwitchContext,
  PluginApplyMetadata,
  PluginCapabilityInfo,
  PluginCommandContext,
  PluginCommandSummary,
  PluginConfigChangeListener,
  PluginConfigField,
  PluginConfigFieldType,
  PluginConfigOption,
  PluginConfigPayload,
  PluginConfigSchema,
  PluginDescriptor,
  PluginDiagnostic,
  PluginHookKind,
  PluginManifest,
  PluginScope,
  PluginSlashCommand,
  PluginSourceKind,
  PluginTemplateKind,
  PluginUiActionContribution,
  PluginUiCardContribution,
  PluginUiContribution,
  PluginUiContributionInput,
  PluginUiSlot,
  PluginUiThemeContribution,
} from './plugin-types.js';

export interface ModelProfileInfo {
  id: string;
  name: string;
  description?: string;
  source: 'global' | 'project' | 'config';
  filePath: string;
  defaultModel: string;
  aliases: string[];
  models: Record<string, ModelConfig>;
  meta?: JsonObject;
  ready: boolean;
  missingEnv: string[];
  active: boolean;
}

export interface ResourceStatusSummary {
  globalDir?: string;
  projectDir?: string;
  activeProfileId?: string;
  activeProfileName?: string;
  plugins: PluginDescriptor[];
  mcp: Array<McpServerStatus & { source: 'global' | 'project' | 'config'; enabled: boolean }>;
  skills: Array<{ name: string; description: string; source: 'global' | 'project'; enabled: boolean; disableModelInvocation?: boolean }>;
  warnings: string[];
}

export interface ShellCommandResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

interface FollowUpOptions {
  maxTokens?: number;
  maxTurns?: number;
  targetId?: string;
  targetIds?: string[];
  onlyTarget?: boolean;
  runId?: string;
  detached?: boolean;
  attachments?: AttachmentRef[];
}

/** Interactive handle exposed by the CLI/Host to in-process TUI or Web/IPC presentation plugins. */
export interface CliRuntimeBridge {
  /** Model alias metadata for per-tier descriptions and cost estimation. */
  readonly models: Record<string, {
    description?: string;
    inputCostPerMillion?: number;
    cachedInputCostPerMillion?: number;
    cacheWriteCostPerMillion?: number;
    outputCostPerMillion?: number;
  }>;
  /** Resolved shared workspace root path. */
  readonly workspace: string;
  /** Execute a user-requested shell command from the interactive UI. */
  runCommand?(command: string, options: { signal: AbortSignal; timeoutMs?: number; outputLimit?: number }): Promise<ShellCommandResult>;
  /** Current run ledger directory (.clawminions/runs/<runId>). */
  readonly runDir: string;
  /** Optional free-form UI personalization block from claw.config.json ("ui"). */
  readonly uiConfig?: Record<string, unknown>;
  /** Subscribe to live RuntimeEvents (returns an unsubscribe function). */
  onEvent(listener: (event: RuntimeEvent & { runId?: string; seq?: number }) => void): () => void;
  /** Subscribe to live RuntimeEvents across ALL live sessions regardless of active UI focus. */
  onRunEvent?(listener: (event: RuntimeEvent & { runId?: string; seq?: number }) => void): () => void;
  /** Subscribe to in-memory persisted state snapshots (returns an unsubscribe function). */
  onState(listener: (state: Record<string, unknown>) => void): () => void;
  /** Subscribe to persisted state snapshots across ALL live sessions, tagged with runId. */
  onRunState?(listener: (runId: string, state: Record<string, unknown>) => void): () => void;
  /** Read a run's state and events purely read-only without changing active focus or emitting resets. */
  getRunSnapshot?(runIdOrDir: string): Promise<{
    runId: string;
    runDir: string;
    state?: Record<string, unknown>;
    events: Array<RuntimeEvent & { runId?: string; seq?: number }>;
    lastSeq: number;
    running: boolean;
  }>;
  /** Return buffered live events with `seq > sinceSeq` without disk I/O, or `undefined` when unavailable / truncated. */
  getRunEventsSince?(runIdOrDir: string, sinceSeq: number): Array<RuntimeEvent & { runId?: string; seq?: number }> | undefined;
  /** Answer a pending question only when the run is waiting; wait for the turn to settle. */
  replyQuestion(answer: string, runId?: string, attachments?: AttachmentRef[]): Promise<void>;
  /** Acknowledge a pending answer separately from turn completion. Never fall back to a follow-up. */
  submitAnswer?(answer: string, runId?: string, attachments?: AttachmentRef[]): Promise<{ runId: string; completion: Promise<unknown> }>;
  /** Follow up with explicit target(s) or root. Pending questions route to the asker(s) and reject explicit targets. */
  continueRun(followUp: string, overrides?: FollowUpOptions): Promise<string | void>;
  /** IPC can acknowledge submission separately from the asynchronous turn result. */
  submitContinuation?(followUp: string, overrides?: FollowUpOptions): Promise<{ runId?: string; completion?: Promise<unknown> }>;
  /** Queue a non-preemptive user note to the selected live minions (default: root) while running. */
  sendFromUser(content: string, target?: string | string[], runId?: string, attachments?: AttachmentRef[]): void;
  /** Stage an external image file or raw image bytes (or reference a workspace image zero-copy) into an AttachmentRef. */
  stageAttachment?(input: { path?: string; bytes?: Uint8Array; name?: string; mime?: string; caption?: string }): Promise<AttachmentRef>;
  /** Read raw image bytes + mime for a staged attachment id/URI or relative workspace image path. */
  readAttachment?(idOrUri: string): Promise<{ bytes: Uint8Array; mime: string; sha256: string; name?: string } | undefined>;
  /** Cooperatively stop the active run (e.g. Esc / `/stop` / double Ctrl+C), or a specific live runId. */
  stop(reason?: string, runId?: string): void;
  /** Stop a single minion without stopping the rest of the team. */
  stopMinion?(targetId: string, reason?: string, runId?: string): Promise<{ ok: boolean; minionId: string; wasRunning: boolean }>;
  /** Resume/retry a single suspended or stopped minion in-place without injecting a synthetic user prompt. */
  retryMinion?(targetId: string, runId?: string): Promise<{ ok: boolean; minionId: string; runId: string }>;
  /** Manually compact a single minion's conversation context (defaults to root). */
  compactMinion?(targetId?: string, options?: { runId?: string; resumeAfter?: boolean }): Promise<{
    minionId: string;
    applied: boolean;
    queued?: boolean;
    before?: number;
    after?: number;
    reason?: string;
    resumed?: boolean;
  }>;
  exportRunArchive?(runId: string, directory?: string): Promise<ClawRunArchiveV1>;
  /** Import a `.clawrun.json` archive into the workspace and register it in `runs-index.json`. */
  importRunArchive?(archive: unknown): Promise<RecentRunSummary>;

  /* ---- Interactive session & dual-layer resource controls (optional for custom programmatic bridges) ---- */
  /** Start the initial goal when launched in zero-argument interactive standby mode (returns created runId). */
  startGoal?(goal: string, options?: { detached?: boolean; attachments?: AttachmentRef[] }): Promise<string | void>;
  /** Start a brand-new clean session within the same TUI window (`/new`). */
  startNewSession?(goal?: string, options?: { attachments?: AttachmentRef[] }): Promise<void>;
  /** List recent workspace runs for `/resume`. */
  listRecentRuns?(): Promise<RecentRunSummary[]>;
  /** Hydrate and switch to an existing workspace run (`/resume <runId>`). */
  switchSessionToRun?(runIdOrDir: string): Promise<void>;
  /** Return runIds of sessions currently running in memory (including background sessions). */
  listActiveRunIds?(): string[];
  /** Subscribe to changes in the list of background/active running session runIds. */
  onActiveRunsChange?(listener: (runIds: string[]) => void): () => void;
  /** Return in-memory buffered events if `runIdOrDir` is a live session (avoids disk replay). */
  getSessionReplayEvents?(runIdOrDir: string): Array<RuntimeEvent & { runId?: string; seq?: number }> | undefined;
  /** Stop and remove a specific session (by runId or directory) from memory, e.g. before deleting its run folder. */
  stopSession?(runIdOrDir: string, reason?: string): Promise<boolean>;
  /** Flush buffered telemetry/state for a live session before reading its files (e.g. archive export). */
  flushSession?(runIdOrDir: string): Promise<void>;
  /** Inspect discovered model profiles for `/model`. */
  listModelProfiles?(): ModelProfileInfo[];
  /** Switch active model profile (`/model <id>`), firing `onModelSwitch` plugin hooks and persisting preference. */
  switchModelProfile?(profileId: string, options?: { syncAllModels?: boolean; scope?: PluginScope | 'inherit' }): Promise<ModelProfileInfo>;
  getModelSettings?(): Promise<{ global?: string; project?: string; globalIds: string[]; globalFile: string; projectFile: string }>;
  getCompactConfig?(): Promise<{ global: Required<CompactConfig>; project: CompactConfig; globalFile: string; projectFile: string }>;
  updateCompactConfig?(scope: 'global' | 'project', value: CompactConfig): Promise<Required<CompactConfig>>;
  /** Read current budget & runtime execution limits (`/budget`). */
  getLimitsConfig?(): ClawLimitsConfig;
  /** Update session budget/limits (and optionally save to `limits.json`). */
  updateLimitsConfig?(patch: ClawLimitsConfig, options?: { persist?: boolean; scope?: PluginScope; reset?: boolean; unset?: string[] }): Promise<ClawLimitsConfig>;
  getLimitsSettings?(): Promise<{ global: ClawLimitsConfig; project: ClawLimitsConfig; globalFile: string; projectFile: string }>;
  /** Inspect discovered plugins, MCP servers, skills, and warnings (`/plugins`, `/mcp`, `/skills`). */
  getResourceStatus?(): ResourceStatusSummary;
  /** Subscribe to background resource status updates (e.g. deferred MCP server initialization). */
  onResourcesChange?(listener: (resources: ResourceStatusSummary) => void): () => void;
  /** Enable or disable a discovered plugin, MCP server, or skill and persist to `settings.json`. */
  toggleResource?(kind: 'plugin' | 'mcp' | 'skill', id: string, enabled?: boolean, scope?: PluginScope | 'inherit'): Promise<boolean>;
  getResourceSettings?(): Promise<{ global: Record<string, boolean>; project: Record<string, boolean>; globalFile: string; projectFile: string }>;
  /** Re-scan `~/.clawminions` and `<workspace>/.clawminions` (`/reload`). */
  reloadResources?(options?: { fromSettings?: boolean }): Promise<ResourceStatusSummary>;
  /** Read a plugin's configuration schema and layered values (`defaults` / `global` / `project` / `effective`). */
  getPluginConfig?(pluginId: string): Promise<PluginConfigPayload>;
  /** Validate and persist a plugin's configuration layer (`global` or `project`), triggering live reload or `onConfigChange`. */
  updatePluginConfig?(
    pluginId: string,
    scope: PluginScope,
    values: Record<string, unknown>,
    options?: { reset?: boolean },
  ): Promise<{ config: PluginConfigPayload; resources: ResourceStatusSummary }>;
  /** Scaffold a new plugin directory (`package.json` + `index.mjs`) in `global` or `project` scope and reload resources. */
  createPluginScaffold?(
    options: CreatePluginScaffoldOptions,
  ): Promise<{ created: CreatePluginScaffoldResult; resources: ResourceStatusSummary }>;
  /** Expand `/skill:<name> [task]` into a full skill-guided prompt. */
  expandSkillCommand?(skillName: string, taskText?: string): Promise<string>;
  /** Export trace swimlane HTML report for the specified run (or active/latest run when omitted) (`/trace`). */
  exportTraceReport?(outputPath?: string, runId?: string): Promise<string>;
  /** Custom slash commands registered by loaded plugins. */
  listPluginCommands?(): ReadonlyArray<PluginSlashCommand>;
  /** Execute a plugin-registered slash command. */
  runPluginCommand?(name: string, args: string, notify: (msg: string) => void): Promise<string | void>;
  /** Current CLI/runtime semantic version. */
  readonly appVersion?: string;
  /** Check GitHub Releases for a newer ClawMinions version. */
  checkForUpdates?(): Promise<UpdateCheckResult>;
}

export type CliTuiHost = (bridge: CliRuntimeBridge) => Promise<void>;
export type ClawPluginAPI = GenericClawPluginAPI<CliTuiHost>;
export type ClawPluginSetup = (api: ClawPluginAPI) => void | ClawPluginCleanup | Promise<void | ClawPluginCleanup>;
export type ClawPlugin = ClawPluginSetup | (PluginManifest & { setup: ClawPluginSetup });
