import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ClawConfig, ClawLimitsConfig } from '../cli/config.js';
import type { RecentRunSummary } from '../cli/home.js';
import type { McpServerStatus } from '../capabilities/mcp/index.js';
import type {
  Capability, CompactConfig, JsonObject, ModelAdapter, ModelConfig, Runner, RuntimeEvent, SnapshotAdapter,
} from '../core/types/index.js';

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
  /** Current run ledger directory (.claw/runs/<runId>). */
  readonly runDir: string;
  /** Optional free-form UI personalization block from claw.config.json ("ui"). */
  readonly uiConfig?: Record<string, unknown>;
  /** Subscribe to live RuntimeEvents (returns an unsubscribe function). */
  onEvent(listener: (event: RuntimeEvent & { runId?: string }) => void): () => void;
  /** Subscribe to in-memory persisted state snapshots (returns an unsubscribe function). */
  onState(listener: (state: Record<string, unknown>) => void): () => void;
  /** Answer a pending org.ask_user pause when runtime is in "waiting" status. */
  replyQuestion(answer: string): Promise<void>;
  /** Start a follow-up on a warm organization; targetId overrides the last responder / root default. */
  continueRun(followUp: string, overrides?: { maxTokens?: number; targetId?: string }): Promise<void>;
  /** Queue a non-preemptive user note to a live minion (defaults to rootId) while running. */
  sendFromUser(content: string, targetId?: string): void;
  /** Cooperatively stop the active run (e.g. Esc / `/stop` / double Ctrl+C). */
  stop(reason?: string): void;

  /* ---- Interactive session & dual-layer resource controls (optional for custom programmatic bridges) ---- */
  /** Start the initial goal when launched in zero-argument interactive standby mode. */
  startGoal?(goal: string): Promise<void>;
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
  getSessionReplayEvents?(runIdOrDir: string): Array<RuntimeEvent & { runId?: string }> | undefined;
  /** Stop and remove a specific session (by runId or directory) from memory, e.g. before deleting its run folder. */
  stopSession?(runIdOrDir: string, reason?: string): Promise<boolean>;
  /** Inspect discovered model profiles for `/model`. */
  listModelProfiles?(): ModelProfileInfo[];
  /** Switch active model profile (`/model <id>`), firing `onModelSwitch` plugin hooks and persisting preference. */
  switchModelProfile?(profileId: string): Promise<ModelProfileInfo>;
  getCompactConfig?(): Promise<{ global: Required<CompactConfig>; project: CompactConfig; globalFile: string; projectFile: string }>;
  updateCompactConfig?(scope: 'global' | 'project', value: CompactConfig): Promise<Required<CompactConfig>>;
  /** Read current budget & runtime execution limits (`/budget`). */
  getLimitsConfig?(): ClawLimitsConfig;
  /** Update session budget/limits (and optionally save to `limits.json`). */
  updateLimitsConfig?(patch: ClawLimitsConfig, options?: { persist?: boolean }): Promise<ClawLimitsConfig>;
  /** Inspect discovered plugins, MCP servers, skills, and warnings (`/plugins`, `/mcp`, `/skills`). */
  getResourceStatus?(): ResourceStatusSummary;
  /** Enable or disable a discovered plugin, MCP server, or skill and persist to `settings.json`. */
  toggleResource?(kind: 'plugin' | 'mcp' | 'skill', id: string, enabled?: boolean): Promise<boolean>;
  /** Re-scan `~/.clawminions` and `<workspace>/.clawminions` (`/reload`). */
  reloadResources?(): Promise<ResourceStatusSummary>;
  /** Expand `/skill:<name> [task]` into a full skill-guided prompt. */
  expandSkillCommand?(skillName: string, taskText?: string): Promise<string>;
  /** Export trace swimlane HTML report for the active/latest run (`/trace`). */
  exportTraceReport?(outputPath?: string): Promise<string>;
  /** Custom slash commands registered by loaded plugins. */
  listPluginCommands?(): ReadonlyArray<PluginSlashCommand>;
  /** Execute a plugin-registered slash command. */
  runPluginCommand?(name: string, args: string, notify: (msg: string) => void): Promise<string | void>;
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

