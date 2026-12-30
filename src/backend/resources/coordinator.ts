import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNTIME_LIMITS, type Capability, type CompactConfig, type ModelAdapter, type ModelConfig, type SnapshotAdapter } from '../../core/types/index.js';
import { createAttachmentStore, type WorkspaceAttachmentStore } from '../../adapters/attachments/index.js';
import { ConcurrencyModelAdapter, normalizeModelProtocol, OpenAIAdapter } from '../../adapters/llm/index.js';
import { createSnapshotAdapter } from '../../adapters/snapshot/index.js';
import { createDiscoveryCapability, createOrgCapabilities } from '../../capabilities/org/index.js';
import { createWorkspaceCapabilities, type WorkspaceTrackerPort } from '../../capabilities/workspace/index.js';
import { connectMcpCapabilities, type McpServerConfig, type McpServerStatus } from '../../capabilities/mcp/index.js';
import { createSkillCapability, findSkill, formatSkillUserPrompt, isModelSkill, type DiscoveredSkill } from '../../capabilities/skills/index.js';
import {
  getGlobalClawDir,
  getProjectClawDir,
  loadCompact,
  loadLimitsFile,
  mergeLimitsConfigs,
  parseCompactConfig,
  readCompactFile,
  discoverModelProfiles,
  loadLimitsSettings,
  loadMergedLimits,
  loadMergedSettings,
  readSettingsLayers,
  readWorkspaceTrust,
  resourceFlags,
  setResourceFlag,
  settingsTargetDir,
  writeFileAtomic,
  saveLimitsPatch,
  LIMITS_UNSET_PATHS,
  saveSettingsPatch,
  type ClawConfig,
  type ClawLimitsConfig,
} from '../../config/index.js';
import {
  createPluginScaffold,
  loadPluginConfigPayload,
  loadPluginModule,
  normalizePluginConfigSchema,
  PluginRegistry,
  savePluginConfigLayer,
  type ClawPlugin,
  type CreatePluginScaffoldOptions,
  type CreatePluginScaffoldResult,
  type PluginConfigPayload,
  type PluginScope,
} from '../../plugins/index.js';
import type { ModelProfileInfo, ResourceStatusSummary } from '../contracts.js';
import { loadClawEnvironment, selectModelProfile, type DiscoveredEnvironment } from './environment.js';
import { buildProfileList as buildProfileListView } from './profiles-view.js';
import { buildModelHints } from './model-hints.js';
import { loadTrustedDotEnvFiles } from '../../config/index.js';
import { buildResourceStatus as buildResourceStatusView } from './status.js';
import type { SessionManager } from '../sessions/index.js';

type McpSession = Awaited<ReturnType<typeof connectMcpCapabilities>>;
const WORKSPACE_TRUST_REQUIRED = 'Project extensions require local workspace approval. Select the actual project directory and inspect clawminions trust --workspace <path>, then reload.';

export interface ResourceCoordinatorOptions {
  workspace: string;
  explicitConfigPath?: string;
  discoveredEnv?: DiscoveredEnvironment;
  config: ClawConfig;
  maxTokens?: number;
  snapshotMode?: string;
  pluginPaths: string[];
  inlinePlugins: ClawPlugin[];
  sessionManager: SessionManager;
  envWarnings?: string[];
}

/**
 * Owns configuration, plugins, MCP connections, skills, limits, and the global
 * `ConcurrencyModelAdapter` chain for a backend instance.
 */
export class ResourceCoordinator {
  private plugins = new PluginRegistry();
  get pluginRegistry(): PluginRegistry { return this.plugins; }
  private readonly extensionRefs = new Map<PluginRegistry | McpSession, number>();
  private readonly pendingDisposals = new Set<Promise<void>>();
  readonly defaultAdapter: OpenAIAdapter;
  readonly concurrencyAdapter: ConcurrencyModelAdapter;
  readonly attachmentStore: WorkspaceAttachmentStore;

  config: ClawConfig;
  discoveredEnv?: DiscoveredEnvironment;
  activeLimitsConfig: ClawLimitsConfig;
  modelConfigs: Record<string, ModelConfig>;
  currentSkills: DiscoveredSkill[];
  mcpSession?: McpSession;
  mcpStatuses: Array<McpServerStatus & { source: 'global' | 'project' | 'config'; enabled: boolean }> = [];
  private readonly workspace: string;
  private readonly explicitConfigPath?: string;
  private startupBudget?: ClawLimitsConfig;
  private readonly snapshotMode?: string;
  private readonly pluginPaths: string[];
  private readonly inlinePlugins: ClawPlugin[];
  private readonly sessionManager: SessionManager;
  private envWarnings: string[];
  private readonly resourceChangeListeners = new Set<(resources: ResourceStatusSummary) => void>();
  private readonly modelsChangeListeners = new Set<(models: Record<string, ModelConfig>) => void>();
  private mcpConnectController?: AbortController;
  private mcpConnectPromise?: Promise<void>;
  private mutations: Promise<void> = Promise.resolve();
  private shutdownPromise?: Promise<void>;
  private disposing = false;

  // Only external entry points enqueue. Within a mutation, call the private implementation directly.
  private serialize<Args extends unknown[], Result>(operation: (...args: Args) => Promise<Result>) {
    return (...args: Args): Promise<Result> => {
      if (this.shutdownPromise) return Promise.reject(new Error('Resource coordinator is closed'));
      const pending = this.mutations.then(() => operation(...args));
      this.mutations = pending.then(() => {}, () => {});
      return pending;
    };
  }

