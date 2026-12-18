import type { McpServerStatus } from '../capabilities/mcp/index.js';
import type { ClawRunArchiveV1 } from '../config/run-archive.js';
import type { ClawConfig, ClawLimitsConfig, RecentRunSummary } from '../config/types.js';
import type {
  Capability, CompactConfig, JsonObject, ModelAdapter, ModelConfig, Runner, RuntimeEvent, SnapshotAdapter,
} from '../core/types/index.js';
import type { UpdateCheckResult } from '../shared/update.js';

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
  plugins: Array<{ id: string; name: string; source: 'global' | 'project' | 'cli'; enabled: boolean; entryPath: string; error?: string }>;
  mcp: Array<McpServerStatus & { source: 'global' | 'project' | 'config'; enabled: boolean }>;
  skills: Array<{ name: string; description: string; source: 'global' | 'project'; enabled: boolean; disableModelInvocation?: boolean }>;
  warnings: string[];
}

export interface PluginCommandContext {
  readonly workspace: string;
  readonly activeProfileId?: string;
  getLimits(): ClawLimitsConfig;
  setLimits(patch: ClawLimitsConfig): void;
  loadLimitsFile(path: string): Promise<ClawLimitsConfig>;
  notify(message: string): void;
}

export interface PluginSlashCommand {
  name: string;
  aliases?: string[];
  description: string;
  argHint?: string;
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

export interface ShellCommandResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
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
  /** Answer a pending org.ask_user pause when runtime is in "waiting" status. */
  replyQuestion(answer: string, runId?: string): Promise<void>;
  /** Start a follow-up on a warm organization; targetId overrides the last responder / root default. */
  continueRun(followUp: string, overrides?: { maxTokens?: number; maxTurns?: number; targetId?: string; onlyTarget?: boolean; runId?: string; detached?: boolean }): Promise<string | void>;
  /** Queue a non-preemptive user note to a live minion (defaults to rootId) while running. */
  sendFromUser(content: string, targetId?: string, runId?: string): void;
  /** Cooperatively stop the active run (e.g. Esc / `/stop` / double Ctrl+C), or a specific live runId. */
  stop(reason?: string, runId?: string): void;
  /** Stop a single minion without stopping the rest of the team. */
  stopMinion?(targetId: string, reason?: string, runId?: string): Promise<{ ok: boolean; minionId: string; wasRunning: boolean }>;
  /** Resume/retry a single suspended or stopped minion in-place without injecting a synthetic user prompt. */
  retryMinion?(targetId: string, runId?: string): Promise<{ ok: boolean; minionId: string; runId: string }>;
  /** Manually compact a single minion's conversation context (defaults to root or last responder). */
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
  startGoal?(goal: string, options?: { detached?: boolean }): Promise<string | void>;
  /** Start a brand-new clean session within the same TUI window (`/new`). */
  startNewSession?(goal?: string): Promise<void>;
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
  switchModelProfile?(profileId: string, options?: { syncAllModels?: boolean }): Promise<ModelProfileInfo>;
  getCompactConfig?(): Promise<{ global: Required<CompactConfig>; project: CompactConfig; globalFile: string; projectFile: string }>;
  updateCompactConfig?(scope: 'global' | 'project', value: CompactConfig): Promise<Required<CompactConfig>>;
  /** Read current budget & runtime execution limits (`/budget`). */
  getLimitsConfig?(): ClawLimitsConfig;
  /** Update session budget/limits (and optionally save to `limits.json`). */
  updateLimitsConfig?(patch: ClawLimitsConfig, options?: { persist?: boolean }): Promise<ClawLimitsConfig>;
  /** Inspect discovered plugins, MCP servers, skills, and warnings (`/plugins`, `/mcp`, `/skills`). */
  getResourceStatus?(): ResourceStatusSummary;
  /** Subscribe to background resource status updates (e.g. deferred MCP server initialization). */
  onResourcesChange?(listener: (resources: ResourceStatusSummary) => void): () => void;
  /** Enable or disable a discovered plugin, MCP server, or skill and persist to `settings.json`. */
  toggleResource?(kind: 'plugin' | 'mcp' | 'skill', id: string, enabled?: boolean): Promise<boolean>;
  /** Re-scan `~/.clawminions` and `<workspace>/.clawminions` (`/reload`). */
  reloadResources?(): Promise<ResourceStatusSummary>;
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
export type ClawPluginCleanup = () => void | Promise<void>;

/**
 * Unified, dependency-free extension API (inspired by Pi & DSH):
 * built-in features and user extensions compose through the exact same slots without core privileges.
 */
export interface ClawPluginAPI {
  readonly config: Readonly<ClawConfig>;
  readonly workspace: string;
  /** Register an agent capability. Capabilities with `bundle` start deferred unless `immediate: true`. */
  addCapability(capability: Capability, options?: { immediate?: boolean }): void;
  /** Register a custom interactive `/command` exposed in the CLI TUI. */
  addCommand(command: PluginSlashCommand): void;
  /** Override the ModelAdapter factory used by LlmRunner. */
  setModelAdapter(factory: (models: Record<string, ModelConfig>, config: ClawConfig) => ModelAdapter): void;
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
  setTuiHost(host: CliTuiHost): void;
}

export type ClawPluginSetup = (api: ClawPluginAPI) => void | ClawPluginCleanup | Promise<void | ClawPluginCleanup>;
export type ClawPlugin = ClawPluginSetup | { name: string; setup: ClawPluginSetup };