export class PluginRegistry {
  readonly capabilities: Capability[] = [];
  readonly immediateCapabilityNames = new Set<string>();
  readonly commands: PluginSlashCommand[] = [];
  readonly snapshotModes = new Map<string, (workspace: string, config: ClawConfig) => SnapshotAdapter>();
  readonly modelSwitchListeners = new Set<(ctx: ModelSwitchContext) => void | Promise<void>>();
  readonly eventListeners = new Set<(event: RuntimeEvent & { runId?: string }) => void>();
  readonly stateListeners = new Set<(state: JsonObject) => void>();
  modelAdapterFactory?: (models: Record<string, ModelConfig>, config: ClawConfig) => ModelAdapter;
  private readonly runnerWrappers: Array<(defaultRunner: Runner, adapter: ModelAdapter, config: ClawConfig) => Runner> = [];
  tuiHost?: CliTuiHost;
  private readonly cleanups: ClawPluginCleanup[] = [];

  createApi(config: ClawConfig, workspace: string): ClawPluginAPI {
    return {
      config,
      workspace,
      addCapability: (capability, options) => {
        const existingIdx = this.capabilities.findIndex(c => c.name === capability.name);
        if (existingIdx >= 0) this.capabilities[existingIdx] = capability;
        else this.capabilities.push(capability);
        if (options?.immediate === true) this.immediateCapabilityNames.add(capability.name);
        else this.immediateCapabilityNames.delete(capability.name);
      },
      addCommand: command => {
        const cleanName = command.name.trim().replace(/^\/+/, '');
        if (!cleanName) throw new Error('Plugin command name must not be empty');
        const normalized = { ...command, name: cleanName };
        const existingIdx = this.commands.findIndex(c => c.name.toLowerCase() === cleanName.toLowerCase());
        if (existingIdx >= 0) this.commands[existingIdx] = normalized;
        else this.commands.push(normalized);
      },
      setModelAdapter: factory => { this.modelAdapterFactory = factory; },
      setRunner: factory => { this.runnerWrappers.push(factory); },
      addSnapshotMode: (mode, factory) => {
        if (!mode.trim()) throw new Error('Snapshot mode name must not be empty');
        this.snapshotModes.set(mode.trim(), factory);
      },
      onModelSwitch: listener => { this.modelSwitchListeners.add(listener); },
      onEvent: listener => { this.eventListeners.add(listener); },
      onState: listener => { this.stateListeners.add(listener); },
      setTuiHost: host => { this.tuiHost = host; },
    };
  }

  async apply(plugin: ClawPlugin, config: ClawConfig, workspace: string): Promise<void> {
    const setup = typeof plugin === 'function' ? plugin : plugin?.setup;
    if (typeof setup !== 'function') throw new Error('Invalid ClawPlugin: expected a setup function or { name, setup } object');
    const cleanup = await setup(this.createApi(config, workspace));
    if (typeof cleanup === 'function') this.cleanups.push(cleanup);
  }

  async notifyModelSwitch(ctx: ModelSwitchContext): Promise<void> {
    for (const listener of this.modelSwitchListeners) {
      await listener(ctx);
    }
  }

  buildRunner(defaultRunner: Runner, adapter: ModelAdapter, config: ClawConfig): Runner {
    let current = defaultRunner;
    for (const wrap of this.runnerWrappers) {
      current = wrap(current, adapter, config);
    }
    return current;
  }

  async dispose(): Promise<void> {
    for (let i = this.cleanups.length - 1; i >= 0; i--) {
      try {
        await this.cleanups[i]!();
      } catch {
        /* isolate cleanup errors so remaining plugins still dispose */
      }
    }
    this.cleanups.length = 0;
  }