  constructor(options: ResourceCoordinatorOptions) {
    this.workspace = options.workspace;
    this.explicitConfigPath = options.explicitConfigPath;
    this.discoveredEnv = options.discoveredEnv;
    this.config = options.config;
    if (options.maxTokens !== undefined) this.startupBudget = { limits: { maxTokens: options.maxTokens } };
    this.activeLimitsConfig = this.resolveLimits(options.config);
    this.config.limits = this.activeLimitsConfig.limits;
    this.snapshotMode = options.snapshotMode;
    this.pluginPaths = options.pluginPaths;
    this.inlinePlugins = options.inlinePlugins;
    this.sessionManager = options.sessionManager;
    this.envWarnings = options.envWarnings ?? [];
    this.modelConfigs = options.config.models;
    this.currentSkills = options.discoveredEnv?.skills ?? [];
    this.attachmentStore = createAttachmentStore(this.workspace);

    this.defaultAdapter = new OpenAIAdapter(this.modelConfigs, this.resolveInnerAdapterOptions());
    this.concurrencyAdapter = new ConcurrencyModelAdapter(this.defaultAdapter, {
      maxConcurrent: this.activeLimitsConfig.limits?.maxConcurrent ?? DEFAULT_RUNTIME_LIMITS.maxConcurrent,
      cooldownMaxMs: this.activeLimitsConfig.maxRetryDelayMs ?? 30_000,
      resolveProviderKey: alias => this.resolveProviderKey(alias),
    });
  }

  get liveAdapter(): ModelAdapter {
    return this.concurrencyAdapter;
  }

  get hasCustomModelAdapter(): boolean {
    return Boolean(this.pluginRegistry.modelAdapterFactory);
  }

  onResourcesChange(listener: (resources: ResourceStatusSummary) => void): () => void {
    if (this.shutdownPromise) return () => {};
    this.resourceChangeListeners.add(listener);
    return () => { this.resourceChangeListeners.delete(listener); };
  }

  onModelsChange(listener: (models: Record<string, ModelConfig>) => void): () => void {
    if (this.shutdownPromise) return () => {};
    this.modelsChangeListeners.add(listener);
    return () => { this.modelsChangeListeners.delete(listener); };
  }

  notifyResourcesChange(): void {
    if (!this.resourceChangeListeners.size) return;
    const summary = this.buildResourceStatus();
    for (const listener of this.resourceChangeListeners) {
      try { listener(summary); } catch { /* isolate listener errors */ }
    }
  }

  private notifyModelsChange(): void {
    for (const listener of this.modelsChangeListeners) {
      try { listener(this.modelConfigs); } catch { /* isolate listener errors */ }
    }
  }

  resolveInnerAdapterOptions() {
    return {
      // ConcurrencyModelAdapter owns global FIFO queueing and per-provider 429 cooldown gating.
      maxConcurrent: 0,
      maxRetries: this.activeLimitsConfig.maxRetries,
      retryBaseDelayMs: this.activeLimitsConfig.retryBaseDelayMs,
      maxRetryDelayMs: this.activeLimitsConfig.maxRetryDelayMs,
      requestTimeoutMs: this.activeLimitsConfig.requestTimeoutMs,
      streamIdleTimeoutMs: this.activeLimitsConfig.streamIdleTimeoutMs,
    };
  }

  resolveProviderKey(alias: string): string {
    const cfg = this.modelConfigs[alias];
    if (!cfg) return alias;
    return `${normalizeModelProtocol(cfg.protocol)}|${(cfg.baseUrl ?? '').trim().replace(/\/+$/, '')}`;
  }

  private syncAdapterChain(): void {
    this.defaultAdapter.setModels(this.modelConfigs, {
      ...this.resolveInnerAdapterOptions(),
      fetch: this.pluginRegistry.buildModelFetch(globalThis.fetch, this.config),
    });
    const nextInner: ModelAdapter = this.pluginRegistry.modelAdapterFactory
      ? this.pluginRegistry.modelAdapterFactory(this.modelConfigs, this.config)
      : this.defaultAdapter;
    this.concurrencyAdapter.setInner(nextInner);
    this.concurrencyAdapter.setMaxConcurrent(this.activeLimitsConfig.limits?.maxConcurrent ?? DEFAULT_RUNTIME_LIMITS.maxConcurrent);
  }

  /** Single source of truth for syncing limits across config, adapter queue, and all live sessions. */
  private applyLimitsPatch = (patch: ClawLimitsConfig): void => {
    // Already queued plugin callbacks may still use setLimits while shutdown drains them.
    if (this.disposing) throw new Error('Resource coordinator is closed');
    this.replaceLimits(mergeLimitsConfigs([this.activeLimitsConfig, patch]));
  };

  // Reloading unrelated resources must not remove an explicit --max-tokens cap.
  private resolveLimits(base: ClawLimitsConfig): ClawLimitsConfig {
    return mergeLimitsConfigs([base, this.startupBudget]);
  }

