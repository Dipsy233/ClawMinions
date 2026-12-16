import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ClawConfig } from '../cli/config.js';
import type { Capability, JsonObject, ModelAdapter, ModelConfig, Runner, RuntimeEvent, SnapshotAdapter } from '../core/types/index.js';
import type {
  CliTuiHost, ClawPlugin, ClawPluginAPI, ClawPluginCleanup, ModelSwitchContext, PluginSlashCommand,
} from './index.js';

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
