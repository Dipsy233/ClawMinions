import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ClawConfig } from '../cli/config.js';
import type {
  Capability, JsonObject, ModelAdapter, ModelConfig, Runner, RuntimeEvent, SnapshotAdapter,
} from '../core/types/index.js';

/** Interactive handle exposed by the CLI/Host to in-process TUI or Web/IPC presentation plugins. */
export interface CliRuntimeBridge {
  /** Model alias metadata for per-tier descriptions and cost estimation. */
  readonly models: Record<string, {
    description?: string;
    inputCostPerMillion?: number;
    cachedInputCostPerMillion?: number;
    outputCostPerMillion?: number;
  }>;
  /** Resolved shared workspace root path. */
  readonly workspace: string;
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
  /** Start a follow-up goal on a completed (or budget-stopped) warm organization. */
  continueRun(followUp: string, overrides?: { maxTokens?: number }): Promise<void>;
  /** Queue a non-preemptive user note to a live minion (defaults to rootId) while running. */
  sendFromUser(content: string, targetId?: string): void;
  /** Cooperatively stop the active run (e.g. double Ctrl+C). */
  stop(reason?: string): void;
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
  /** Override the ModelAdapter factory used by LlmRunner. */
  setModelAdapter(factory: (models: Record<string, ModelConfig>, config: ClawConfig) => ModelAdapter): void;
  /** Wrap or replace the Runner (e.g. route specific aliases/minions to external CLI harnesses). */
  setRunner(factory: (defaultRunner: Runner, adapter: ModelAdapter, config: ClawConfig) => Runner): void;
  /** Register a named workspace snapshot mode (selectable via config.snapshot or --snapshot). */
  addSnapshotMode(mode: string, factory: (workspace: string, config: ClawConfig) => SnapshotAdapter): void;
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
  readonly snapshotModes = new Map<string, (workspace: string, config: ClawConfig) => SnapshotAdapter>();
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
        this.capabilities.push(capability);
        if (options?.immediate === true) this.immediateCapabilityNames.add(capability.name);
      },
      setModelAdapter: factory => { this.modelAdapterFactory = factory; },
      setRunner: factory => { this.runnerWrappers.push(factory); },
      addSnapshotMode: (mode, factory) => {
        if (!mode.trim()) throw new Error('Snapshot mode name must not be empty');
        this.snapshotModes.set(mode.trim(), factory);
      },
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

  buildRunner(defaultRunner: Runner, adapter: ModelAdapter, config: ClawConfig): Runner {
    let current = defaultRunner;
    for (const wrap of this.runnerWrappers) {
      current = wrap(current, adapter, config);
    }
    return current;
  }

  async dispose(): Promise<void> {
    for (let i = this.cleanups.length - 1; i >= 0; i--) {
      await Promise.resolve(this.cleanups[i]!()).catch(() => {});
    }
    this.cleanups.length = 0;
  }
}

/** Dynamically import plugin specifiers (relative/absolute file paths or package names) from disk. */
export async function loadPluginModule(specifier: string, baseDir = process.cwd()): Promise<ClawPlugin> {
  const trimmed = specifier.trim();
  if (!trimmed) throw new Error('Plugin specifier must not be empty');
  const isPathLike = trimmed.startsWith('.') || trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed);
  let target = trimmed;
  if (isPathLike) {
    const resolved = resolve(baseDir, trimmed);
    target = pathToFileURL(resolved).href;
  } else {
    const localCandidate = resolve(baseDir, trimmed);
    if (existsSync(localCandidate)) target = pathToFileURL(localCandidate).href;
  }
  const mod = await import(target) as { default?: unknown; plugin?: unknown; setup?: unknown; name?: unknown };
  const candidate = mod.default ?? mod.plugin ?? (typeof mod.setup === 'function' ? mod : undefined);
  if (typeof candidate === 'function') return candidate as ClawPlugin;
  if (candidate && typeof candidate === 'object' && typeof (candidate as { setup?: unknown }).setup === 'function') {
    return candidate as ClawPlugin;
  }
  throw new Error(`Plugin "${specifier}" must default-export a setup(api) function or { name, setup(api) } object`);
}