  private replaceLimits(limits: ClawLimitsConfig): void {
    for (const key of Object.keys(this.activeLimitsConfig)) {
      if (!Object.hasOwn(limits, key)) Reflect.deleteProperty(this.config, key);
    }
    this.activeLimitsConfig = limits;
    Object.assign(this.config, limits);
    this.defaultAdapter.setModels(this.modelConfigs, this.resolveInnerAdapterOptions());
    this.concurrencyAdapter.setMaxConcurrent(this.activeLimitsConfig.limits?.maxConcurrent ?? DEFAULT_RUNTIME_LIMITS.maxConcurrent);
    for (const s of this.sessionManager.values()) {
      s.runner.setMaxSteps(limits.maxSteps ?? 0);
      s.runner.setMaxStalledSteps(limits.maxStalledSteps);
      s.runtime.updateConfig({ limits: this.activeLimitsConfig.limits });
    }
  }

  private getPluginConfigDirs(): { globalDir?: string; projectDir?: string } {
    if (this.discoveredEnv) {
      return {
        globalDir: this.discoveredEnv.globalDir,
        projectDir: this.discoveredEnv.projectDir,
      };
    }
    return {
      globalDir: getGlobalClawDir(),
      projectDir: getProjectClawDir(this.workspace),
    };
  }

  private resolveLoadedSchema(
    plugin: ClawPlugin,
    fallbackSchema?: import('../../plugins/index.js').PluginConfigSchema,
  ): import('../../plugins/index.js').PluginConfigSchema | undefined {
    if (typeof plugin !== 'function' && plugin && typeof plugin === 'object') {
      const declared = normalizePluginConfigSchema((plugin as unknown as Record<string, unknown>).configSchema);
      if (declared) return declared;
    }
    return fallbackSchema;
  }

  private async loadActivePlugins(cacheBust = false): Promise<void> {
    const next = new PluginRegistry();
    try {
      await this.populatePlugins(next, cacheBust);
    } catch (error) {
      await next.dispose();
      throw error;
    }
    const previous = this.plugins;
    this.plugins = next;
    await this.disposeUnused(previous);
  }

