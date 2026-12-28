import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ClawConfig } from '../config/index.js';
import {
  normalizePluginConfigSchema,
  resolvePluginDirectoryEntry,
  type ResolvedPluginDirectoryEntry,
} from '../shared/plugin-entry.js';
import type {
  Capability,
  JsonObject,
  ModelAdapter,
  ModelConfig,
  Runner,
  RuntimeEvent,
  SnapshotAdapter,
} from '../core/types/index.js';
import { extractSchemaDefaults } from './plugin-config.js';
import type {
  ClawPluginAPI,
  ClawPluginCleanup,
  ModelSwitchContext,
  PluginApplyMetadata,
  PluginCapabilityInfo,
  PluginConfigChangeListener,
  PluginConfigSchema,
  PluginDiagnostic,
  PluginDescriptor,
  PluginHookKind,
  PluginManifest,
  PluginSlashCommand,
  PluginSourceKind,
  PluginUiActionContribution,
  PluginUiCardContribution,
  PluginUiContribution,
  PluginUiContributionInput,
  PluginUiSlot,
  PluginUiThemeContribution,
} from './plugin-types.js';
import type { ClawPlugin, CliTuiHost } from './types.js';

export { resolvePluginDirectoryEntry, normalizePluginConfigSchema, type ResolvedPluginDirectoryEntry };

const VALID_UI_SLOTS = new Set<PluginUiSlot>(['plugin-detail', 'extensions-header', 'workbench-badge']);
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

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

function isObjectRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function extractPluginManifest(plugin: ClawPlugin): Partial<PluginManifest> {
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

function normalizeUiCard(pluginId: string, card: Omit<PluginUiCardContribution, 'pluginId' | 'kind'>): PluginUiCardContribution {
  const id = typeof card.id === 'string' ? card.id.trim() : '';
  const title = typeof card.title === 'string' ? card.title.trim() : '';
  if (!id) throw new Error('UI card contribution requires a non-empty id');
  if (!title) throw new Error(`UI card "${id}" requires a non-empty title`);
  if (!VALID_UI_SLOTS.has(card.slot)) {
    throw new Error(`UI card "${id}" has unsupported slot "${String(card.slot)}"`);
  }
  const items = Array.isArray(card.items)
    ? card.items
        .filter(i => i && typeof i.label === 'string' && typeof i.value === 'string')
        .map(i => ({ label: i.label, value: i.value }))
    : undefined;
  return {
    id,
    pluginId,
    kind: 'card',
    slot: card.slot,
    title,
    ...(typeof card.description === 'string' && card.description.trim() ? { description: card.description.trim() } : {}),
    ...(typeof card.badge === 'string' && card.badge.trim() ? { badge: card.badge.trim() } : {}),
    ...(card.tone === 'default' || card.tone === 'success' || card.tone === 'warning' || card.tone === 'error'
      ? { tone: card.tone }
      : {}),
    ...(items?.length ? { items } : {}),
  };
}

function normalizeUiAction(pluginId: string, action: Omit<PluginUiActionContribution, 'pluginId' | 'kind'>): PluginUiActionContribution {
  const id = typeof action.id === 'string' ? action.id.trim() : '';
  const label = typeof action.label === 'string' ? action.label.trim() : '';
  const command = typeof action.command === 'string' ? action.command.trim().replace(/^\/+/, '') : '';
  if (!id) throw new Error('UI action contribution requires a non-empty id');
  if (!label) throw new Error(`UI action "${id}" requires a non-empty label`);
  if (!command) throw new Error(`UI action "${id}" requires a non-empty command`);
  if (!VALID_UI_SLOTS.has(action.slot)) {
    throw new Error(`UI action "${id}" has unsupported slot "${String(action.slot)}"`);
  }
  return {
    id,
    pluginId,
    kind: 'action',
    slot: action.slot,
    label,
    command,
    ...(typeof action.description === 'string' && action.description.trim() ? { description: action.description.trim() } : {}),
    ...(typeof action.defaultArgs === 'string' ? { defaultArgs: action.defaultArgs } : {}),
    ...(action.confirm === true ? { confirm: true } : {}),
  };
}

function normalizeUiTheme(pluginId: string, theme: Omit<PluginUiThemeContribution, 'pluginId' | 'kind'>): PluginUiThemeContribution {
  const id = typeof theme.id === 'string' ? theme.id.trim() : '';
  const label = typeof theme.label === 'string' ? theme.label.trim() : '';
  const accent = typeof theme.accent === 'string' ? theme.accent.trim() : '';
  if (!id) throw new Error('UI theme contribution requires a non-empty id');
  if (!label) throw new Error(`UI theme "${id}" requires a non-empty label`);
  if (!HEX_COLOR_RE.test(accent)) {
    throw new Error(`UI theme "${id}" accent must be a valid hex color (e.g. #0ea5e9)`);
  }
  return {
    id,
    pluginId,
    kind: 'theme',
    label,
    accent,
    ...(typeof theme.description === 'string' && theme.description.trim() ? { description: theme.description.trim() } : {}),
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

  private readonly ownedCapabilities: OwnedCapability[] = [];
  private readonly ownedCommands: OwnedCommand[] = [];
  private readonly ownedSnapshotModes: OwnedSnapshotMode[] = [];
  private readonly ownedModelSwitchListeners: Array<OwnedEntry<(ctx: ModelSwitchContext) => void | Promise<void>>> = [];
  private readonly ownedEventListeners: Array<OwnedEntry<(event: RuntimeEvent & { runId?: string }) => void>> = [];
  private readonly ownedStateListeners: Array<OwnedEntry<(state: JsonObject) => void>> = [];
  private readonly ownedConfigChangeListeners: Array<OwnedEntry<PluginConfigChangeListener>> = [];
  private readonly ownedModelAdapters: Array<OwnedEntry<(models: Record<string, ModelConfig>, config: ClawConfig) => ModelAdapter>> = [];
  private readonly ownedModelFetchWrappers: Array<OwnedEntry<(defaultFetch: typeof globalThis.fetch, config: ClawConfig) => typeof globalThis.fetch>> = [];
  private readonly ownedRunnerWrappers: Array<OwnedEntry<(defaultRunner: Runner, adapter: ModelAdapter, config: ClawConfig) => Runner>> = [];
  private readonly ownedTuiHosts: Array<OwnedEntry<CliTuiHost>> = [];
  private readonly ownedUiContributions: PluginUiContribution[] = [];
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
    for (const item of this.ownedCapabilities) {
      capMap.set(item.capability.name, item);
    }
    for (const item of capMap.values()) {
      this.capabilities.push(item.capability);
      if (item.immediate) this.immediateCapabilityNames.add(item.capability.name);
    }

    // Commands (case-insensitive override by normalized name)
    this.commands.length = 0;
    const cmdMap = new Map<string, PluginSlashCommand>();
    for (const item of this.ownedCommands) {
      cmdMap.set(item.command.name.toLowerCase(), item.command);
    }
    for (const cmd of cmdMap.values()) {
      this.commands.push(cmd);
    }

    // Snapshot modes
    this.snapshotModes.clear();
    for (const item of this.ownedSnapshotModes) {
      this.snapshotModes.set(item.mode, item.factory);
    }

    // Listeners (maintain public Set views for backwards compatibility)
    this.modelSwitchListeners.clear();
    for (const item of this.ownedModelSwitchListeners) this.modelSwitchListeners.add(item.value);

    this.eventListeners.clear();
    for (const item of this.ownedEventListeners) this.eventListeners.add(item.value);

    this.stateListeners.clear();
    for (const item of this.ownedStateListeners) this.stateListeners.add(item.value);

    // Last-wins singletons
    this.modelAdapterFactory = this.ownedModelAdapters.length
      ? this.ownedModelAdapters[this.ownedModelAdapters.length - 1]!.value
      : undefined;
    this.tuiHost = this.ownedTuiHosts.length
      ? this.ownedTuiHosts[this.ownedTuiHosts.length - 1]!.value
      : undefined;
  }

  private removeOwnedByPlugin(pluginId: string): void {
    const prune = <T extends { pluginId: string }>(arr: T[]): void => {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i]!.pluginId === pluginId) arr.splice(i, 1);
      }
    };
    prune(this.ownedCapabilities);
    prune(this.ownedCommands);
    prune(this.ownedSnapshotModes);
    prune(this.ownedModelSwitchListeners);
    prune(this.ownedEventListeners);
    prune(this.ownedStateListeners);
    prune(this.ownedConfigChangeListeners);
    prune(this.ownedModelAdapters);
    prune(this.ownedModelFetchWrappers);
    prune(this.ownedRunnerWrappers);
    prune(this.ownedTuiHosts);
    prune(this.ownedUiContributions);
    this.rebuildDerivedSlots();
  }

  private upsertUiContribution(contrib: PluginUiContribution): void {
    const idx = this.ownedUiContributions.findIndex(
      c => c.pluginId === contrib.pluginId && c.kind === contrib.kind && c.id === contrib.id,
    );
    if (idx >= 0) this.ownedUiContributions[idx] = contrib;
    else this.ownedUiContributions.push(contrib);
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
  createApi(config: ClawConfig, workspace: string, pluginId = 'anonymous'): ClawPluginAPI<CliTuiHost> {
    return {
      pluginId,
      config,
      workspace,
      getConfig: <T extends Record<string, unknown> = Record<string, unknown>>() => {
        const rec = this.records.get(pluginId);
        return Object.freeze(structuredClone(rec?.configValues ?? {})) as Readonly<T>;
      },
      onConfigChange: listener => {
        if (typeof listener !== 'function') throw new Error('onConfigChange expects a function');
        this.ownedConfigChangeListeners.push({ pluginId, value: listener });
      },
      addCapability: (capability, options) => {
        const immediate = options?.immediate === true;
        const idx = this.ownedCapabilities.findIndex(
          item => item.pluginId === pluginId && item.capability.name === capability.name,
        );
        if (idx >= 0) this.ownedCapabilities[idx] = { pluginId, capability, immediate };
        else this.ownedCapabilities.push({ pluginId, capability, immediate });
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
        const idx = this.ownedCommands.findIndex(
          item => item.pluginId === pluginId && item.command.name.toLowerCase() === cleanName.toLowerCase(),
        );
        if (idx >= 0) this.ownedCommands[idx] = { pluginId, command: normalized };
        else this.ownedCommands.push({ pluginId, command: normalized });
        this.rebuildDerivedSlots();
      },
      setModelAdapter: factory => {
        if (typeof factory !== 'function') throw new Error('setModelAdapter expects a factory function');
        this.ownedModelAdapters.push({ pluginId, value: factory });
        this.rebuildDerivedSlots();
      },
      setModelFetch: wrapper => {
        if (typeof wrapper !== 'function') throw new Error('setModelFetch expects a wrapper function');
        this.ownedModelFetchWrappers.push({ pluginId, value: wrapper });
      },
      setRunner: factory => {
        if (typeof factory !== 'function') throw new Error('setRunner expects a factory function');
        this.ownedRunnerWrappers.push({ pluginId, value: factory });
      },
      addSnapshotMode: (mode, factory) => {
        const cleanMode = mode.trim();
        if (!cleanMode) throw new Error('Snapshot mode name must not be empty');
        if (typeof factory !== 'function') throw new Error('addSnapshotMode expects a factory function');
        const idx = this.ownedSnapshotModes.findIndex(
          item => item.pluginId === pluginId && item.mode === cleanMode,
        );
        if (idx >= 0) this.ownedSnapshotModes[idx] = { pluginId, mode: cleanMode, factory };
        else this.ownedSnapshotModes.push({ pluginId, mode: cleanMode, factory });
        this.rebuildDerivedSlots();
      },
      onModelSwitch: listener => {
        if (typeof listener !== 'function') throw new Error('onModelSwitch expects a function');
        this.ownedModelSwitchListeners.push({ pluginId, value: listener });
        this.rebuildDerivedSlots();
      },
      onEvent: listener => {
        if (typeof listener !== 'function') throw new Error('onEvent expects a function');
        this.ownedEventListeners.push({ pluginId, value: listener });
        this.rebuildDerivedSlots();
      },
      onState: listener => {
        if (typeof listener !== 'function') throw new Error('onState expects a function');
        this.ownedStateListeners.push({ pluginId, value: listener });
        this.rebuildDerivedSlots();
      },
      setTuiHost: host => {
        if (typeof host !== 'function') throw new Error('setTuiHost expects a host function');
        this.ownedTuiHosts.push({ pluginId, value: host });
        this.rebuildDerivedSlots();
      },
      addUiCard: card => {
        this.upsertUiContribution(normalizeUiCard(pluginId, card));
      },
      addUiAction: action => {
        this.upsertUiContribution(normalizeUiAction(pluginId, action));
      },
      addUiTheme: theme => {
        this.upsertUiContribution(normalizeUiTheme(pluginId, theme));
      },
      contributeUi: contribution => {
        if (!contribution || typeof contribution !== 'object') {
          throw new Error('contributeUi expects a valid UI contribution object');
        }
        if (contribution.kind === 'card') {
          const { kind: _k, ...rest } = contribution;
          this.upsertUiContribution(normalizeUiCard(pluginId, rest));
        } else if (contribution.kind === 'action') {
          const { kind: _k, ...rest } = contribution;
          this.upsertUiContribution(normalizeUiAction(pluginId, rest));
        } else if (contribution.kind === 'theme') {
          const { kind: _k, ...rest } = contribution;
          this.upsertUiContribution(normalizeUiTheme(pluginId, rest));
        } else {
          throw new Error(`Unsupported UI contribution kind "${String((contribution as { kind?: unknown }).kind)}"`);
        }
      },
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
    this.removeOwnedByPlugin(id);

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
      this.removeOwnedByPlugin(id);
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
    return this.ownedConfigChangeListeners.some(item => item.pluginId === pluginId);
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

    const listeners = this.ownedConfigChangeListeners.filter(item => item.pluginId === pluginId);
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
    this.dispatchSnapshot('onEvent', this.ownedEventListeners, event);
  }

  emitState(state: JsonObject): void {
    this.dispatchSnapshot('onState', this.ownedStateListeners, state);
  }

  /** Notify every plugin `onModelSwitch` listener with per-plugin error isolation. */
  async notifyModelSwitch(ctx: ModelSwitchContext): Promise<void> {
    for (const item of this.ownedModelSwitchListeners) {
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
    for (const item of this.ownedModelFetchWrappers) {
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
    for (const item of this.ownedRunnerWrappers) {
      current = item.value(current, adapter, config);
    }
    return current;
  }

  /** List all declarative UI contributions registered by active plugins. */
  listUiContributions(pluginId?: string): PluginUiContribution[] {
    const src = pluginId
      ? this.ownedUiContributions.filter(c => c.pluginId === pluginId)
      : this.ownedUiContributions;
    return src.map(c => structuredClone(c));
  }

  /** Build a rich, serializable `PluginDescriptor` for a single plugin id. */
  getDescriptor(pluginId: string): PluginDescriptor | undefined {
    const rec = this.records.get(pluginId);
    if (!rec) return undefined;

    const caps: PluginCapabilityInfo[] = this.ownedCapabilities
      .filter(c => c.pluginId === pluginId)
      .map(c => ({
        name: c.capability.name,
        description: c.capability.description,
        ...(c.capability.bundle ? { bundle: c.capability.bundle } : {}),
        ...(c.capability.readOnly ? { readOnly: true } : {}),
        ...(c.immediate ? { immediate: true } : {}),
      }));

    const cmds = this.ownedCommands
      .filter(c => c.pluginId === pluginId)
      .map(c => ({
        name: c.command.name,
        ...(c.command.aliases?.length ? { aliases: [...c.command.aliases] } : {}),
        description: c.command.description,
        ...(c.command.argHint ? { argHint: c.command.argHint } : {}),
        ...(c.command.group ? { group: c.command.group } : {}),
      }));

    const snapshotModes = this.ownedSnapshotModes
      .filter(s => s.pluginId === pluginId)
      .map(s => s.mode);

    const hooks: PluginHookKind[] = [];
    if (this.ownedModelSwitchListeners.some(h => h.pluginId === pluginId)) hooks.push('modelSwitch');
    if (this.ownedEventListeners.some(h => h.pluginId === pluginId)) hooks.push('event');
    if (this.ownedStateListeners.some(h => h.pluginId === pluginId)) hooks.push('state');
    if (this.ownedRunnerWrappers.some(h => h.pluginId === pluginId)) hooks.push('runner');
    if (this.ownedModelAdapters.some(h => h.pluginId === pluginId)) hooks.push('modelAdapter');
    if (this.ownedModelFetchWrappers.some(h => h.pluginId === pluginId)) hooks.push('modelFetch');
    if (this.ownedTuiHosts.some(h => h.pluginId === pluginId)) hooks.push('tuiHost');
    if (this.ownedConfigChangeListeners.some(h => h.pluginId === pluginId)) hooks.push('configChange');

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
    this.ownedCapabilities.length = 0;
    this.ownedCommands.length = 0;
    this.ownedSnapshotModes.length = 0;
    this.ownedModelSwitchListeners.length = 0;
    this.ownedEventListeners.length = 0;
    this.ownedStateListeners.length = 0;
    this.ownedConfigChangeListeners.length = 0;
    this.ownedModelAdapters.length = 0;
    this.ownedModelFetchWrappers.length = 0;
    this.ownedRunnerWrappers.length = 0;
    this.ownedTuiHosts.length = 0;
    this.ownedUiContributions.length = 0;
    this.records.clear();
    this.anonSeq = 0;
    this.rebuildDerivedSlots();
  }
}

export interface LoadPluginOptions {
  /** Append a cache-busting query string to local file URLs so `/reload` picks up edited plugin files. */
  cacheBust?: boolean;
}

/** Merge directory `package.json` metadata with an imported plugin object without clobbering plugin-declared fields. */
function mergeDirectoryMeta(plugin: ClawPlugin, dirMeta?: ResolvedPluginDirectoryEntry): ClawPlugin {
  if (!dirMeta) return plugin;
  const hasMeta = Boolean(
    dirMeta.name || dirMeta.version || dirMeta.description || dirMeta.author
    || dirMeta.homepage || dirMeta.tags?.length || dirMeta.configSchema,
  );
  if (!hasMeta) return plugin;

  if (typeof plugin === 'function') {
    return {
      name: dirMeta.name ?? 'plugin',
      ...(dirMeta.version ? { version: dirMeta.version } : {}),
      ...(dirMeta.description ? { description: dirMeta.description } : {}),
      ...(dirMeta.author ? { author: dirMeta.author } : {}),
      ...(dirMeta.homepage ? { homepage: dirMeta.homepage } : {}),
      ...(dirMeta.tags ? { tags: dirMeta.tags } : {}),
      ...(dirMeta.configSchema ? { configSchema: dirMeta.configSchema } : {}),
      setup: plugin,
    };
  }
  const obj = plugin as unknown as Record<string, unknown>;
  const existingSchema = normalizePluginConfigSchema(obj.configSchema);
  return {
    ...(dirMeta.version ? { version: dirMeta.version } : {}),
    ...(dirMeta.description ? { description: dirMeta.description } : {}),
    ...(dirMeta.author ? { author: dirMeta.author } : {}),
    ...(dirMeta.homepage ? { homepage: dirMeta.homepage } : {}),
    ...(dirMeta.tags ? { tags: dirMeta.tags } : {}),
    ...(dirMeta.configSchema ? { configSchema: dirMeta.configSchema } : {}),
    ...plugin,
    name: (typeof obj.name === 'string' && obj.name.trim()) ? obj.name.trim() : (dirMeta.name ?? 'plugin'),
    ...(existingSchema ? { configSchema: existingSchema } : {}),
  };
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
  let dirMeta: ResolvedPluginDirectoryEntry | undefined;
  const localCandidate = resolve(baseDir, trimmed);
  if (isPathLike || existsSync(localCandidate)) {
    const st = await stat(localCandidate).catch(() => undefined);
    let entryFile = localCandidate;
    if (st?.isDirectory()) {
      const resolvedDir = await resolvePluginDirectoryEntry(localCandidate);
      if (!resolvedDir.entry) {
        throw new Error(`Plugin directory "${specifier}" has no entry file (expected package.json "clawminions.plugin"/"main" or index.{mjs,js,cjs,ts})`);
      }
      dirMeta = resolvedDir;
      entryFile = resolvedDir.entry;
    } else if (st?.isFile()) {
      // If loading a file inside a plugin directory that has a sibling package.json, read optional metadata
      const parentDir = resolve(entryFile, '..');
      const siblingPkg = resolve(parentDir, 'package.json');
      if (existsSync(siblingPkg)) {
        const resolvedParent = await resolvePluginDirectoryEntry(parentDir);
        if (resolvedParent.entry && resolve(resolvedParent.entry) === resolve(entryFile)) {
          dirMeta = resolvedParent;
        }
      }
    }
    const fileUrl = pathToFileURL(entryFile).href;
    target = options?.cacheBust
      ? `${fileUrl}?t=${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      : fileUrl;
  }
  const mod = await import(target) as {
    default?: unknown;
    plugin?: unknown;
    setup?: unknown;
    name?: unknown;
    manifest?: unknown;
  };
  const candidate = mod.default ?? mod.plugin ?? (typeof mod.setup === 'function' ? mod : undefined);
  let loaded: ClawPlugin;
  if (typeof candidate === 'function') {
    if (isObjectRecord(mod.manifest)) {
      loaded = {
        ...(mod.manifest as unknown as PluginManifest),
        name: typeof mod.manifest.name === 'string' && mod.manifest.name.trim()
          ? mod.manifest.name.trim()
          : (dirMeta?.name ?? basename(trimmed, extname(trimmed))),
        setup: candidate as ClawPlugin & ((...args: never[]) => unknown),
      } as ClawPlugin;
    } else {
      loaded = candidate as ClawPlugin;
    }
  } else if (candidate && typeof candidate === 'object' && typeof (candidate as { setup?: unknown }).setup === 'function') {
    loaded = isObjectRecord(mod.manifest)
      ? ({ ...(mod.manifest as unknown as Partial<PluginManifest>), ...(candidate as object) } as ClawPlugin)
      : (candidate as ClawPlugin);
  } else {
    throw new Error(`Plugin "${specifier}" must default-export a setup(api) function or { name, setup(api) } object`);
  }
  return mergeDirectoryMeta(loaded, dirMeta);
}
