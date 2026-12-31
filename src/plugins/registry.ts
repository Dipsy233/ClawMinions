import type { ClawConfig } from '../config/index.js';
import { normalizePluginConfigSchema } from './manifest.js';
import type {
  Capability,
  JsonObject,
  ModelAdapter,
  ModelConfig,
  Runner,
  RuntimeEvent,
  SnapshotAdapter,
} from '../core/types/index.js';
import { extractSchemaDefaults } from './config.js';
import { createPluginUiApi } from './ui-contributions.js';
import type {
  ClawPluginCleanup,
  ModelSwitchContext,
  PluginApplyMetadata,
  PluginCapabilityInfo,
  PluginConfigSchema,
  PluginDiagnostic,
  PluginDescriptor,
  PluginHookKind,
  PluginManifest,
  PluginSlashCommand,
  PluginSourceKind,
  PluginUiContribution,
} from './types.js';
import type { ClawPlugin, ClawPluginAPI } from './api-types.js';
import type { CliTuiHost } from '../backend/contracts.js';

interface OwnedEntry<T> {
  pluginId: string;
  value: T;
}

interface OwnedCapability {
  pluginId: string;
  capability: Capability;
  immediate: boolean;
}

interface OwnedCommand {
  pluginId: string;
  command: PluginSlashCommand;
}

interface OwnedSnapshotMode {
  pluginId: string;
  mode: string;
  factory: (workspace: string, config: ClawConfig) => SnapshotAdapter;
}

interface PluginRecord {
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
  configSchema?: PluginConfigSchema;
  configValues: Record<string, unknown>;
  hasGlobalConfig?: boolean;
  hasProjectConfig?: boolean;
  diagnostics: PluginDiagnostic[];
}

function nowIso(): string {
  return new Date().toISOString();
}