  private async populatePlugins(registry: PluginRegistry, cacheBust: boolean): Promise<void> {
    const dirs = this.getPluginConfigDirs();
    const { trusted } = await readWorkspaceTrust(this.workspace);

    if (this.discoveredEnv) {
      for (const plug of this.discoveredEnv.plugins) {
        const blockedByTrust = plug.source === 'project' && (!trusted || plug.requiresWorkspaceTrust);
        if (!plug.enabled || blockedByTrust) {
          const cfgInfo = await loadPluginConfigPayload({
            pluginId: plug.id,
            schema: plug.configSchema,
            ...dirs,
          });
          registry.recordPluginState({
            id: plug.id,
            name: plug.name,
            source: plug.source,
            enabled: false,
            entryPath: plug.entryPath,
            version: plug.version,
            description: plug.description,
            author: plug.author,
            homepage: plug.homepage,
            tags: plug.tags,
            configSchema: plug.configSchema,
            pluginConfig: cfgInfo.payload.effective,
            hasGlobalConfig: cfgInfo.hasGlobalConfig,
            hasProjectConfig: cfgInfo.hasProjectConfig,
            status: 'disabled',
            ...(blockedByTrust ? { diagnostics: [{ level: 'warn' as const, stage: 'config' as const, message: WORKSPACE_TRUST_REQUIRED }] } : {}),
          });
          continue;
        }
        try {
          const mod = await loadPluginModule(plug.entryPath, this.workspace, { cacheBust });
          const effectiveSchema = this.resolveLoadedSchema(mod, plug.configSchema);
          const cfgInfo = await loadPluginConfigPayload({
            pluginId: plug.id,
            schema: effectiveSchema,
            ...dirs,
          });
          if (cfgInfo.warnings.length) {
            registry.recordPluginState({
              id: plug.id,
              name: plug.name,
              source: plug.source,
              enabled: true,
              entryPath: plug.entryPath,
              configSchema: effectiveSchema,
              diagnostics: cfgInfo.warnings.map(message => ({
                level: 'warn',
                stage: 'config',
                message,
              })),
            });
          }
          await registry.apply(mod, this.config, this.workspace, {
            id: plug.id,
            name: plug.name,
            source: plug.source,
            enabled: true,
            entryPath: plug.entryPath,
            version: plug.version,
            description: plug.description,
            author: plug.author,
            homepage: plug.homepage,
            tags: plug.tags,
            configSchema: effectiveSchema,
            pluginConfig: cfgInfo.payload.effective,
            hasGlobalConfig: cfgInfo.hasGlobalConfig,
            hasProjectConfig: cfgInfo.hasProjectConfig,
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          registry.recordPluginState({
            id: plug.id,
            name: plug.name,
            source: plug.source,
            enabled: true,
            entryPath: plug.entryPath,
            version: plug.version,
            description: plug.description,
            author: plug.author,
            homepage: plug.homepage,
            tags: plug.tags,
            configSchema: plug.configSchema,
            status: 'error',
            error: errMsg,
          });
        }
      }
    }

    const explicitSpecs: Array<{ spec: string; source: 'config' | 'cli'; baseDir: string }> = [
      ...(this.config.plugins ?? []).map(spec => ({ spec, source: 'config' as const, baseDir: this.workspace })),
      ...this.pluginPaths.map(spec => ({ spec, source: 'cli' as const, baseDir: process.cwd() })),
    ];
    for (const { spec, source, baseDir } of explicitSpecs) {
      const mod = await loadPluginModule(spec, baseDir, { cacheBust });
      const pluginId = (typeof mod !== 'function' && mod && typeof mod === 'object' && typeof mod.id === 'string' && mod.id.trim())
        ? mod.id.trim()
        : (typeof mod !== 'function' && mod && typeof mod === 'object' && typeof mod.name === 'string' && mod.name.trim())
          ? mod.name.trim()
          : spec;
      const effectiveSchema = this.resolveLoadedSchema(mod);
      const cfgInfo = await loadPluginConfigPayload({
        pluginId,
        schema: effectiveSchema,
        ...dirs,
      }).catch(() => undefined);
      await registry.apply(mod, this.config, this.workspace, {
        id: pluginId,
        name: (typeof mod !== 'function' && mod?.name) ? mod.name : spec,
        source,
        enabled: true,
        entryPath: resolve(baseDir, spec),
        configSchema: effectiveSchema,
        ...(cfgInfo ? {
          pluginConfig: cfgInfo.payload.effective,
          hasGlobalConfig: cfgInfo.hasGlobalConfig,
          hasProjectConfig: cfgInfo.hasProjectConfig,
        } : {}),
      });
    }

    for (let i = 0; i < this.inlinePlugins.length; i++) {
      const inlinePlugin = this.inlinePlugins[i]!;
      const pluginId = (typeof inlinePlugin !== 'function' && inlinePlugin && typeof inlinePlugin === 'object' && typeof inlinePlugin.id === 'string' && inlinePlugin.id.trim())
        ? inlinePlugin.id.trim()
        : (typeof inlinePlugin !== 'function' && inlinePlugin && typeof inlinePlugin === 'object' && typeof inlinePlugin.name === 'string' && inlinePlugin.name.trim())
          ? inlinePlugin.name.trim()
          : `inline-${i + 1}`;
      const effectiveSchema = this.resolveLoadedSchema(inlinePlugin);
      const cfgInfo = await loadPluginConfigPayload({
        pluginId,
        schema: effectiveSchema,
        ...dirs,
      }).catch(() => undefined);
      await registry.apply(inlinePlugin, this.config, this.workspace, {
        id: pluginId,
        source: 'inline',
        enabled: true,
        entryPath: `<inline:${pluginId}>`,
        configSchema: effectiveSchema,
        ...(cfgInfo ? {
          pluginConfig: cfgInfo.payload.effective,
          hasGlobalConfig: cfgInfo.hasGlobalConfig,
          hasProjectConfig: cfgInfo.hasProjectConfig,
        } : {}),
      });
    }
  }
  private async notifyActiveProfileToPlugins(): Promise<void> {
    const profile = this.discoveredEnv?.activeProfile;
    if (!profile) return;
    await this.pluginRegistry.notifyModelSwitch({
      profile: {
        id: profile.id,
        name: profile.name,
        description: profile.description,
        source: profile.source,
        filePath: profile.filePath,
        defaultModel: profile.defaultModel,
        models: profile.models,
        meta: profile.meta,
      },
      workspace: this.workspace,
      getLimits: () => structuredClone(this.activeLimitsConfig),
      setLimits: this.applyLimitsPatch,
      loadLimitsFile,
    });
  }

  initialize = this.serialize(async (): Promise<void> => {
    await this.loadActivePlugins(false);
    await this.notifyActiveProfileToPlugins();
    this.syncAdapterChain();
  });

  connectMcpAtStartup = this.serialize(async (deferMcp: boolean): Promise<void> => {
    if (deferMcp && !this.explicitConfigPath) {
      this.seedPendingMcpStatuses();
      this.mcpConnectPromise = this.connectActiveMcp()
        .then(() => { if (!this.shutdownPromise) this.notifyResourcesChange(); })
        .catch(() => {});
    } else {
      await this.connectActiveMcp();
    }
  });

  private buildInitialGrants(capabilities: Capability[], plugins: PluginRegistry, mcp?: McpSession) {
    return capabilities.map(({ name, bundle }) => ({
      name,
      delegable: true as const,
      ...(bundle
        && !mcp?.immediateNames.has(name)
        && !plugins.immediateCapabilityNames.has(name)
        ? { deferred: true as const }
        : {}),
    }));
  }

  private resolveSnapshotFactory(plugins: PluginRegistry) {
    const mode = this.snapshotMode ?? this.activeLimitsConfig.snapshot ?? this.config.snapshot ?? 'noop';
    if (mode === 'noop') return undefined;
    const factory = plugins.snapshotModes.get(mode);
    if (factory) return factory;
    if (mode !== 'git-shadow') {
      throw new Error(`--snapshot must be noop, git-shadow, or a plugin-registered snapshot mode (got "${mode}")`);
    }
    return (workspace: string, config: ClawConfig) => createSnapshotAdapter(workspace, mode, {
      maxSnapshots: this.activeLimitsConfig.snapshotMaxCount ?? config.snapshotMaxCount,
      exclude: this.activeLimitsConfig.snapshotExclude ?? config.snapshotExclude,
    });
  }

  validateInitialSnapshot(): void {
    this.resolveSnapshotFactory(this.pluginRegistry);
  }

  private seedPendingMcpStatuses(): void {
    if (!this.discoveredEnv) return;
    this.mcpStatuses = this.discoveredEnv.mcpServers.map(entry => ({
      name: entry.name,
      connected: false,
      toolCount: 0,
      bundle: entry.config.bundle?.trim() || entry.name,
      ...(entry.config.description ? { description: entry.config.description } : {}),
      source: entry.source,
      enabled: entry.enabled,
      ...(entry.requiresWorkspaceTrust ? { error: WORKSPACE_TRUST_REQUIRED } : {}),
    }));
  }

  private async connectActiveMcp(): Promise<void> {
    if (this.shutdownPromise) return;
    this.mcpConnectController?.abort();
    this.mcpConnectController = new AbortController();
    const { signal } = this.mcpConnectController;
    const prevSession = this.mcpSession;
    if (this.explicitConfigPath) {
      if (this.config.mcpServers && Object.keys(this.config.mcpServers).length) {
        const next = await connectMcpCapabilities(this.config.mcpServers, { workspace: this.workspace, signal });
        if (signal.aborted) { await next.close().catch(() => {}); return; }
        this.mcpSession = next;
        this.mcpStatuses = this.mcpSession.statuses.map(s => ({ ...s, source: 'config' as const, enabled: true }));
      } else {
        this.mcpStatuses = [];
      }
    } else if (this.discoveredEnv) {
      const { trusted } = await readWorkspaceTrust(this.workspace);
      const allServersMap: Record<string, McpServerConfig> = {};
      for (const entry of this.discoveredEnv.mcpServers) {
        allServersMap[entry.name] = {
          ...entry.config, enabled: entry.enabled && (entry.source !== 'project' || trusted),
        };
      }
      if (Object.keys(allServersMap).length) {
        const next = await connectMcpCapabilities(allServersMap, { workspace: this.workspace, tolerant: true, signal });
        if (signal.aborted) { await next.close().catch(() => {}); return; }
        this.mcpSession = next;
        this.mcpStatuses = this.mcpSession.statuses.map(stItem => {
          const meta = this.discoveredEnv!.mcpServers.find(e => e.name === stItem.name);
          return {
            ...stItem,
            source: meta?.source ?? 'global',
            enabled: allServersMap[stItem.name]!.enabled !== false,
            ...(meta?.source === 'project' && (!trusted || meta.requiresWorkspaceTrust)
              ? { error: WORKSPACE_TRUST_REQUIRED } : {}),
          };
        });
      } else {
        this.mcpStatuses = [];
      }
    } else {
      this.mcpStatuses = [];
    }
    if (prevSession) {
      if (this.mcpSession === prevSession) this.mcpSession = undefined;
      await this.disposeUnused(prevSession);
    }
  }

  // The registry and MCP connection rotate independently. Capture both before
  // the first session-init await, including while a cold resume reads its ledger.
  acquireExtensions() {
    if (this.shutdownPromise) throw new Error('Resource coordinator is closed');
    const pluginRegistry = this.plugins;
    const snapshotAdapter = this.resolveSnapshotFactory(pluginRegistry)?.(this.workspace, this.config);
    const mcp = this.mcpSession;
    const held = new Set<PluginRegistry | McpSession>([pluginRegistry]);
    if (mcp) held.add(mcp);
    for (const ref of held) this.extensionRefs.set(ref, (this.extensionRefs.get(ref) ?? 0) + 1);
    return {
      pluginRegistry,
      buildTools: (tracker: WorkspaceTrackerPort) => {
        const capabilities = this.buildCapabilitiesList(tracker, pluginRegistry, mcp, snapshotAdapter);
        return { capabilities, initialGrants: this.buildInitialGrants(capabilities, pluginRegistry, mcp) };
      },
      release: () => {
        for (const ref of held) {
          const count = this.extensionRefs.get(ref)! - 1;
          if (count) this.extensionRefs.set(ref, count);
          else {
            this.extensionRefs.delete(ref);
            if (ref !== this.plugins && ref !== this.mcpSession) void this.disposeUnused(ref);
          }
        }
        held.clear();
      },
    };
  }

  private disposeUnused(ref: PluginRegistry | McpSession): Promise<void> | undefined {
    if (this.extensionRefs.has(ref)) return;
    const pending = ('close' in ref ? ref.close() : ref.dispose()).catch(() => {});
    this.pendingDisposals.add(pending);
    void pending.then(() => this.pendingDisposals.delete(pending));
    return pending;
  }

  private buildCapabilitiesList(
    workspaceTracker: WorkspaceTrackerPort, plugins: PluginRegistry, mcp?: McpSession, snapshotAdapter?: SnapshotAdapter,
  ): Capability[] {
    const hasModelSkills = this.currentSkills.some(isModelSkill);
    const baseCapabilities: Capability[] = [
      ...createWorkspaceCapabilities({
        maxOutputChars: this.activeLimitsConfig.maxOutputChars ?? this.config.maxOutputChars,
        commandTimeoutMs: this.activeLimitsConfig.commandTimeoutMs ?? this.config.commandTimeoutMs,
        tracker: workspaceTracker,
        attachments: this.attachmentStore,
      }),
      ...createOrgCapabilities(snapshotAdapter, {
        tracker: workspaceTracker,
        commandTimeoutMs: this.activeLimitsConfig.commandTimeoutMs ?? this.config.commandTimeoutMs,
        attachments: this.attachmentStore,
      }),
      ...(hasModelSkills ? [createSkillCapability(() => this.currentSkills)] : []),
      ...(mcp?.capabilities ?? []),
      ...plugins.capabilities,
    ];
    return baseCapabilities.some(c => Boolean(c.bundle))
      ? [...baseCapabilities, createDiscoveryCapability()]
      : baseCapabilities;
  }

  getPromptSkillCatalog = (): Array<{ name: string; description: string }> =>
    this.currentSkills
      .filter(isModelSkill)
      .map(s => ({ name: s.name, description: s.description }));

  buildProfileList(): ModelProfileInfo[] {
    return buildProfileListView({
      discoveredEnv: this.discoveredEnv,
      modelConfigs: this.modelConfigs,
      explicitConfigPath: this.explicitConfigPath,
      config: this.config,
    });
  }

  buildResourceStatus(): ResourceStatusSummary {
    const status = buildResourceStatusView({
      discoveredEnv: this.discoveredEnv,
      explicitConfigPath: this.explicitConfigPath,
      pluginDescriptors: this.pluginRegistry.listDescriptors(),
      mcpStatuses: this.mcpStatuses,
      currentSkills: this.currentSkills,
    });
    status.warnings = [...status.warnings, ...this.envWarnings];
    return status;
  }

  async getModelSettings() {
    if (!this.discoveredEnv) throw new Error('Model settings require directory configuration mode');
    const { globalDir } = this.discoveredEnv;
    const { global, project, ...files } = await readSettingsLayers(this.discoveredEnv);
    const { profiles } = await discoverModelProfiles({ globalDir });
    return { ...files, global: global.activeModelProfile, project: project.activeModelProfile, globalIds: profiles.map(p => p.id) };
  }

  switchModelProfile = this.serialize(async (profileId: string, options?: { syncAllModels?: boolean; scope?: PluginScope | 'inherit' }): Promise<ModelProfileInfo> => {
    const env = this.discoveredEnv;
    if (!env) throw new Error('Cannot switch model profiles when running with explicit --config');
    const requested = env.profiles.find(p => p.id.toLowerCase() === profileId.toLowerCase());
    const scope = options?.scope;
    const inherit = scope === 'inherit';
    if (!inherit && !requested) {
      throw new Error(`Unknown model profile "${profileId}". Available: ${env.profiles.map(p => p.id).join(', ')}`);
    }
    const dir = scope ? settingsTargetDir(env, inherit ? 'project' : scope)
      : requested?.source === 'project' ? env.projectDir : env.activeProfileTargetDir;
    if (dir === env.globalDir && requested?.source === 'project' && !(await this.getModelSettings()).globalIds.includes(requested.id)) {
      throw new Error('Cannot select a project-only model profile globally');
    }
    await saveSettingsPatch(dir, { activeModelProfile: inherit ? undefined : requested?.id });
    const { settings, activeProfileTargetDir } = await loadMergedSettings(env);
    env.settings = settings;
    env.activeProfileTargetDir = activeProfileTargetDir;
    const target = selectModelProfile(env.profiles, settings.activeModelProfile);
    if (!target) throw new Error('No model profiles available');
    if (scope === 'global' && activeProfileTargetDir === env.projectDir && env.activeProfile === target) {
      return this.buildProfileList().find(p => p.active)!;
    }
    env.activeProfile = target;
    this.config.defaultModel = target.defaultModel;
    this.modelConfigs = structuredClone(target.models);
    this.config.models = this.modelConfigs;
    await this.notifyActiveProfileToPlugins();
    this.syncAdapterChain();
    const nextModelHints = buildModelHints(this.modelConfigs) ?? {};
    const validModels = Object.keys(this.modelConfigs);
    for (const s of this.sessionManager.values()) {
      s.telemetry.setPrices(this.modelConfigs);
      s.runtime.updateConfig({
        defaultModel: this.config.defaultModel,
        validModels,
        modelHints: nextModelHints,
        limits: this.activeLimitsConfig.limits,
        ...(options?.syncAllModels ? { syncAllModels: true } : {}),
      });
    }
    this.notifyModelsChange();
    return this.buildProfileList().find(p => p.id === target.id)!;
  });

  async getCompactConfig(): Promise<{ global: Required<CompactConfig>; project: CompactConfig; globalFile: string; projectFile: string }> {
    if (!this.discoveredEnv) throw new Error('Compact settings require directory configuration mode');
    const { globalDir, projectDir } = this.discoveredEnv;
    const projectFile = join(projectDir, 'compact.json');
    return {
      global: await loadCompact(globalDir, globalDir),
      globalFile: join(globalDir, 'compact.json'),
      project: projectDir === globalDir ? {} : await readCompactFile(projectFile),
      projectFile,
    };
  }

  updateCompactConfig = this.serialize(async (scope: 'global' | 'project', value: CompactConfig): Promise<Required<CompactConfig>> => {
    if (!this.discoveredEnv || (scope !== 'global' && scope !== 'project')) {
      throw new Error('Invalid compact configuration scope');
    }
    const { globalDir, projectDir } = this.discoveredEnv;
    const file = join(settingsTargetDir(this.discoveredEnv, scope), 'compact.json');
    const layer = parseCompactConfig(value);
    if (scope === 'project' && !Object.keys(layer).length) await rm(file, { force: true });
    else await writeFileAtomic(file, `${JSON.stringify(layer, null, 2)}\n`);
    this.config.compact = this.discoveredEnv.compact = await loadCompact(globalDir, projectDir);
    for (const s of this.sessionManager.values()) s.runner.setCompactConfig(this.config.compact);
    return structuredClone(this.discoveredEnv.compact);
  });

  async getLimitsSettings() {
    if (!this.discoveredEnv) throw new Error('Limits settings require directory configuration mode');
    return loadLimitsSettings(this.discoveredEnv);
  }

  updateLimitsConfig = this.serialize(async (patch: ClawLimitsConfig, opts?: { persist?: boolean; scope?: PluginScope; reset?: boolean; unset?: string[] }): Promise<ClawLimitsConfig> => {
    const unset = opts?.unset ?? [];
    if (!Array.isArray(unset) || unset.some(path => typeof path !== 'string' || !LIMITS_UNSET_PATHS.has(path))) {
      throw new Error('Invalid limits unset paths');
    }
    if (unset.length && (!opts?.persist || !opts.scope || (opts.scope !== 'global' && opts.scope !== 'project'))) {
      throw new Error('Limits fields can be unset only for a persisted scoped update');
    }
    if (opts?.persist && opts.scope) {
      const env = this.discoveredEnv;
      if (!env) throw new Error('Limits settings require directory configuration mode');
      const file = join(settingsTargetDir(env, opts.scope), 'limits.json');
      await saveLimitsPatch(file, patch, opts.reset, unset);
      const { limitsConfig, targetFile } = await loadMergedLimits(env);
      env.limitsConfig = limitsConfig;
      env.limitsTargetFile = targetFile;
      if (opts.reset || patch.limits?.maxTokens !== undefined || unset.includes('limits.maxTokens')) {
        this.startupBudget = undefined;
      }
      this.replaceLimits(this.resolveLimits(limitsConfig));
    } else {
      // /budget save persists the in-memory session, unlike a scoped layer patch.
      this.applyLimitsPatch(patch);
      if (opts?.persist && this.discoveredEnv) {
        await saveLimitsPatch(this.discoveredEnv.limitsTargetFile, this.activeLimitsConfig);
        this.startupBudget = undefined;
      }
    }
    return structuredClone(this.activeLimitsConfig);
  });

  async getResourceSettings() {
    if (!this.discoveredEnv) throw new Error('Resource settings require directory configuration mode');
    const { global, project, ...files } = await readSettingsLayers(this.discoveredEnv);
    return { ...files, global: resourceFlags(global), project: resourceFlags(project) };
  }

  toggleResource = this.serialize(async (kind: 'plugin' | 'mcp' | 'skill', id: string, explicitEnabled?: boolean, scope?: PluginScope | 'inherit'): Promise<boolean> => {
    if (!this.discoveredEnv) throw new Error('Resource toggles require directory configuration mode');
    const skill = kind === 'skill' ? findSkill(this.currentSkills, id) : undefined;
    const { settings, enabled: nextEnabled } = await setResourceFlag(this.discoveredEnv, kind, skill?.name ?? id, explicitEnabled, scope);
    this.discoveredEnv.settings = settings;

    if (kind === 'skill') {
      if (skill) skill.enabled = nextEnabled;
      const nextSkillCatalog = this.getPromptSkillCatalog();
      for (const s of this.sessionManager.values()) {
        s.runtime.updateConfig({ availableSkills: nextSkillCatalog });
      }
    } else if (kind === 'mcp') {
      for (const m of this.discoveredEnv.mcpServers) {
        if (m.name === id) m.enabled = nextEnabled;
      }
      await this.connectActiveMcp();
    } else {
      for (const p of this.discoveredEnv.plugins) {
        if (p.id === id) p.enabled = nextEnabled;
      }
      await this.loadActivePlugins(true);
      this.syncAdapterChain();
    }
    this.notifyResourcesChange();
    return nextEnabled;
  });

  async getPluginConfig(pluginId: string): Promise<PluginConfigPayload> {
    const cleanId = pluginId.trim();
    if (!cleanId) throw new Error('Plugin id must not be empty');
    const descriptor = this.pluginRegistry.getDescriptor(cleanId);
    const discovered = this.discoveredEnv?.plugins.find(p => p.id === cleanId);
    if (!descriptor && !discovered) {
      throw new Error(`Unknown plugin "${cleanId}"`);
    }
    const schema = descriptor?.configSchema ?? discovered?.configSchema;
    const { payload } = await loadPluginConfigPayload({
      pluginId: cleanId,
      schema,
      ...this.getPluginConfigDirs(),
    });
    return payload;
  }

  updatePluginConfig = this.serialize(async (
    pluginId: string,
    scope: PluginScope,
    values: Record<string, unknown>,
    options?: { reset?: boolean },
  ): Promise<{ config: PluginConfigPayload; resources: ResourceStatusSummary }> => {
    const cleanId = pluginId.trim();
    if (!cleanId) throw new Error('Plugin id must not be empty');
    const descriptor = this.pluginRegistry.getDescriptor(cleanId);
    const discovered = this.discoveredEnv?.plugins.find(p => p.id === cleanId);
    if (!descriptor && !discovered) {
      throw new Error(`Unknown plugin "${cleanId}"`);
    }
    const schema = descriptor?.configSchema ?? discovered?.configSchema;
    const saved = await savePluginConfigLayer({
      pluginId: cleanId,
      scope,
      values,
      schema,
      reset: options?.reset,
      ...this.getPluginConfigDirs(),
    });

    if (descriptor?.loaded) {
      const handledLive = await this.pluginRegistry.updatePluginConfig(cleanId, saved.payload.effective, {
        hasGlobalConfig: saved.hasGlobalConfig,
        hasProjectConfig: saved.hasProjectConfig,
      });
      if (!handledLive) {
        await this.loadActivePlugins(true);
        await this.notifyActiveProfileToPlugins();
        this.syncAdapterChain();
      }
    } else if (descriptor) {
      await this.pluginRegistry.updatePluginConfig(cleanId, saved.payload.effective, {
        hasGlobalConfig: saved.hasGlobalConfig,
        hasProjectConfig: saved.hasProjectConfig,
      });
    }

    this.notifyResourcesChange();
    return {
      config: saved.payload,
      resources: this.buildResourceStatus(),
    };
  });

  createPluginScaffold = this.serialize(async (
    options: CreatePluginScaffoldOptions,
  ): Promise<{ created: CreatePluginScaffoldResult; resources: ResourceStatusSummary }> => {
    const created = await createPluginScaffold(options, this.getPluginConfigDirs());
    const resources = await this.reloadActiveResources();
    return { created, resources };
  });

  reloadResources = this.serialize((options?: { fromSettings?: boolean }) => this.reloadActiveResources(options));

  private async reloadActiveResources(options?: { fromSettings?: boolean }): Promise<ResourceStatusSummary> {
    this.envWarnings = await loadTrustedDotEnvFiles({
      workspace: this.workspace, ...(!this.explicitConfigPath ? { globalDir: getGlobalClawDir() } : {}),
    });
    if (!this.explicitConfigPath) {
      this.discoveredEnv = await loadClawEnvironment({
        workspace: this.workspace,
        requestedProfileId: options?.fromSettings ? undefined : this.discoveredEnv?.activeProfile?.id,
        scaffold: false,
      });
      this.currentSkills = this.discoveredEnv.skills;
      this.replaceLimits(this.resolveLimits(this.discoveredEnv.limitsConfig));
      this.config.compact = this.discoveredEnv.compact;
      if (this.discoveredEnv.activeProfile) {
        this.config.defaultModel = this.discoveredEnv.activeProfile.defaultModel;
        this.modelConfigs = structuredClone(this.discoveredEnv.activeProfile.models);
        this.config.models = this.modelConfigs;
      }
      await this.loadActivePlugins(true);
      await this.notifyActiveProfileToPlugins();
      this.syncAdapterChain();
      await this.connectActiveMcp();
      this.notifyModelsChange();
      const nextModelHints = buildModelHints(this.modelConfigs) ?? {};
      const nextSkillCatalog = this.getPromptSkillCatalog();
      const validModels = Object.keys(this.modelConfigs);
      for (const s of this.sessionManager.values()) {
        s.runner.setCompactConfig(this.config.compact);
        s.telemetry.setPrices(this.modelConfigs);
        s.runtime.updateConfig({
          defaultModel: this.config.defaultModel,
          validModels,
          modelHints: nextModelHints,
          availableSkills: nextSkillCatalog,
        });
      }
    } else {
      await this.loadActivePlugins(true);
      this.syncAdapterChain();
    }
    this.notifyResourcesChange();
    return this.buildResourceStatus();
  }

  async expandSkillCommand(skillName: string, taskText?: string): Promise<string> {
    const active = this.currentSkills.filter(s => s.enabled);
    const match = findSkill(active, skillName);
    if (!match) {
      const names = active.map(s => s.name).join(', ') || '(none)';
      throw new Error(`Unknown skill "${skillName}". Installed skills: ${names}`);
    }
    return formatSkillUserPrompt(match, taskText);
  }

  runPluginCommand = this.serialize(async (name: string, cmdArgs: string, notify: (text: string) => void): Promise<string | void> => {
    const found = this.pluginRegistry.commands.find(
      c => c.name.toLowerCase() === name.toLowerCase() || c.aliases?.some(a => a.toLowerCase() === name.toLowerCase()),
    );
    if (!found) {
      throw new Error(`Unknown plugin command "/${name}"`);
    }
    const ownerId = found.pluginId;
    return found.execute(cmdArgs, {
      workspace: this.workspace,
      activeProfileId: this.discoveredEnv?.activeProfile?.id,
      getLimits: () => structuredClone(this.activeLimitsConfig),
      setLimits: this.applyLimitsPatch,
      loadLimitsFile,
      notify,
      ...(ownerId ? { getPluginConfig: () => this.pluginRegistry.getPluginConfigValues(ownerId) } : {}),
    });
  });

  shutdown(): Promise<void> {
    if (!this.shutdownPromise) {
      this.shutdownPromise = this.mutations.then(() => this.disposeResources());
      this.mcpConnectController?.abort();
    }
    return this.shutdownPromise;
  }

  private async disposeResources(): Promise<void> {
    this.disposing = true;
    await this.mcpConnectPromise;
    this.resourceChangeListeners.clear();
    this.modelsChangeListeners.clear();
    for (const session of this.sessionManager.values()) session.releaseExtensions?.();
    await Promise.all(this.pendingDisposals);
    await this.mcpSession?.close().catch(() => {});
    await this.pluginRegistry.dispose().catch(() => {});
  }
}