  /** Dispose active plugin cleanups and clear all registered extension slots before a hot-reload. */
  async reset(): Promise<void> {
    await this.dispose();
    this.capabilities.length = 0;
    this.immediateCapabilityNames.clear();
    this.commands.length = 0;
    this.snapshotModes.clear();
    this.modelSwitchListeners.clear();
    this.eventListeners.clear();
    this.stateListeners.clear();
    this.modelAdapterFactory = undefined;
    this.runnerWrappers.length = 0;
    this.tuiHost = undefined;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Resolve the entry file and optional package name for a plugin directory (`package.json` or `index.*` / `plugin.*`). */
export async function resolvePluginDirectoryEntry(dir: string): Promise<{ name?: string; entry?: string }> {
  let pkgJson: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(await readFile(resolve(dir, 'package.json'), 'utf8'));
    if (isRecord(parsed)) pkgJson = parsed;
  } catch { /* optional package.json */ }
  const declaredName = typeof pkgJson?.name === 'string' && pkgJson.name.trim() ? pkgJson.name.trim() : undefined;
  const clawBlock = isRecord(pkgJson?.clawminions) ? pkgJson.clawminions : undefined;
  const relCandidates: string[] = [];
  if (typeof clawBlock?.plugin === 'string' && clawBlock.plugin.trim()) relCandidates.push(clawBlock.plugin.trim());
  if (typeof pkgJson?.main === 'string' && pkgJson.main.trim()) relCandidates.push(pkgJson.main.trim());
  relCandidates.push(
    'index.mjs', 'index.js', 'index.cjs', 'index.ts',
    'plugin.mjs', 'plugin.js', 'plugin.cjs', 'plugin.ts',
  );
  for (const rel of relCandidates) {
    const candidate = resolve(dir, rel);
    const st = await stat(candidate).catch(() => undefined);
    if (st?.isFile()) return { name: declaredName, entry: candidate };
  }
  return { name: declaredName };
}

export interface LoadPluginOptions {
  /** Append a cache-busting query string to local file URLs so `/reload` picks up edited plugin files. */
  cacheBust?: boolean;
}

/** Dynamically import plugin specifiers (relative/absolute file or directory paths, or package names) from disk. */
export async function loadPluginModule(
  specifier: string,
  baseDir = process.cwd(),
  options?: LoadPluginOptions,
): Promise<ClawPlugin> {
  const trimmed = specifier.trim();
  if (!trimmed) throw new Error('Plugin specifier must not be empty');
  const isPathLike = trimmed.startsWith('.') || trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed);
  let target = trimmed;
  const localCandidate = resolve(baseDir, trimmed);
  if (isPathLike || existsSync(localCandidate)) {
    const st = await stat(localCandidate).catch(() => undefined);
    let entryFile = localCandidate;
    if (st?.isDirectory()) {
      const resolvedDir = await resolvePluginDirectoryEntry(localCandidate);
      if (!resolvedDir.entry) {
        throw new Error(`Plugin directory "${specifier}" has no entry file (expected package.json "clawminions.plugin"/"main" or index.{mjs,js,cjs,ts})`);
      }
      entryFile = resolvedDir.entry;
    }
    const fileUrl = pathToFileURL(entryFile).href;
    target = options?.cacheBust
      ? `${fileUrl}?t=${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      : fileUrl;
  }
  const mod = await import(target) as { default?: unknown; plugin?: unknown; setup?: unknown; name?: unknown };
  const candidate = mod.default ?? mod.plugin ?? (typeof mod.setup === 'function' ? mod : undefined);
  if (typeof candidate === 'function') return candidate as ClawPlugin;
  if (candidate && typeof candidate === 'object' && typeof (candidate as { setup?: unknown }).setup === 'function') {
    return candidate as ClawPlugin;
  }
  throw new Error(`Plugin "${specifier}" must default-export a setup(api) function or { name, setup(api) } object`);
}
