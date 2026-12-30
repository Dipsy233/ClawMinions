import type { AttachmentRef } from '../../core/types/index.js';
import type {
  ClawLimitsConfig,
} from '../../config/index.js';
import type {
  RecentRunSummary,
} from '../../runs/index.js';
import type {
  CreatePluginScaffoldOptions,
  CreatePluginScaffoldResult,
  PluginConfigPayload,
  PluginScope,
  PluginSlashCommand,
} from '../../plugins/index.js';
import type {
  ModelProfileInfo,
  ResourceStatusSummary,
  ShellCommandResult,
} from '../../backend/contracts.js';
import type { UpdateCheckResult } from '../../updates/index.js';
import type { Prices, RawEvent } from '../../presentation/view/index.js';

export interface RunSource {
  readonly label: string;
  readonly workspace: string;
  readonly runDir?: string;
  readonly prices?: Prices;
  /** True when hosted inside `src/cli/index.ts` (which prints its own Summary/Log/State footer). */
  readonly hosted?: boolean;
  /** A focus change starts a fresh view before the first event or snapshot of the new run. */
  start(onEvent: (e: RawEvent) => void, onState?: (state: unknown) => void, onFocusChange?: () => void): Promise<void>;
  /** Execute a user-requested shell command through the host execution port. */
  runCommand?(command: string, options: { signal: AbortSignal; timeoutMs?: number; outputLimit?: number }): Promise<ShellCommandResult>;
  stageAttachment?(input: { path?: string; bytes?: Uint8Array; name?: string; mime?: string; caption?: string }): Promise<AttachmentRef>;
  startGoal?(goal: string, attachments?: AttachmentRef[]): void | Promise<void>;
  /** Submit answer when status === 'waiting'. */
  reply?(answer: string, attachments?: AttachmentRef[]): void | Promise<void>;
  /** Submit follow-up goal when status === 'completed' or 'stopped' (`runtime.continueRun`). */
  followUp?(goal: string, attachments?: AttachmentRef[]): void | Promise<void>;
  /** Queue a non-preemptive user note while status === 'running' (`runtime.sendFromUser`). */
  sendNote?(content: string, targetId?: string, attachments?: AttachmentRef[]): void;
  /** Cooperatively stop only the active turn without tearing down the interactive TUI session (`/stop` or Esc). */
  cancelRun?(reason?: string): void;
  /** Reset and start a clean new session (`/new`). */
  startNewSession?(goal?: string, attachments?: AttachmentRef[]): Promise<void>;
  /** List recent runs in workspace for `/resume`. */
  listRecentRuns?(): Promise<RecentRunSummary[]>;
  /** Switch active session to a previous run (`/resume <id>`). */
  switchSessionToRun?(runIdOrDir: string): Promise<void>;
  /** List model profiles from `~/.clawminions/models` + `.clawminions/models` (`/model`). */
  listModelProfiles?(): ModelProfileInfo[];
  /** Switch active model profile (`/model <id>`). */
  switchModelProfile?(profileId: string): Promise<ModelProfileInfo>;
  /** Read active limits/budget config (`/budget`). */
  getLimitsConfig?(): ClawLimitsConfig;
  /** Update active limits/budget config (`/budget`). */
  updateLimitsConfig?(patch: ClawLimitsConfig, options?: { persist?: boolean }): Promise<ClawLimitsConfig>;
  /** Inspect discovered plugins, MCP servers, and skills (`/plugins`, `/mcp`, `/skills`). */
  getResourceStatus?(): ResourceStatusSummary;
  /** Enable or disable a discovered plugin, MCP server, or skill. */
  toggleResource?(kind: 'plugin' | 'mcp' | 'skill', id: string, enabled?: boolean): Promise<boolean>;
  /** Reload discovered resources from disk (`/reload`). */
  reloadResources?(): Promise<ResourceStatusSummary>;
  /** Read a plugin's configuration schema and layered values. */
  getPluginConfig?(pluginId: string): Promise<PluginConfigPayload>;
  /** Update a plugin's configuration layer (`global` or `project`). */
  updatePluginConfig?(
    pluginId: string,
    scope: PluginScope,
    values: Record<string, unknown>,
    options?: { reset?: boolean },
  ): Promise<{ config: PluginConfigPayload; resources: ResourceStatusSummary }>;
  /** Create a new plugin scaffold in `global` or `project` scope. */
  createPluginScaffold?(
    options: CreatePluginScaffoldOptions,
  ): Promise<{ created: CreatePluginScaffoldResult; resources: ResourceStatusSummary }>;
  /** Expand `/skill:<name> [task]` into full skill instructions + task. */
  expandSkillCommand?(skillName: string, taskText?: string): Promise<string>;
  /** Export swimlane HTML trace report (`/trace`). */
  exportTraceReport?(outputPath?: string): Promise<string>;
  /** Custom slash commands registered by plugins. */
  listPluginCommands?(): ReadonlyArray<PluginSlashCommand>;
  /** Run a plugin-registered slash command. */
  runPluginCommand?(name: string, args: string, notify: (msg: string) => void): Promise<string | void>;
  /** Current CLI/runtime semantic version. */
  readonly appVersion?: string;
  /** Check GitHub Releases for a newer version. */
  checkForUpdates?(): Promise<UpdateCheckResult>;
  stop(): void;
}