function formatErr(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function extractPluginManifest(plugin: ClawPlugin): Partial<PluginManifest> {
  if (typeof plugin === 'function' || !plugin || typeof plugin !== 'object') return {};
  const obj = plugin as unknown as Record<string, unknown>;
  const tags = Array.isArray(obj.tags)
    ? obj.tags.filter((t): t is string => typeof t === 'string' && Boolean(t.trim())).map(t => t.trim())
    : undefined;
  return {
    ...(typeof obj.id === 'string' && obj.id.trim() ? { id: obj.id.trim() } : {}),
    ...(typeof obj.name === 'string' && obj.name.trim() ? { name: obj.name.trim() } : {}),
    ...(typeof obj.version === 'string' && obj.version.trim() ? { version: obj.version.trim() } : {}),
    ...(typeof obj.description === 'string' && obj.description.trim() ? { description: obj.description.trim() } : {}),
    ...(typeof obj.author === 'string' && obj.author.trim() ? { author: obj.author.trim() } : {}),
    ...(typeof obj.homepage === 'string' && obj.homepage.trim() ? { homepage: obj.homepage.trim() } : {}),
    ...(tags?.length ? { tags: [...new Set(tags)] } : {}),
    ...(obj.configSchema ? { configSchema: normalizePluginConfigSchema(obj.configSchema) } : {}),
  };
}

const MAX_DIAGNOSTICS_PER_PLUGIN = 50;

export class PluginRegistry {
  readonly capabilities: Capability[] = [];
  readonly immediateCapabilityNames = new Set<string>();
  readonly commands: PluginSlashCommand[] = [];
  readonly snapshotModes = new Map<string, (workspace: string, config: ClawConfig) => SnapshotAdapter>();
  readonly modelSwitchListeners = new Set<(ctx: ModelSwitchContext) => void | Promise<void>>();
  readonly eventListeners = new Set<(event: RuntimeEvent & { runId?: string }) => void>();
  readonly stateListeners = new Set<(state: JsonObject) => void>();
  modelAdapterFactory?: (models: Record<string, ModelConfig>, config: ClawConfig) => ModelAdapter;
  tuiHost?: CliTuiHost;

  // One collection for rollback, same-ID replacement and reset. Public views stay stable.
  private readonly owned = {
    capabilities: new Array<OwnedCapability>(),
    commands: new Array<OwnedCommand>(),
    snapshotModes: new Array<OwnedSnapshotMode>(),
    modelSwitchListeners: new Array<OwnedEntry<Parameters<ClawPluginAPI['onModelSwitch']>[0]>>(),
    eventListeners: new Array<OwnedEntry<Parameters<ClawPluginAPI['onEvent']>[0]>>(),
    stateListeners: new Array<OwnedEntry<Parameters<ClawPluginAPI['onState']>[0]>>(),
    configChangeListeners: new Array<OwnedEntry<Parameters<ClawPluginAPI['onConfigChange']>[0]>>(),
    modelAdapters: new Array<OwnedEntry<Parameters<ClawPluginAPI['setModelAdapter']>[0]>>(),
    modelFetchWrappers: new Array<OwnedEntry<Parameters<ClawPluginAPI['setModelFetch']>[0]>>(),
    runnerWrappers: new Array<OwnedEntry<Parameters<ClawPluginAPI['setRunner']>[0]>>(),
    tuiHosts: new Array<OwnedEntry<CliTuiHost>>(),
    uiContributions: new Array<PluginUiContribution>(),
  };
  private readonly cleanups = new Map<string, ClawPluginCleanup>();
  private readonly records = new Map<string, PluginRecord>();
  private anonSeq = 0;

  private nextSyntheticId(prefix = 'inline'): string {
    this.anonSeq += 1;
    return `${prefix}-${this.anonSeq}`;
  }

  private pushDiagnostic(pluginId: string, diag: Omit<PluginDiagnostic, 'timestamp'>): void {
    const rec = this.records.get(pluginId);
    if (!rec) return;
    rec.diagnostics.push({ ...diag, timestamp: nowIso() });
    if (rec.diagnostics.length > MAX_DIAGNOSTICS_PER_PLUGIN) {
      rec.diagnostics.splice(0, rec.diagnostics.length - MAX_DIAGNOSTICS_PER_PLUGIN);
    }
  }

  private rebuildDerivedSlots(): void {
    // Capabilities (later registration overrides earlier by name)
    this.capabilities.length = 0;
    this.immediateCapabilityNames.clear();
    const capMap = new Map<string, OwnedCapability>();
    for (const item of this.owned.capabilities) {
      capMap.set(item.capability.name, item);
    }
    for (const item of capMap.values()) {
      this.capabilities.push(item.capability);
      if (item.immediate) this.immediateCapabilityNames.add(item.capability.name);
    }

    // Commands (case-insensitive override by normalized name)
    this.commands.length = 0;
    const cmdMap = new Map<string, PluginSlashCommand>();
    for (const item of this.owned.commands) {
      cmdMap.set(item.command.name.toLowerCase(), item.command);
    }
    for (const cmd of cmdMap.values()) {
      this.commands.push(cmd);
    }

    // Snapshot modes
    this.snapshotModes.clear();
    for (const item of this.owned.snapshotModes) {
      this.snapshotModes.set(item.mode, item.factory);
    }

    // Listeners (maintain public Set views for backwards compatibility)
    this.modelSwitchListeners.clear();
    for (const item of this.owned.modelSwitchListeners) this.modelSwitchListeners.add(item.value);

    this.eventListeners.clear();
    for (const item of this.owned.eventListeners) this.eventListeners.add(item.value);

    this.stateListeners.clear();
    for (const item of this.owned.stateListeners) this.stateListeners.add(item.value);

    // Last-wins singletons
    this.modelAdapterFactory = this.owned.modelAdapters.at(-1)?.value;
    this.tuiHost = this.owned.tuiHosts.at(-1)?.value;
  }

  private clearOwnedSlots(pluginId?: string): void {
    for (const entries of Object.values(this.owned)) {
      if (pluginId === undefined) {
        entries.length = 0;
        continue;
      }
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i]!.pluginId === pluginId) entries.splice(i, 1);
      }
    }
    this.rebuildDerivedSlots();
  }

  private upsertUiContribution(contrib: PluginUiContribution): void {
    const idx = this.owned.uiContributions.findIndex(
      c => c.pluginId === contrib.pluginId && c.kind === contrib.kind && c.id === contrib.id,
    );
    if (idx >= 0) this.owned.uiContributions[idx] = contrib;
    else this.owned.uiContributions.push(contrib);
  }

  /** Register a discovered/disabled/errored plugin placeholder so descriptors cover all plugins uniformly. */
  recordPluginState(meta: {
    id: string;
    name: string;
    source: PluginSourceKind;
    enabled: boolean;
    entryPath: string;
    version?: string;
    description?: string;
    author?: string;
    homepage?: string;
    tags?: string[];
    configSchema?: PluginConfigSchema;
    pluginConfig?: Record<string, unknown>;
    hasGlobalConfig?: boolean;
    hasProjectConfig?: boolean;
    status?: 'active' | 'disabled' | 'error';
    error?: string;
    diagnostics?: PluginDiagnostic[];
  }): void {
    const existing = this.records.get(meta.id);
    const status = meta.status ?? (meta.error ? 'error' : meta.enabled ? 'active' : 'disabled');
    const configSchema = meta.configSchema ?? existing?.configSchema;
    const configValues = meta.pluginConfig
      ? structuredClone(meta.pluginConfig)
      : existing?.configValues ?? extractSchemaDefaults(configSchema);
    const diagnostics = [...(existing?.diagnostics ?? [])];
    if (meta.diagnostics?.length) diagnostics.push(...meta.diagnostics);
    if (meta.error && !diagnostics.some(d => d.level === 'error' && d.message === meta.error)) {
      diagnostics.push({
        level: 'error',
        stage: 'load',
        message: meta.error,
        timestamp: nowIso(),
      });
    }
    this.records.set(meta.id, {
      id: meta.id,
      name: meta.name || existing?.name || meta.id,
      source: meta.source,
      enabled: meta.enabled,
      entryPath: meta.entryPath,
      ...(meta.error ? { error: meta.error } : {}),
      ...(meta.version ?? existing?.version ? { version: meta.version ?? existing?.version } : {}),
      ...(meta.description ?? existing?.description ? { description: meta.description ?? existing?.description } : {}),
      ...(meta.author ?? existing?.author ? { author: meta.author ?? existing?.author } : {}),
      ...(meta.homepage ?? existing?.homepage ? { homepage: meta.homepage ?? existing?.homepage } : {}),
      ...(meta.tags ?? existing?.tags ? { tags: [...(meta.tags ?? existing?.tags ?? [])] } : {}),
      loaded: status === 'active',
      status,
      ...(existing?.loadTimeMs !== undefined ? { loadTimeMs: existing.loadTimeMs } : {}),
      ...(configSchema ? { configSchema } : {}),
      configValues,
      ...(meta.hasGlobalConfig !== undefined ? { hasGlobalConfig: meta.hasGlobalConfig } : existing?.hasGlobalConfig !== undefined ? { hasGlobalConfig: existing.hasGlobalConfig } : {}),
      ...(meta.hasProjectConfig !== undefined ? { hasProjectConfig: meta.hasProjectConfig } : existing?.hasProjectConfig !== undefined ? { hasProjectConfig: existing.hasProjectConfig } : {}),
      diagnostics: diagnostics.slice(-MAX_DIAGNOSTICS_PER_PLUGIN),
    });
  }

  /** Build a `ClawPluginAPI` scoped to a specific pluginId. */
  createApi(config: ClawConfig, workspace: string, pluginId = 'anonymous'): ClawPluginAPI {
    return {
      pluginId,
      config,
      workspace,
      getConfig: <T extends Record<string, unknown> = Record<string, unknown>>() => {
        return this.getPluginConfigValues(pluginId) as Readonly<T>;
      },
      onConfigChange: listener => {
        if (typeof listener !== 'function') throw new Error('onConfigChange expects a function');
        this.owned.configChangeListeners.push({ pluginId, value: listener });
      },
      addCapability: (capability, options) => {
        const immediate = options?.immediate === true;
        const idx = this.owned.capabilities.findIndex(
          item => item.pluginId === pluginId && item.capability.name === capability.name,
        );
        if (idx >= 0) this.owned.capabilities[idx] = { pluginId, capability, immediate };
        else this.owned.capabilities.push({ pluginId, capability, immediate });
        this.rebuildDerivedSlots();
      },
      addCommand: command => {
        const cleanName = command.name.trim().replace(/^\/+/, '');
        if (!cleanName) throw new Error('Plugin command name must not be empty');
        const normalized: PluginSlashCommand = {
          ...command,
          name: cleanName,
          pluginId,
        };
        const idx = this.owned.commands.findIndex(
          item => item.pluginId === pluginId && item.command.name.toLowerCase() === cleanName.toLowerCase(),
        );
        if (idx >= 0) this.owned.commands[idx] = { pluginId, command: normalized };
        else this.owned.commands.push({ pluginId, command: normalized });
        this.rebuildDerivedSlots();
      },
      setModelAdapter: factory => {
        if (typeof factory !== 'function') throw new Error('setModelAdapter expects a factory function');
        this.owned.modelAdapters.push({ pluginId, value: factory });
        this.rebuildDerivedSlots();
      },
      setModelFetch: wrapper => {
        if (typeof wrapper !== 'function') throw new Error('setModelFetch expects a wrapper function');
        this.owned.modelFetchWrappers.push({ pluginId, value: wrapper });
      },
      setRunner: factory => {
        if (typeof factory !== 'function') throw new Error('setRunner expects a factory function');
        this.owned.runnerWrappers.push({ pluginId, value: factory });
      },
      addSnapshotMode: (mode, factory) => {
        const cleanMode = mode.trim();
        if (!cleanMode) throw new Error('Snapshot mode name must not be empty');
        if (typeof factory !== 'function') throw new Error('addSnapshotMode expects a factory function');
        const idx = this.owned.snapshotModes.findIndex(
          item => item.pluginId === pluginId && item.mode === cleanMode,
        );
        if (idx >= 0) this.owned.snapshotModes[idx] = { pluginId, mode: cleanMode, factory };
        else this.owned.snapshotModes.push({ pluginId, mode: cleanMode, factory });
        this.rebuildDerivedSlots();
      },
      onModelSwitch: listener => {
        if (typeof listener !== 'function') throw new Error('onModelSwitch expects a function');
        this.owned.modelSwitchListeners.push({ pluginId, value: listener });
        this.rebuildDerivedSlots();
      },
      onEvent: listener => {
        if (typeof listener !== 'function') throw new Error('onEvent expects a function');
        this.owned.eventListeners.push({ pluginId, value: listener });
        this.rebuildDerivedSlots();
      },
      onState: listener => {
        if (typeof listener !== 'function') throw new Error('onState expects a function');
        this.owned.stateListeners.push({ pluginId, value: listener });
        this.rebuildDerivedSlots();
      },
      setTuiHost: host => {
        if (typeof host !== 'function') throw new Error('setTuiHost expects a host function');
        this.owned.tuiHosts.push({ pluginId, value: host });
        this.rebuildDerivedSlots();
      },
      ...createPluginUiApi(pluginId, contribution => this.upsertUiContribution(contribution)),
      log: (level, message) => {
        const safeLevel = level === 'error' || level === 'warn' ? level : 'info';
        this.pushDiagnostic(pluginId, {
          level: safeLevel,
          stage: 'runtime',
          message: String(message),
        });
      },
    };
  }

  /**
   * Transactionally apply a plugin under its own `pluginId`.
   * If `setup` throws or rejects, all partially-registered capabilities, commands, hooks,
   * snapshot modes, and UI contributions from this plugin are rolled back immediately.
   */
  async apply(
    plugin: ClawPlugin,
    config: ClawConfig,
    workspace: string,
    meta?: PluginApplyMetadata,
  ): Promise<void> {
    const setup = typeof plugin === 'function' ? plugin : plugin?.setup;
    if (typeof setup !== 'function') {
      throw new Error('Invalid ClawPlugin: expected a setup function or { name, setup } object');
    }

    const manifest = extractPluginManifest(plugin);
    const id = meta?.id?.trim() || manifest.id || manifest.name || this.nextSyntheticId(meta?.source ?? 'inline');
    const name = manifest.name || meta?.name?.trim() || id;
    const source: PluginSourceKind = meta?.source ?? 'inline';
    const entryPath = meta?.entryPath ?? `<${source}:${id}>`;
    const configSchema = manifest.configSchema ?? meta?.configSchema;
    const defaults = extractSchemaDefaults(configSchema);
    const configValues = structuredClone({ ...defaults, ...(meta?.pluginConfig ?? {}) });

    // Cleanup still sees the old configuration; carry any diagnostics into the replacement.
    const priorRecord = this.records.get(id);
    if (priorRecord) await this.cleanupPlugin(id);
    const startMs = Date.now();
    const record: PluginRecord = {
      id,
      name,
      source,
      enabled: meta?.enabled ?? true,
      entryPath,
      ...(manifest.version ?? meta?.version ? { version: manifest.version ?? meta?.version } : {}),
      ...(manifest.description ?? meta?.description ? { description: manifest.description ?? meta?.description } : {}),
      ...(manifest.author ?? meta?.author ? { author: manifest.author ?? meta?.author } : {}),
      ...(manifest.homepage ?? meta?.homepage ? { homepage: manifest.homepage ?? meta?.homepage } : {}),
      ...(manifest.tags ?? meta?.tags ? { tags: [...(manifest.tags ?? meta?.tags ?? [])] } : {}),
      loaded: false,
      status: 'active',
      ...(configSchema ? { configSchema } : {}),
      configValues,
      ...(meta?.hasGlobalConfig !== undefined ? { hasGlobalConfig: meta.hasGlobalConfig } : {}),
      ...(meta?.hasProjectConfig !== undefined ? { hasProjectConfig: meta.hasProjectConfig } : {}),
      diagnostics: [...(priorRecord?.diagnostics ?? [])],
    };
    this.records.set(id, record);

    // Ensure clean slate for this pluginId before applying
    this.clearOwnedSlots(id);

    try {
      const cleanup = await setup(this.createApi(config, workspace, id));
      if (typeof cleanup === 'function') {
        this.cleanups.set(id, cleanup);
      }
      record.loaded = true;
      record.status = 'active';
      record.error = undefined;
      record.loadTimeMs = Date.now() - startMs;
    } catch (err) {
      // Roll back every partial registration from this failed plugin
      this.clearOwnedSlots(id);
      const errMsg = formatErr(err);
      record.loaded = false;
      record.status = 'error';
      record.error = errMsg;
      record.loadTimeMs = Date.now() - startMs;
      this.pushDiagnostic(id, {
        level: 'error',
        stage: 'setup',
        message: errMsg,
      });
      throw err;
    }
  }

  /** Get validated effective configuration for a plugin. */
  getPluginConfigValues(pluginId: string): Readonly<Record<string, unknown>> {
    const rec = this.records.get(pluginId);
    return Object.freeze(structuredClone(rec?.configValues ?? {}));
  }

  /** Return whether a plugin registered any `onConfigChange` listeners. */
  hasConfigChangeListener(pluginId: string): boolean {
    return this.owned.configChangeListeners.some(item => item.pluginId === pluginId);
  }

  /**
   * Update in-memory configuration for a plugin and notify its `onConfigChange` listeners with error isolation.
   * Returns `true` if the plugin handled the update live via `onConfigChange`, `false` if caller should reload.
   */
  async updatePluginConfig(
    pluginId: string,
    nextValues: Record<string, unknown>,
    flags?: { hasGlobalConfig?: boolean; hasProjectConfig?: boolean },
  ): Promise<boolean> {
    const rec = this.records.get(pluginId);
    if (!rec) return false;
    const prev = Object.freeze(structuredClone(rec.configValues));
    const next = structuredClone(nextValues);
    rec.configValues = next;
    if (flags?.hasGlobalConfig !== undefined) rec.hasGlobalConfig = flags.hasGlobalConfig;
    if (flags?.hasProjectConfig !== undefined) rec.hasProjectConfig = flags.hasProjectConfig;

    const listeners = this.owned.configChangeListeners.filter(item => item.pluginId === pluginId);
    if (!listeners.length) return false;
    const frozenNext = Object.freeze(structuredClone(next));
    for (const item of listeners) {
      try {
        await item.value(frozenNext, prev);
      } catch (err) {
        this.pushDiagnostic(pluginId, {
          level: 'error',
          stage: 'config',
          message: `onConfigChange error: ${formatErr(err)}`,
        });
      }
    }
    return true;
  }

  private dispatchSnapshot<T>(hook: 'onEvent' | 'onState', listeners: OwnedEntry<(value: T) => unknown>[], value: T): void {
    for (const { pluginId, value: listener } of listeners) {
      const report = (error: unknown) => this.pushDiagnostic(pluginId, {
        level: 'error', stage: 'runtime', message: `${hook} error: ${formatErr(error)}`,
      });
      try {
        const result = listener(structuredClone(value));
        if (result instanceof Promise) void result.catch(report);
      } catch (error) {
        report(error);
      }
    }
  }

  emitEvent(event: RuntimeEvent & { runId?: string; seq?: number }): void {
    this.dispatchSnapshot('onEvent', this.owned.eventListeners, event);
  }

  emitState(state: JsonObject): void {
    this.dispatchSnapshot('onState', this.owned.stateListeners, state);
  }

  /** Notify every plugin `onModelSwitch` listener with per-plugin error isolation. */
  async notifyModelSwitch(ctx: ModelSwitchContext): Promise<void> {
    for (const item of this.owned.modelSwitchListeners) {
      try {
        await item.value(ctx);
      } catch (err) {
        this.pushDiagnostic(item.pluginId, {
          level: 'error',
          stage: 'runtime',
          message: `onModelSwitch error: ${formatErr(err)}`,
        });
      }
    }
  }

  buildModelFetch(defaultFetch: typeof globalThis.fetch, config: ClawConfig): typeof globalThis.fetch {
    let current = defaultFetch;
    for (const item of this.owned.modelFetchWrappers) {
      try {
        const next = item.value(current, config);
        if (typeof next !== 'function') {
          this.pushDiagnostic(item.pluginId, {
            level: 'error',
            stage: 'runtime',
            message: 'setModelFetch wrapper must return a fetch function',
          });
          continue;
        }
        current = next;
      } catch (err) {
        this.pushDiagnostic(item.pluginId, {
          level: 'error',
          stage: 'runtime',
          message: `setModelFetch error: ${formatErr(err)}`,
        });
      }
    }
    return current;
  }

  buildRunner(defaultRunner: Runner, adapter: ModelAdapter, config: ClawConfig): Runner {
    let current = defaultRunner;
    for (const item of this.owned.runnerWrappers) {
      current = item.value(current, adapter, config);
    }
    return current;
  }

  /** List all declarative UI contributions registered by active plugins. */
  listUiContributions(pluginId?: string): PluginUiContribution[] {
    const src = pluginId
      ? this.owned.uiContributions.filter(c => c.pluginId === pluginId)
      : this.owned.uiContributions;
    return src.map(c => structuredClone(c));
  }

  /** Build a rich, serializable `PluginDescriptor` for a single plugin id. */
  getDescriptor(pluginId: string): PluginDescriptor | undefined {
    const rec = this.records.get(pluginId);
    if (!rec) return undefined;

    const caps: PluginCapabilityInfo[] = this.owned.capabilities
      .filter(c => c.pluginId === pluginId)
      .map(c => ({
        name: c.capability.name,
        description: c.capability.description,
        ...(c.capability.bundle ? { bundle: c.capability.bundle } : {}),
        ...(c.capability.readOnly ? { readOnly: true } : {}),
        ...(c.immediate ? { immediate: true } : {}),
      }));

    const cmds = this.owned.commands
      .filter(c => c.pluginId === pluginId)
      .map(c => ({
        name: c.command.name,
        ...(c.command.aliases?.length ? { aliases: [...c.command.aliases] } : {}),
        description: c.command.description,
        ...(c.command.argHint ? { argHint: c.command.argHint } : {}),
        ...(c.command.group ? { group: c.command.group } : {}),
      }));

    const snapshotModes = this.owned.snapshotModes
      .filter(s => s.pluginId === pluginId)
      .map(s => s.mode);

    const hooks: PluginHookKind[] = [];
    if (this.owned.modelSwitchListeners.some(h => h.pluginId === pluginId)) hooks.push('modelSwitch');
    if (this.owned.eventListeners.some(h => h.pluginId === pluginId)) hooks.push('event');
    if (this.owned.stateListeners.some(h => h.pluginId === pluginId)) hooks.push('state');
    if (this.owned.runnerWrappers.some(h => h.pluginId === pluginId)) hooks.push('runner');
    if (this.owned.modelAdapters.some(h => h.pluginId === pluginId)) hooks.push('modelAdapter');
    if (this.owned.modelFetchWrappers.some(h => h.pluginId === pluginId)) hooks.push('modelFetch');
    if (this.owned.tuiHosts.some(h => h.pluginId === pluginId)) hooks.push('tuiHost');
    if (this.owned.configChangeListeners.some(h => h.pluginId === pluginId)) hooks.push('configChange');

    const uiContributions = this.listUiContributions(pluginId);

    return {
      id: rec.id,
      name: rec.name,
      source: rec.source,
      enabled: rec.enabled,
      entryPath: rec.entryPath,
      ...(rec.error ? { error: rec.error } : {}),
      ...(rec.version ? { version: rec.version } : {}),
      ...(rec.description ? { description: rec.description } : {}),
      ...(rec.author ? { author: rec.author } : {}),
      ...(rec.homepage ? { homepage: rec.homepage } : {}),
      ...(rec.tags?.length ? { tags: [...rec.tags] } : {}),
      loaded: rec.loaded,
      status: rec.status,
      ...(rec.loadTimeMs !== undefined ? { loadTimeMs: rec.loadTimeMs } : {}),
      hasConfigSchema: Boolean(rec.configSchema && rec.configSchema.fields.length > 0),
      ...(rec.configSchema ? { configSchema: structuredClone(rec.configSchema) } : {}),
      ...(rec.hasGlobalConfig !== undefined ? { hasGlobalConfig: rec.hasGlobalConfig } : {}),
      ...(rec.hasProjectConfig !== undefined ? { hasProjectConfig: rec.hasProjectConfig } : {}),
      tools: caps.map(c => c.name),
      capabilities: caps,
      commands: cmds,
      snapshotModes,
      hooks,
      uiContributions,
      diagnostics: rec.diagnostics.map(d => ({ ...d })),
    };
  }

  /** List descriptors for all tracked plugins in registration order. */
  listDescriptors(): PluginDescriptor[] {
    const out: PluginDescriptor[] = [];
    for (const id of this.records.keys()) {
      const desc = this.getDescriptor(id);
      if (desc) out.push(desc);
    }
    return out;
  }

  private async cleanupPlugin(pluginId: string): Promise<void> {
    const cleanup = this.cleanups.get(pluginId);
    if (!cleanup) return;
    this.cleanups.delete(pluginId);
    try {
      await cleanup();
    } catch (err) {
      this.pushDiagnostic(pluginId, {
        level: 'warn',
        stage: 'dispose',
        message: `cleanup error: ${formatErr(err)}`,
      });
    }
  }

  async dispose(): Promise<void> {
    for (const id of [...this.cleanups.keys()].reverse()) await this.cleanupPlugin(id);
  }

  /** Dispose active plugin cleanups and clear all registered extension slots before a hot-reload. */
  async reset(): Promise<void> {
    await this.dispose();
    this.records.clear();
    this.anonSeq = 0;
    this.clearOwnedSlots();
  }
}
