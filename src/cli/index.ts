#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, stderr } from 'node:process';
import { Runtime } from '../core/runtime/index.js';
import { LlmRunner } from '../runners/llm-loop/index.js';
import { ConcurrencyModelAdapter, normalizeModelProtocol, OpenAIAdapter } from '../adapters/llm/index.js';
import { FileTelemetry } from '../adapters/telemetry/index.js';
import { createSnapshotAdapter } from '../adapters/snapshot/index.js';
import { buildWorkspaceOverview, createWorkspaceCapabilities, runShell, WorkspaceTracker } from '../capabilities/workspace/index.js';
import { createDiscoveryCapability, createOrgCapabilities } from '../capabilities/org/index.js';
import { connectMcpCapabilities, type McpServerConfig, type McpServerStatus } from '../capabilities/mcp/index.js';
import { createSkillCapability, formatSkillUserPrompt, type DiscoveredSkill } from '../capabilities/skills/index.js';
import {
  PluginRegistry, loadPluginModule,
  type ClawPlugin, type CliRuntimeBridge, type CliTuiHost,
  type ModelProfileInfo, type ResourceStatusSummary,
} from '../host/index.js';
import type { Capability, JsonObject, ModelAdapter, ModelConfig, RuntimeEvent, RuntimeResult, Usage } from '../core/types/index.js';
import { loadConfig, parseCompactConfig, type ClawConfig, type ClawLimitsConfig } from '../config/schema.js';
import {
  buildRunSummaryFromState, checkModelCredentials, exportRunArchive as exportRunArchiveFile, flushRunsIndex, getGlobalClawDir, getProjectClawDir,
  importRunArchive as importRunArchiveFile, listRecentRuns, loadClawEnvironment,
  loadCompact, readCompactFile, loadLimitsFile, mergeLimitsConfigs, migrateLegacyWorkspaceState,
  saveLimitsPatch, saveSettingsPatch, upsertRunIndexEntry,
  type DiscoveredEnvironment,
} from '../config/index.js';
import { analyzeRun, renderTraceHtml, renderTraceText, resolveRunDirectory } from './trace.js';
import { launchCliTui, loadUserSkinConfig, watchRunTui } from '../tui/index.js';
import { parseCliArgs, hasHelpOrVersion } from './args.js';

import {
  DEFAULT_PRIME_PROMPT, buildModelHints, loadDotEnvFile, loadPrimeInstructions, type MainOptions,
} from './prompt.js';
import { help } from './help.js';
import { formatEventLine } from './event-log.js';
import { buildProfileList as buildProfileListView } from './profiles-view.js';
import { buildResourceStatus as buildResourceStatusView } from './resource-status.js';
import { loadHydratedState } from './resume.js';
import { formatRunSummary } from './summary.js';
import { createSessionObserver } from './session-observer.js';
import { createRunSession } from './session-factory.js';
import { SessionManager } from './session-manager.js';
import type { DeferredSession, LiveSession } from './session-types.js';
import { APP_VERSION, checkForUpdates } from '../shared/update.js';
import { runCliUpdate } from './update.js';

export { DEFAULT_PRIME_PROMPT, buildModelHints, loadDotEnvFile, type MainOptions } from './prompt.js';

const CLI_VERSION = APP_VERSION;

export async function main(args = process.argv.slice(2), mainOptions: MainOptions = {}): Promise<number> {
  const earlyExit = hasHelpOrVersion(args);
  if (earlyExit === 'help') { stdout.write(help); return 0; }
  if (earlyExit === 'version') { stdout.write(`clawminions v${CLI_VERSION}\n`); return 0; }

  const parsed = parseCliArgs(args);
  const { mode, configPath: explicitConfigPath, modelProfile: requestedModelProfile, workspace, snapshotMode, maxTokensOverride, logPathOverride, htmlPath, skinArg, avatarOverride, charsetOverride, noBell, watchSpeed, dumpPanel, dashboard, verbose, plain, checkOnly, force, pluginPaths: cliPluginPaths, positional } = parsed;

  if (mode === 'update') {
    return runCliUpdate({ checkOnly, force });
  }

  // Merge legacy `<workspace>/.claw` runtime data into `<workspace>/.clawminions` on mutating CLI entries.
  if (mode === 'run' || mode === 'resume') {
    await migrateLegacyWorkspaceState(workspace).catch(() => {});
  }

  if (mode === 'watch') {
    await watchRunTui({
      target: positional[0],
      workspace,
      skinArg,
      avatarOverride,
      charsetOverride,
      noBell,
      speed: watchSpeed,
      dumpPanel,
      ...(dashboard ? { layout: 'dashboard' as const } : {}),
    });
    return 0;
  }

  if (mode === 'trace') {
    const runDir = await resolveRunDirectory(positional[0], workspace);
    const report = await analyzeRun(runDir);
    stdout.write(renderTraceText(report));
    if (htmlPath) {
      await writeFile(htmlPath, renderTraceHtml(report), 'utf8');
      stdout.write(`HTML report written to: ${htmlPath}\n`);
    }
    return 0;
  }

  const isInteractive = mainOptions.isTTY ?? Boolean(stdin.isTTY && stdout.isTTY);
  const useTui = Boolean(isInteractive && !plain && !verbose);

  const resumeTarget = mode === 'resume'
    ? (positional[0] ?? (useTui ? 'latest' : undefined))
    : undefined;
  const goal = (mode === 'resume' ? positional.slice(1) : positional).join(' ').trim();

  if (mode === 'run' && !goal && !useTui) {
    stdout.write(help);
    return 1;
  }
  if (mode === 'resume' && !resumeTarget) {
    throw new Error('resume requires a run directory, state.json path, or "latest"');
  }

  await loadDotEnvFile(resolve(workspace, '.env'));
  await loadDotEnvFile(resolve('.env'));
  if (!explicitConfigPath) {
    await loadDotEnvFile(join(getGlobalClawDir(), '.env'));
  }

  const pluginRegistry = new PluginRegistry();
  let mcpSession: Awaited<ReturnType<typeof connectMcpCapabilities>> | undefined;

  try {
    let config: ClawConfig;
    let discoveredEnv: DiscoveredEnvironment | undefined;
    let activeLimitsConfig: ClawLimitsConfig;
    let pluginLoadDiagnostics: Array<{ id: string; error: string }> = [];
    let currentSkills: DiscoveredSkill[] = [];
    let mcpStatuses: Array<McpServerStatus & { source: 'global' | 'project' | 'config'; enabled: boolean }> = [];

    if (explicitConfigPath) {
      config = await loadConfig(explicitConfigPath);
      activeLimitsConfig = mergeLimitsConfigs([{
        limits: config.limits,
        maxSteps: config.maxSteps,
        maxStalledSteps: config.maxStalledSteps,
        maxOutputChars: config.maxOutputChars,
        commandTimeoutMs: config.commandTimeoutMs,
        requestTimeoutMs: config.requestTimeoutMs,
        streamIdleTimeoutMs: config.streamIdleTimeoutMs,
        maxRetries: config.maxRetries,
        retryBaseDelayMs: config.retryBaseDelayMs,
        maxRetryDelayMs: config.maxRetryDelayMs,
        snapshot: config.snapshot,
        snapshotMaxCount: config.snapshotMaxCount,
        runsMaxCount: config.runsMaxCount,
        snapshotExclude: config.snapshotExclude,
      }]);
    } else {
      discoveredEnv = await loadClawEnvironment({
        workspace,
        requestedProfileId: requestedModelProfile,
        scaffold: true,
      });
      if (requestedModelProfile && (!discoveredEnv.activeProfile || discoveredEnv.activeProfile.id.toLowerCase() !== requestedModelProfile.toLowerCase())) {
        const available = discoveredEnv.profiles.map(p => p.id).join(', ') || '(none)';
        throw new Error(`Unknown model profile "${requestedModelProfile}". Available in models/: ${available}`);
      }
      if (!discoveredEnv.activeProfile) {
        throw new Error(`No model profiles found in ${join(discoveredEnv.globalDir, 'models')}`);
      }
      activeLimitsConfig = structuredClone(discoveredEnv.limitsConfig);
      currentSkills = discoveredEnv.skills;
      const enabledMcpMap: Record<string, McpServerConfig> = {};
      for (const entry of discoveredEnv.mcpServers) {
        if (entry.enabled) enabledMcpMap[entry.name] = entry.config;
      }
      config = {
        compact: discoveredEnv.compact,
        defaultModel: discoveredEnv.activeProfile.defaultModel,
        models: structuredClone(discoveredEnv.activeProfile.models),
        ...activeLimitsConfig,
        ...(discoveredEnv.settings.promptFile ? { promptFile: discoveredEnv.settings.promptFile } : {}),
        ...(Object.keys(enabledMcpMap).length ? { mcpServers: enabledMcpMap } : {}),
      };
    }

    if (maxTokensOverride !== undefined) {
      activeLimitsConfig = mergeLimitsConfigs([
        activeLimitsConfig,
        { limits: { maxTokens: maxTokensOverride, warnTokens: maxTokensOverride > 0 ? Math.floor(maxTokensOverride * 0.8) : 0 } },
      ]);
      config.limits = activeLimitsConfig.limits;
    }

    // Apply discovered plugins (tolerant per plugin) + explicit config.plugins / --plugin / programmatic plugins.
    const loadActivePlugins = async (cacheBust = false): Promise<void> => {
      await pluginRegistry.reset();
      pluginLoadDiagnostics = [];
      if (discoveredEnv) {
        for (const plug of discoveredEnv.plugins) {
          if (!plug.enabled) continue;
          try {
            const mod = await loadPluginModule(plug.entryPath, workspace, { cacheBust });
            await pluginRegistry.apply(mod, config, workspace);
          } catch (err) {
            pluginLoadDiagnostics.push({ id: plug.id, error: err instanceof Error ? err.message : String(err) });
          }
        }
      }
      for (const spec of [...(config.plugins ?? []), ...cliPluginPaths]) {
        const mod = await loadPluginModule(spec, process.cwd(), { cacheBust });
        await pluginRegistry.apply(mod, config, workspace);
      }
      for (const inlinePlugin of mainOptions.plugins ?? []) {
        await pluginRegistry.apply(inlinePlugin, config, workspace);
      }
      if (mainOptions.tui) pluginRegistry.tuiHost = mainOptions.tui;
    };
    await loadActivePlugins(false);

    let modelConfigs = config.models;
    const sessionManager = new SessionManager();
    const resolveInnerAdapterOptions = () => ({
      // ConcurrencyModelAdapter owns global FIFO queueing and per-provider 429 cooldown gating.
      maxConcurrent: 0,
      maxRetries: activeLimitsConfig.maxRetries,
      retryBaseDelayMs: activeLimitsConfig.retryBaseDelayMs,
      maxRetryDelayMs: activeLimitsConfig.maxRetryDelayMs,
      requestTimeoutMs: activeLimitsConfig.requestTimeoutMs,
      streamIdleTimeoutMs: activeLimitsConfig.streamIdleTimeoutMs,
    });
    const resolveProviderKey = (alias: string): string => {
      const cfg = modelConfigs[alias];
      if (!cfg) return alias;
      return `${normalizeModelProtocol(cfg.protocol)}|${(cfg.baseUrl ?? '').trim().replace(/\/+$/, '')}`;
    };
    const defaultAdapter = new OpenAIAdapter(modelConfigs, resolveInnerAdapterOptions());
    let concurrencyAdapter: ConcurrencyModelAdapter | undefined;
    const syncAdapterChain = (): void => {
      defaultAdapter.setModels(modelConfigs, resolveInnerAdapterOptions());
      const nextInner: ModelAdapter = pluginRegistry.modelAdapterFactory
        ? pluginRegistry.modelAdapterFactory(modelConfigs, config)
        : defaultAdapter;
      concurrencyAdapter?.setInner(nextInner);
      concurrencyAdapter?.setMaxConcurrent(activeLimitsConfig.limits?.maxConcurrent ?? 4);
    };

    // Single source of truth for syncing limits across activeLimitsConfig, config, adapter queue, and all live sessions.
    const applyLimitsPatch = (patch: ClawLimitsConfig): void => {
      activeLimitsConfig = mergeLimitsConfigs([activeLimitsConfig, patch]);
      Object.assign(config, activeLimitsConfig);
      defaultAdapter.setModels(modelConfigs, resolveInnerAdapterOptions());
      concurrencyAdapter?.setMaxConcurrent(activeLimitsConfig.limits?.maxConcurrent ?? 4);
      const nextMaxSteps = activeLimitsConfig.maxSteps ?? 0;
      for (const s of sessionManager.values()) {
        s.runner.setMaxSteps(nextMaxSteps);
        s.runtime.updateConfig({ limits: activeLimitsConfig.limits });
      }
    };
    if (discoveredEnv?.activeProfile) {
      await pluginRegistry.notifyModelSwitch({
        profile: {
          id: discoveredEnv.activeProfile.id,
          name: discoveredEnv.activeProfile.name,
          description: discoveredEnv.activeProfile.description,
          source: discoveredEnv.activeProfile.source,
          filePath: discoveredEnv.activeProfile.filePath,
          defaultModel: discoveredEnv.activeProfile.defaultModel,
          models: discoveredEnv.activeProfile.models,
          meta: discoveredEnv.activeProfile.meta,
        },
        workspace,
        getLimits: () => structuredClone(activeLimitsConfig),
        setLimits: applyLimitsPatch,
        loadLimitsFile,
      });
    }

    const resolveEffectiveSnapshot = (): string => snapshotMode ?? activeLimitsConfig.snapshot ?? config.snapshot ?? 'noop';
    const initialSnapshot = resolveEffectiveSnapshot();
    if (initialSnapshot !== 'noop' && initialSnapshot !== 'git-shadow' && !pluginRegistry.snapshotModes.has(initialSnapshot)) {
      throw new Error(`--snapshot must be noop, git-shadow, or a plugin-registered snapshot mode (got "${initialSnapshot}")`);
    }

    // Strict preflight upfront unless entering zero-arg interactive standby (where user can run /model or /reload first).
    const isStandbyEntry = useTui && mode === 'run' && !goal;
    if (!pluginRegistry.modelAdapterFactory && !isStandbyEntry) {
      const problems = defaultAdapter.preflight();
      if (problems.length) throw new Error(`Model configuration check failed:\n  - ${problems.join('\n  - ')}`);
    }
    const initialInnerAdapter: ModelAdapter = pluginRegistry.modelAdapterFactory
      ? pluginRegistry.modelAdapterFactory(modelConfigs, config)
      : defaultAdapter;
    concurrencyAdapter = new ConcurrencyModelAdapter(initialInnerAdapter, {
      maxConcurrent: activeLimitsConfig.limits?.maxConcurrent ?? 4,
      cooldownMaxMs: activeLimitsConfig.maxRetryDelayMs ?? 30_000,
      resolveProviderKey,
    });
    const liveAdapter: ModelAdapter = concurrencyAdapter;

    let hydratedState: JsonObject | undefined;
    let resumedFromRunId: string | undefined;
    let resumedDirectory: string | undefined;
    if (mode === 'resume' && resumeTarget) {
      const loaded = await loadHydratedState(resumeTarget, workspace);
      hydratedState = loaded.state;
      resumedFromRunId = loaded.fromRunId;
      resumedDirectory = loaded.directory;
    }

    // Connect MCP servers (strict in --config mode; fault-tolerant in auto-discovered directory mode).
    let mcpConnectSeq = 0;
    let mcpConnectPromise: Promise<void> | undefined;
    const resourceChangeListeners = new Set<(resources: ResourceStatusSummary) => void>();
    const notifyResourcesChange = (): void => {
      if (resourceChangeListeners.size === 0) return;
      const summary = buildResourceStatusView({
        discoveredEnv, explicitConfigPath, pluginLoadDiagnostics, cliPluginPaths, mcpStatuses, currentSkills,
      });
      for (const listener of resourceChangeListeners) {
        try { listener(summary); } catch { /* isolate UI listener errors */ }
      }
    };
    const seedPendingMcpStatuses = (): void => {
      if (!discoveredEnv) return;
      mcpStatuses = discoveredEnv.mcpServers.map(entry => ({
        name: entry.name,
        connected: false,
        toolCount: 0,
        bundle: entry.config.bundle?.trim() || entry.name,
        ...(entry.config.description ? { description: entry.config.description } : {}),
        source: entry.source,
        enabled: entry.enabled,
      }));
    };
    const connectActiveMcp = async (): Promise<void> => {
      const seq = ++mcpConnectSeq;
      const prevSession = mcpSession;
      mcpSession = undefined;
      await prevSession?.close();
      if (seq !== mcpConnectSeq) return;
      if (explicitConfigPath) {
        if (config.mcpServers && Object.keys(config.mcpServers).length) {
          const next = await connectMcpCapabilities(config.mcpServers, { workspace });
          if (seq !== mcpConnectSeq) { await next.close().catch(() => {}); return; }
          mcpSession = next;
          mcpStatuses = mcpSession.statuses.map(s => ({ ...s, source: 'config' as const, enabled: true }));
        } else {
          mcpStatuses = [];
        }
      } else if (discoveredEnv) {
        const allServersMap: Record<string, McpServerConfig> = {};
        for (const entry of discoveredEnv.mcpServers) {
          allServersMap[entry.name] = { ...entry.config, enabled: entry.enabled };
        }
        if (Object.keys(allServersMap).length) {
          const next = await connectMcpCapabilities(allServersMap, { workspace, tolerant: true });
          if (seq !== mcpConnectSeq) { await next.close().catch(() => {}); return; }
          mcpSession = next;
          mcpStatuses = mcpSession.statuses.map(stItem => {
            const meta = discoveredEnv!.mcpServers.find(e => e.name === stItem.name);
            return {
              ...stItem,
              source: meta?.source ?? 'global',
              enabled: meta?.enabled ?? true,
            };
          });
        } else {
          mcpStatuses = [];
        }
      } else {
        mcpStatuses = [];
      }
    };
    const shouldDeferMcp = Boolean(mainOptions.deferMcp && useTui && !explicitConfigPath);
    if (shouldDeferMcp) {
      seedPendingMcpStatuses();
      mcpConnectPromise = connectActiveMcp()
        .then(() => { notifyResourcesChange(); })
        .catch(() => {});
    } else {
      await connectActiveMcp();
    }

    const clawDirectory = getProjectClawDir(workspace);
    if (logPathOverride) mkdirSync(dirname(logPathOverride), { recursive: true });

    const cliSkinOverrides = (skinArg || avatarOverride || charsetOverride || noBell || dashboard)
      ? await loadUserSkinConfig({ workspace, skinArg, avatarOverride, charsetOverride, noBell, ...(dashboard ? { layout: 'dashboard' as const } : {}) })
      : undefined;
    const activeTuiHost: CliTuiHost = mainOptions.tui
      ?? pluginRegistry.tuiHost
      ?? (bridge => launchCliTui(bridge, cliSkinOverrides));

    const tuiEventListeners = new Set<(event: RuntimeEvent & { runId?: string; seq?: number }) => void>();
    const runEventListeners = new Set<(event: RuntimeEvent & { runId?: string; seq?: number }) => void>();
    const tuiStateListeners = new Set<(state: Record<string, unknown>) => void>();
    const runStateListeners = new Set<(runId: string, state: Record<string, unknown>) => void>();
    const activeRunsListeners = new Set<(runIds: string[]) => void>();
    const earlyTuiEvents: Array<RuntimeEvent & { runId?: string; seq?: number }> = [];
    let tuiEventSubscribed = false;
    let latestPersistedState: Record<string, unknown> | undefined = hydratedState;

    let activeSession: LiveSession | undefined;
    let deferredSession: DeferredSession | undefined;
    let reader: ReturnType<typeof createInterface> | undefined;
    let finalStatus = 'stopped';
    let stopListener: (() => void) | undefined;

    const getFocusedStateDir = (): string =>
      activeSession?.stateDirectory ?? deferredSession?.directory ?? join(clawDirectory, 'runs', 'standby');

    const sameDir = (a: string, b: string): boolean => {
      const na = resolve(a).replace(/[\\/]+$/, '');
      const nb = resolve(b).replace(/[\\/]+$/, '');
      return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
    };

    const listRunningRunIds = (): string[] => sessionManager.listRunningRunIds();

    const notifyActiveRuns = (): void => {
      const ids = listRunningRunIds();
      for (const listener of activeRunsListeners) {
        try { listener(ids); } catch { /* isolate UI listener errors */ }
      }
    };

    const findLiveSession = (runIdOrDir: string): LiveSession | undefined => sessionManager.find(runIdOrDir);

    const syncFocusedPointers = (session?: LiveSession, deferred?: DeferredSession): void => {
      activeSession = session;
      deferredSession = deferred;
      if (session) {
        sessionManager.touch(session.runId);
        latestPersistedState = session.latestPersistedState;
        finalStatus = session.finalStatus;
      } else if (deferred) {
        latestPersistedState = deferred.state;
        finalStatus = typeof deferred.state.status === 'string' ? deferred.state.status : 'stopped';
      } else {
        latestPersistedState = undefined;
        finalStatus = 'completed';
      }
    };

    const emitUiEvent = (event: RuntimeEvent & { runId?: string; seq?: number }): void => {
      if (!useTui) return;
      if (!tuiEventSubscribed) {
        earlyTuiEvents.push(event);
      } else {
        for (const listener of tuiEventListeners) {
          try { listener(event); } catch { /* isolate UI listener errors */ }
        }
      }
    };

    const emitAnyRunEvent = (event: RuntimeEvent & { runId?: string; seq?: number }): void => {
      for (const listener of runEventListeners) {
        try { listener(event); } catch { /* isolate run event listener errors */ }
      }
    };

    const readEventsFromDisk = async (
      dir: string,
      fallbackRunId: string,
    ): Promise<{ events: Array<RuntimeEvent & { runId?: string; seq?: number }>; lastSeq: number }> => {
      const eventsFile = join(dir, 'events.jsonl');
      if (!existsSync(eventsFile)) return { events: [], lastSeq: 0 };
      const raw = await readFile(eventsFile, 'utf8').catch(() => '');
      if (!raw) return { events: [], lastSeq: 0 };
      const parsed: Array<RuntimeEvent & { runId?: string; seq?: number }> = [];
      let nextSeq = 0;
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const item = JSON.parse(trimmed) as RuntimeEvent & { runId?: string; seq?: number };
          if (item && typeof item === 'object' && typeof item.type === 'string') {
            nextSeq = typeof item.seq === 'number' && Number.isSafeInteger(item.seq) && item.seq > nextSeq
              ? item.seq
              : nextSeq + 1;
            parsed.push({
              ...item,
              runId: item.runId || fallbackRunId,
              seq: nextSeq,
            });
          }
        } catch {
          /* ignore malformed trailing line */
        }
      }
      return { events: parsed, lastSeq: nextSeq };
    };

    const buildCapabilitiesList = (workspaceTracker: WorkspaceTracker): Capability[] => {
      const snap = resolveEffectiveSnapshot();
      const customSnapshotFactory = pluginRegistry.snapshotModes.get(snap);
      const snapshotAdapter = snap === 'noop'
        ? undefined
        : customSnapshotFactory
          ? customSnapshotFactory(workspace, config)
          : createSnapshotAdapter(workspace, 'git-shadow', {
              maxSnapshots: activeLimitsConfig.snapshotMaxCount ?? config.snapshotMaxCount,
              exclude: activeLimitsConfig.snapshotExclude ?? config.snapshotExclude,
            });
      const enabledSkills = currentSkills.filter(s => s.enabled);
      const baseCapabilities: Capability[] = [
        ...createWorkspaceCapabilities({
          maxOutputChars: activeLimitsConfig.maxOutputChars ?? config.maxOutputChars,
          commandTimeoutMs: activeLimitsConfig.commandTimeoutMs ?? config.commandTimeoutMs,
          tracker: workspaceTracker,
        }),
        ...createOrgCapabilities(snapshotAdapter, {
          tracker: workspaceTracker,
          commandTimeoutMs: activeLimitsConfig.commandTimeoutMs ?? config.commandTimeoutMs,
        }),
        ...(enabledSkills.length ? [createSkillCapability(() => currentSkills)] : []),
        ...(mcpSession?.capabilities ?? []),
        ...pluginRegistry.capabilities,
      ];
      return baseCapabilities.some(c => Boolean(c.bundle))
        ? [...baseCapabilities, createDiscoveryCapability()]
        : baseCapabilities;
    };

    const getPromptSkillCatalog = (): Array<{ name: string; description: string }> =>
      currentSkills
        .filter(s => s.enabled && !s.disableModelInvocation)
        .map(s => ({ name: s.name, description: s.description }));

    const initRunSession = async (
      hydrateFrom?: JsonObject,
      resumedFrom?: string,
      resumeTarget?: { directory: string; runId: string },
      options?: { detached?: boolean },
    ): Promise<LiveSession> =>
      createRunSession({
        clawDirectory, workspace, config, activeLimitsConfig, modelConfigs, liveAdapter, pluginRegistry,
        ...(resumedFromRunId ? { resumedFromRunId } : {}),
        ...(discoveredEnv?.agentsInstructions ? { agentsInstructions: discoveredEnv.agentsInstructions } : {}),
        ...(activeLimitsConfig.runsMaxCount !== undefined ? { runsMaxCount: activeLimitsConfig.runsMaxCount } : {}),
        getProtectedRunDirectories: () => sessionManager.getProtectedRunDirectories(activeSession?.runId),
        createWorkspaceTracker: targetRunId => sessionManager.createTrackerForRun(targetRunId),
        buildCapabilitiesList,
        getPromptSkillCatalog,
        createObserver: (sessionRef, logPath, observerRunId) => createSessionObserver({
          sessionRef,
          runId: observerRunId,
          sessionLogPath: logPath,
          ...(logPathOverride ? { logPathOverride } : {}),
          verbose,
          pluginEventListeners: pluginRegistry.eventListeners,
          emitUiEvent,
          emitAnyRunEvent,
          isActiveSession: session => session === activeSession,
          notifyActiveRuns,
        }),
        onPersistState: (sessionRef, state) => {
          const owner = sessionRef.current;
          if (owner) {
            owner.latestPersistedState = state;
            for (const listener of runStateListeners) {
              try { listener(owner.runId, state); } catch { /* isolate run state listener errors */ }
            }
          }
          for (const listener of pluginRegistry.stateListeners) {
            try { listener(state); } catch { /* isolate plugin listener errors */ }
          }
          if (!owner || owner === activeSession) {
            latestPersistedState = state;
            for (const listener of tuiStateListeners) {
              try { listener(state); } catch { /* isolate UI listener errors */ }
            }
          }
        },
        onSessionCreated: session => {
          sessionManager.register(session, activeSession?.runId);
          if (!options?.detached) {
            syncFocusedPointers(session, undefined);
          }
        },
      }, hydrateFrom, resumedFrom, resumeTarget);

    try {
      if (useTui) {
        const trackTurn = (session: LiveSession, promise: Promise<RuntimeResult>): Promise<RuntimeResult> => {
          session.running = true;
          sessionManager.touch(session.runId);
          notifyActiveRuns();
          const tracked = promise.then(res => {
            session.latestResult = res;
            session.finalStatus = res.status;
            session.running = false;
            if (session === activeSession) finalStatus = res.status;
            const summary = session.telemetry.finish();
            void upsertRunIndexEntry(workspace, buildRunSummaryFromState({
              runId: session.runId,
              directory: session.stateDirectory,
              state: session.latestPersistedState,
              totalTokens: summary.usage.totalTokens,
            })).catch(() => {});
            sessionManager.evictWarmSessions(activeSession ? new Set([activeSession.runId]) : undefined);
            notifyActiveRuns();
            return res;
          }, err => {
            session.running = false;
            session.finalStatus = 'stopped';
            if (session === activeSession) finalStatus = 'stopped';
            void session.telemetry.flush?.().catch(() => {});
            sessionManager.evictWarmSessions(activeSession ? new Set([activeSession.runId]) : undefined);
            notifyActiveRuns();
            throw err;
          });
          session.activeTurn = tracked;
          return tracked;
        };

        // Initialize session immediately unless entering zero-arg standby
        if (!isStandbyEntry) {
          const resumePointer = hydratedState && resumedDirectory && resumedFromRunId
            ? { directory: resumedDirectory, runId: resumedFromRunId }
            : undefined;
          const initialSession = await initRunSession(hydratedState, resumedFromRunId, resumePointer);
          initialSession.pendingHydratedWaiting = Boolean(hydratedState && !goal && hydratedState.status === 'waiting');
        } else {
          finalStatus = 'completed';
        }

        const bridgeModels: Record<string, {
          description?: string;
          inputCostPerMillion?: number;
          cachedInputCostPerMillion?: number;
          cacheWriteCostPerMillion?: number;
          outputCostPerMillion?: number;
        }> = {};
        const syncBridgeModels = (sourceModels: Record<string, ModelConfig>): void => {
          for (const key of Object.keys(bridgeModels)) delete bridgeModels[key];
          for (const [alias, cfg] of Object.entries(sourceModels)) {
            bridgeModels[alias] = {
              ...(cfg.description !== undefined ? { description: cfg.description } : {}),
              ...(cfg.inputCostPerMillion !== undefined ? { inputCostPerMillion: cfg.inputCostPerMillion } : {}),
              ...(cfg.cachedInputCostPerMillion !== undefined ? { cachedInputCostPerMillion: cfg.cachedInputCostPerMillion } : {}),
              ...(cfg.cacheWriteCostPerMillion !== undefined ? { cacheWriteCostPerMillion: cfg.cacheWriteCostPerMillion } : {}),
              ...(cfg.outputCostPerMillion !== undefined ? { outputCostPerMillion: cfg.outputCostPerMillion } : {}),
            };
          }
        };
        syncBridgeModels(modelConfigs);

        const buildProfileList = (): ModelProfileInfo[] => buildProfileListView({ discoveredEnv, modelConfigs, explicitConfigPath, config });

        const buildResourceStatus = (): ResourceStatusSummary => buildResourceStatusView({
          discoveredEnv, explicitConfigPath, pluginLoadDiagnostics, cliPluginPaths, mcpStatuses, currentSkills,
        });

        const launchFreshGoal = async (goalText: string, options?: { detached?: boolean }): Promise<string | undefined> => {
          const detached = options?.detached === true;
          if (!pluginRegistry.modelAdapterFactory) {
            const problems = defaultAdapter.preflight();
            if (problems.length) {
              const errEvent = {
                type: 'model.error',
                timestamp: new Date().toISOString(),
                data: { error: `Model configuration check failed: ${problems.join('; ')}`, kind: 'auth' },
              };
              if (!detached) emitUiEvent(errEvent);
              else throw new Error(`Model configuration check failed: ${problems.join('; ')}`);
              return undefined;
            }
          }
          const session = !detached && activeSession && activeSession.runtime.list().length === 0
            ? activeSession
            : await initRunSession(undefined, undefined, undefined, { detached });
          const instructions = await loadPrimeInstructions(config.promptFile);
          const initialGrants = session.capabilities.map(({ name, bundle }) => ({
            name,
            delegable: true,
            ...(bundle && !mcpSession?.immediateNames.has(name) && !pluginRegistry.immediateCapabilityNames.has(name) ? { deferred: true } : {}),
          }));
          await session.runtime.start({
            name: 'orchestrator',
            instructions,
            model: config.defaultModel,
            capabilities: initialGrants,
            initialMessage: goalText,
          });
          void trackTurn(session, session.runtime.run()).catch(() => {});
          return session.runId;
        };

        const ensureHydratedActiveSession = async (): Promise<LiveSession | undefined> => {
          if (activeSession) return activeSession;
          if (!deferredSession) return undefined;
          const target = deferredSession;
          const hydrated = await initRunSession(
            target.state,
            target.runId,
            { directory: target.directory, runId: target.runId },
          );
          hydrated.pendingHydratedWaiting = target.state.status === 'waiting';
          return hydrated;
        };

        const ensureHydratedSessionByRunId = async (targetRunId: string, detached = true): Promise<LiveSession> => {
          const existing = findLiveSession(targetRunId);
          if (existing) return existing;
          const loaded = await loadHydratedState(targetRunId, workspace);
          const existingById = findLiveSession(loaded.fromRunId);
          if (existingById) return existingById;
          const hydrated = await initRunSession(
            loaded.state,
            loaded.fromRunId,
            { directory: loaded.directory, runId: loaded.fromRunId },
            { detached },
          );
          hydrated.pendingHydratedWaiting = loaded.state.status === 'waiting';
          return hydrated;
        };

        const bridge: CliRuntimeBridge = {
          appVersion: CLI_VERSION,
          checkForUpdates: () => checkForUpdates({ currentVersion: CLI_VERSION }),
          models: bridgeModels,
          workspace,
          runCommand: (command, options) => runShell(command, { workspace, signal: options.signal }, options.timeoutMs, options.outputLimit),
          get runDir() { return getFocusedStateDir(); },
          ...(config.ui ? { uiConfig: structuredClone(config.ui) } : {}),
          onEvent: listener => {
            tuiEventListeners.add(listener);
            if (!tuiEventSubscribed) {
              tuiEventSubscribed = true;
              for (const queued of earlyTuiEvents.splice(0)) {
                try { listener(queued); } catch { /* isolate UI listener errors */ }
              }
            }
            return () => { tuiEventListeners.delete(listener); };
          },
          onRunEvent: listener => {
            runEventListeners.add(listener);
            return () => { runEventListeners.delete(listener); };
          },
          onState: listener => {
            const hadNone = tuiStateListeners.size === 0;
            tuiStateListeners.add(listener);
            if (hadNone && latestPersistedState !== undefined) {
              try { listener(latestPersistedState); } catch { /* isolate UI listener errors */ }
            }
            return () => { tuiStateListeners.delete(listener); };
          },
          onRunState: listener => {
            runStateListeners.add(listener);
            return () => { runStateListeners.delete(listener); };
          },
          getRunSnapshot: async runIdOrDir => {
            const live = findLiveSession(runIdOrDir);
            if (live) {
              return {
                runId: live.runId,
                runDir: live.stateDirectory,
                ...(live.latestPersistedState ? { state: live.latestPersistedState } : {}),
                events: [...live.eventBuffer],
                lastSeq: live.nextEventSeq,
                running: live.running,
              };
            }
            const loaded = await loadHydratedState(runIdOrDir, workspace);
            const liveById = findLiveSession(loaded.fromRunId);
            if (liveById) {
              return {
                runId: liveById.runId,
                runDir: liveById.stateDirectory,
                ...(liveById.latestPersistedState ? { state: liveById.latestPersistedState } : {}),
                events: [...liveById.eventBuffer],
                lastSeq: liveById.nextEventSeq,
                running: liveById.running,
              };
            }
            const normalizedState = loaded.state.status === 'running'
              ? { ...loaded.state, status: 'stopped' as const }
              : loaded.state;
            const { events, lastSeq } = await readEventsFromDisk(loaded.directory, loaded.fromRunId);
            return {
              runId: loaded.fromRunId,
              runDir: loaded.directory,
              state: normalizedState,
              events,
              lastSeq,
              running: false,
            };
          },
          getRunEventsSince: (runIdOrDir, sinceSeq) => {
            if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) return undefined;
            const live = findLiveSession(runIdOrDir);
            if (!live) return undefined;
            if (sinceSeq > live.nextEventSeq) return undefined;
            if (sinceSeq === live.nextEventSeq) return [];
            const firstBufferedSeq = live.eventBuffer[0]?.seq;
            if (firstBufferedSeq === undefined) return undefined;
            // Buffer was truncated past the caller's cursor; caller must resync via getRunSnapshot.
            if (sinceSeq < firstBufferedSeq - 1) return undefined;
            return live.eventBuffer.filter(ev => typeof ev.seq === 'number' && ev.seq > sinceSeq);
          },
          startGoal: async (firstGoal, options) => {
            return await launchFreshGoal(firstGoal, options);
          },
          startNewSession: async nextGoal => {
            // Keep any currently running session alive in background; only switch UI focus to a fresh standby view.
            syncFocusedPointers(undefined, undefined);
            if (nextGoal?.trim()) {
              await launchFreshGoal(nextGoal.trim());
            }
          },
          listRecentRuns: () => listRecentRuns(workspace),
          listActiveRunIds: listRunningRunIds,
          onActiveRunsChange: listener => {
            activeRunsListeners.add(listener);
            return () => { activeRunsListeners.delete(listener); };
          },
          getSessionReplayEvents: runIdOrDir => {
            const live = findLiveSession(runIdOrDir);
            return live ? [...live.eventBuffer] : undefined;
          },
          stopSession: async (runIdOrDir, reason) => {
            const live = await sessionManager.stopAndRemove(runIdOrDir, reason ?? 'Session removed');
            if (live) {
              const wasFocused = activeSession === live;
              if (wasFocused) syncFocusedPointers(undefined, undefined);
              notifyActiveRuns();
              return wasFocused;
            }
            if (deferredSession && (deferredSession.runId === runIdOrDir || sameDir(deferredSession.directory, runIdOrDir))) {
              syncFocusedPointers(undefined, undefined);
              return true;
            }
            return false;
          },
          flushSession: async runIdOrDir => {
            const live = findLiveSession(runIdOrDir);
            if (live) {
              await live.telemetry.flush?.().catch(() => {});
            }
          },
          switchSessionToRun: async runIdOrDir => {
            // Keep any currently running session alive in background instead of stopping it.
            const live = findLiveSession(runIdOrDir);
            if (live) {
              syncFocusedPointers(live, undefined);
              if (live.latestPersistedState) {
                for (const listener of tuiStateListeners) {
                  try { listener(live.latestPersistedState); } catch { /* isolate UI listener errors */ }
                }
              }
              return;
            }
            // Lazily load historical run for instant viewing; only hydrate a new Runtime if/when user replies or continues.
            const loaded = await loadHydratedState(runIdOrDir, workspace);
            const liveById = findLiveSession(loaded.fromRunId);
            if (liveById) {
              syncFocusedPointers(liveById, undefined);
              if (liveById.latestPersistedState) {
                for (const listener of tuiStateListeners) {
                  try { listener(liveById.latestPersistedState); } catch { /* isolate UI listener errors */ }
                }
              }
              return;
            }
            // Historical running snapshots have no live worker in this process.
            // Mark them stopped so the next input hydrates/resumes the run.
            const state = loaded.state.status === 'running'
              ? { ...loaded.state, status: 'stopped' as const }
              : loaded.state;
            syncFocusedPointers(undefined, {
              runId: loaded.fromRunId,
              directory: loaded.directory,
              state,
            });
            for (const listener of tuiStateListeners) {
              try { listener(state); } catch { /* isolate UI listener errors */ }
            }
          },
          listModelProfiles: buildProfileList,
          switchModelProfile: async (profileId, options) => {
            if (!discoveredEnv) throw new Error('Cannot switch model profiles when running with explicit --config');
            const target = discoveredEnv.profiles.find(
              p => p.id === profileId || p.id.toLowerCase() === profileId.toLowerCase(),
            );
            if (!target) {
              throw new Error(`Unknown model profile "${profileId}". Available: ${discoveredEnv.profiles.map(p => p.id).join(', ')}`);
            }
            const previousProfileId = discoveredEnv.activeProfile?.id;
            discoveredEnv.activeProfile = target;
            config.defaultModel = target.defaultModel;
            config.models = structuredClone(target.models);
            modelConfigs = config.models;

            await pluginRegistry.notifyModelSwitch({
              profile: {
                id: target.id,
                name: target.name,
                description: target.description,
                source: target.source,
                filePath: target.filePath,
                defaultModel: target.defaultModel,
                models: target.models,
                meta: target.meta,
              },
              previousProfileId,
              workspace,
              getLimits: () => structuredClone(activeLimitsConfig),
              setLimits: applyLimitsPatch,
              loadLimitsFile,
            });

            syncAdapterChain();
            const syncAllModels = options?.syncAllModels === true;
            for (const s of sessionManager.values()) {
              s.telemetry.setPrices(modelConfigs);
              s.runtime.updateConfig({
                defaultModel: config.defaultModel,
                validModels: Object.keys(modelConfigs),
                modelHints: buildModelHints(modelConfigs) ?? {},
                limits: activeLimitsConfig.limits,
                syncAllModels,
              });
            }
            syncBridgeModels(modelConfigs);
            await saveSettingsPatch(discoveredEnv.activeProfileTargetDir, { activeModelProfile: target.id });
            return buildProfileList().find(p => p.id === target.id)!;
          },
          getCompactConfig: async () => {
            if (!discoveredEnv) throw new Error('Compact settings require directory configuration mode');
            const { globalDir, projectDir } = discoveredEnv;
            const projectFile = join(projectDir, 'compact.json');
            return {
              global: await loadCompact(globalDir, globalDir), globalFile: join(globalDir, 'compact.json'),
              project: projectDir === globalDir ? {} : await readCompactFile(projectFile), projectFile,
            };
          },
          updateCompactConfig: async (scope, value) => {
            if (!discoveredEnv || (scope !== 'global' && scope !== 'project')) throw new Error('Invalid compact configuration scope');
            const { globalDir, projectDir } = discoveredEnv;
            const dir = scope === 'global' ? globalDir : projectDir;
            const next = parseCompactConfig(value);
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, 'compact.json'), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
            config.compact = discoveredEnv.compact = await loadCompact(globalDir, projectDir);
            for (const s of sessionManager.values()) s.runner.setCompactConfig(config.compact);
            return structuredClone(discoveredEnv.compact);
          },
          getLimitsConfig: () => structuredClone(activeLimitsConfig),
          updateLimitsConfig: async (patch, opts) => {
            applyLimitsPatch(patch);
            if (opts?.persist && discoveredEnv) {
              await saveLimitsPatch(discoveredEnv.limitsTargetFile, activeLimitsConfig);
            }
            return structuredClone(activeLimitsConfig);
          },
          getResourceStatus: buildResourceStatus,
          onResourcesChange: listener => {
            resourceChangeListeners.add(listener);
            return () => { resourceChangeListeners.delete(listener); };
          },
          toggleResource: async (kind, id, explicitEnabled) => {
            if (!discoveredEnv) throw new Error('Resource toggling requires directory configuration mode');
            const listKey = kind === 'plugin' ? 'disabledPlugins' : kind === 'mcp' ? 'disabledMcp' : 'disabledSkills';
            const currentDisabled = new Set(discoveredEnv.settings[listKey] ?? []);
            const nextEnabled = explicitEnabled ?? currentDisabled.has(id);
            if (nextEnabled) currentDisabled.delete(id);
            else currentDisabled.add(id);
            const arr = [...currentDisabled];
            discoveredEnv.settings[listKey] = arr;
            await saveSettingsPatch(discoveredEnv.globalDir, { [listKey]: arr });
            if (kind === 'skill') {
              for (const s of currentSkills) {
                if (s.name === id || s.name.toLowerCase() === id.toLowerCase()) s.enabled = nextEnabled;
              }
              const nextSkillCatalog = getPromptSkillCatalog();
              for (const s of sessionManager.values()) {
                s.runtime.updateConfig({ availableSkills: nextSkillCatalog });
              }
            } else if (kind === 'mcp') {
              for (const m of discoveredEnv.mcpServers) {
                if (m.name === id) m.enabled = nextEnabled;
              }
              await connectActiveMcp();
            } else {
              for (const p of discoveredEnv.plugins) {
                if (p.id === id) p.enabled = nextEnabled;
              }
              await loadActivePlugins(true);
              syncAdapterChain();
            }
            notifyResourcesChange();
            return nextEnabled;
          },
          reloadResources: async () => {
            await loadDotEnvFile(resolve(workspace, '.env'));
            if (!explicitConfigPath) {
              await loadDotEnvFile(join(getGlobalClawDir(), '.env'));
              discoveredEnv = await loadClawEnvironment({
                workspace,
                requestedProfileId: discoveredEnv?.activeProfile?.id,
                scaffold: false,
              });
              config.compact = discoveredEnv.compact;
              currentSkills = discoveredEnv.skills;
              activeLimitsConfig = structuredClone(discoveredEnv.limitsConfig);
              Object.assign(config, activeLimitsConfig);
              if (discoveredEnv.activeProfile) {
                config.defaultModel = discoveredEnv.activeProfile.defaultModel;
                config.models = structuredClone(discoveredEnv.activeProfile.models);
                modelConfigs = config.models;
                syncBridgeModels(modelConfigs);
              }
              await loadActivePlugins(true);
              if (discoveredEnv.activeProfile) {
                await pluginRegistry.notifyModelSwitch({
                  profile: {
                    id: discoveredEnv.activeProfile.id,
                    name: discoveredEnv.activeProfile.name,
                    description: discoveredEnv.activeProfile.description,
                    source: discoveredEnv.activeProfile.source,
                    filePath: discoveredEnv.activeProfile.filePath,
                    defaultModel: discoveredEnv.activeProfile.defaultModel,
                    models: discoveredEnv.activeProfile.models,
                    meta: discoveredEnv.activeProfile.meta,
                  },
                  workspace,
                  getLimits: () => structuredClone(activeLimitsConfig),
                  setLimits: applyLimitsPatch,
                  loadLimitsFile,
                });
              }
              syncAdapterChain();
              await connectActiveMcp();
              const nextModelHints = buildModelHints(modelConfigs) ?? {};
              const nextSkillCatalog = getPromptSkillCatalog();
              const validModels = Object.keys(modelConfigs);
              const nextMaxSteps = activeLimitsConfig.maxSteps ?? 0;
              for (const s of sessionManager.values()) {
                s.runner.setCompactConfig(config.compact);
                s.runner.setMaxSteps(nextMaxSteps);
                s.telemetry.setPrices(modelConfigs);
                s.runtime.updateConfig({
                  defaultModel: config.defaultModel,
                  validModels,
                  modelHints: nextModelHints,
                  availableSkills: nextSkillCatalog,
                  limits: activeLimitsConfig.limits,
                });
              }
            } else {
              await loadActivePlugins(true);
              syncAdapterChain();
            }
            notifyResourcesChange();
            return buildResourceStatus();
          },
          expandSkillCommand: async (skillName, taskText) => {
            const match = currentSkills.find(s => s.name === skillName || s.name.toLowerCase() === skillName.toLowerCase());
            if (!match) {
              const names = currentSkills.map(s => s.name).join(', ') || '(none)';
              throw new Error(`Unknown skill "${skillName}". Installed skills: ${names}`);
            }
            return formatSkillUserPrompt(match, taskText);
          },
          exportTraceReport: async (outputPath, targetRunId) => {
            const explicitRunId = typeof targetRunId === 'string' ? targetRunId.trim() : '';
            let targetRunDir: string;
            if (explicitRunId) {
              const live = findLiveSession(explicitRunId);
              if (live) await live.telemetry.flush?.().catch(() => {});
              targetRunDir = live
                ? live.stateDirectory
                : await resolveRunDirectory(explicitRunId, workspace);
            } else {
              if (activeSession) await activeSession.telemetry.flush?.().catch(() => {});
              const focusedDir = getFocusedStateDir();
              targetRunDir = existsSync(join(focusedDir, 'events.jsonl'))
                ? focusedDir
                : await resolveRunDirectory('latest', workspace);
            }
            const report = await analyzeRun(targetRunDir);
            const outFile = outputPath ? resolve(workspace, outputPath) : join(targetRunDir, 'trace.html');
            await writeFile(outFile, renderTraceHtml(report), 'utf8');
            return outFile;
          },
          listPluginCommands: () => pluginRegistry.commands,
          runPluginCommand: async (name, cmdArgs, notify) => {
            const found = pluginRegistry.commands.find(
              c => c.name.toLowerCase() === name.toLowerCase() || c.aliases?.some(a => a.toLowerCase() === name.toLowerCase()),
            );
            if (!found) throw new Error(`Unknown plugin command: /${name}`);
            return found.execute(cmdArgs, {
              workspace,
              activeProfileId: discoveredEnv?.activeProfile?.id,
              getLimits: () => structuredClone(activeLimitsConfig),
              setLimits: applyLimitsPatch,
              loadLimitsFile,
              notify,
            });
          },
          replyQuestion: async (answer, targetRunId) => {
            const session = targetRunId
              ? await ensureHydratedSessionByRunId(targetRunId, true)
              : await ensureHydratedActiveSession();
            if (!session) return;
            if (session.pendingHydratedWaiting) {
              session.pendingHydratedWaiting = false;
              if (activeLimitsConfig.limits) {
                session.runtime.updateConfig({ limits: activeLimitsConfig.limits });
              }
              await trackTurn(session, session.runtime.continueRun(answer, {
                ...(maxTokensOverride === undefined ? {} : { maxTokens: maxTokensOverride }),
                ...(activeLimitsConfig.limits?.maxTurns === undefined ? {} : { maxTurns: activeLimitsConfig.limits.maxTurns }),
                resumedFrom: session.resumedFromRunId,
              }));
              return;
            }
            await trackTurn(session, session.runtime.resume(answer));
          },
          continueRun: async (followUp, overrides) => {
            const explicitRunId = overrides?.runId?.trim();
            const detached = overrides?.detached ?? Boolean(explicitRunId);
            const session = explicitRunId
              ? await ensureHydratedSessionByRunId(explicitRunId, detached)
              : await ensureHydratedActiveSession();
            if (!session) {
              if (overrides?.targetId !== undefined) throw new Error('Cannot target a minion before a run has started');
              return await launchFreshGoal(followUp, { detached });
            }
            if (!pluginRegistry.modelAdapterFactory) {
              const problems = defaultAdapter.preflight();
              if (problems.length) {
                const errEvent = {
                  type: 'model.error',
                  runId: session.runId,
                  timestamp: new Date().toISOString(),
                  data: { error: `Model configuration check failed: ${problems.join('; ')}`, kind: 'auth' },
                };
                if (!detached) emitUiEvent(errEvent);
                else throw new Error(`Model configuration check failed: ${problems.join('; ')}`);
                return session.runId;
              }
            }
            const { runId: _ignoredRunId, detached: _ignoredDetached, ...runtimeOverrides } = overrides ?? {};
            // Sync latest active limits (e.g. maxTurns raised or set to 0) before continuing so previously halted runs are unblocked.
            if (activeLimitsConfig.limits) {
              session.runtime.updateConfig({ limits: activeLimitsConfig.limits });
            }
            const effectiveMaxTokens = runtimeOverrides.maxTokens ?? activeLimitsConfig.limits?.maxTokens;
            const effectiveMaxTurns = runtimeOverrides.maxTurns ?? activeLimitsConfig.limits?.maxTurns;
            const effectiveOnlyTarget = runtimeOverrides.onlyTarget !== undefined
              ? runtimeOverrides.onlyTarget
              : Boolean(runtimeOverrides.targetId && session.finalStatus === 'stopped');
            await trackTurn(session, session.runtime.continueRun(followUp, {
              ...(effectiveMaxTokens === undefined ? {} : { maxTokens: effectiveMaxTokens }),
              ...(effectiveMaxTurns === undefined ? {} : { maxTurns: effectiveMaxTurns }),
              ...(effectiveOnlyTarget ? { onlyTarget: true } : {}),
              ...(session.resumedFromRunId ? { resumedFrom: session.resumedFromRunId } : {}),
              ...runtimeOverrides,
            }));
            return session.runId;
          },
          sendFromUser: (content, targetId, targetRunId) => {
            const target = targetRunId ? findLiveSession(targetRunId) : activeSession;
            if (!target) {
              throw new Error(targetRunId
                ? `Run "${targetRunId}" is not currently live; continue it instead of sending a live note.`
                : 'No active session; start or resume a session before sending a message.');
            }
            target.runtime.sendFromUser(content, targetId);
          },
          stop: (reason, targetRunId) => {
            const target = targetRunId ? findLiveSession(targetRunId) : activeSession;
            target?.runtime.stop(reason ?? 'Interrupted by user');
          },
          stopMinion: async (targetId, reason, targetRunId) => {
            const explicitRunId = targetRunId?.trim();
            const target = explicitRunId ? findLiveSession(explicitRunId) : activeSession;
            if (!target) {
              throw new Error(explicitRunId
                ? `Run "${explicitRunId}" is not currently live.`
                : 'No active session; start or resume a session before stopping a minion.');
            }
            const res = target.runtime.stopMinion(targetId, reason);
            return { ok: true, minionId: res.minionId, wasRunning: res.wasRunning };
          },
          retryMinion: async (targetId, targetRunId) => {
            const explicitRunId = targetRunId?.trim();
            const session = explicitRunId
              ? await ensureHydratedSessionByRunId(explicitRunId, true)
              : await ensureHydratedActiveSession();
            if (!session) {
              throw new Error(explicitRunId
                ? `Run "${explicitRunId}" not found.`
                : 'No active session; start or resume a session before retrying a minion.');
            }
            if (!pluginRegistry.modelAdapterFactory) {
              const problems = defaultAdapter.preflight();
              if (problems.length) {
                throw new Error(`Model configuration check failed: ${problems.join('; ')}`);
              }
            }
            if (activeLimitsConfig.limits) {
              session.runtime.updateConfig({ limits: activeLimitsConfig.limits });
            }
            const resolvedMinion = session.runtime.list().find(
              m => m.id === targetId || m.name === targetId || m.name.toLowerCase() === targetId.toLowerCase(),
            );
            const resolvedMinionId = resolvedMinion?.id ?? targetId;
            const retryPromise = session.runtime.retryMinion(resolvedMinionId);
            if (!session.running) {
              void trackTurn(session, retryPromise).catch(() => { /* handled via runtime/telemetry events */ });
            } else {
              void retryPromise.catch(() => { /* active turn already tracked */ });
            }
            return { ok: true, minionId: resolvedMinionId, runId: session.runId };
          },
          compactMinion: async (targetId, options) => {
            const explicitRunId = options?.runId?.trim();
            const session = explicitRunId
              ? await ensureHydratedSessionByRunId(explicitRunId, true)
              : await ensureHydratedActiveSession();
            if (!session) {
              throw new Error(explicitRunId
                ? `Run "${explicitRunId}" not found.`
                : 'No active session; start or resume a session before compacting context.');
            }
            const resolvedTarget = targetId?.trim()
              || (typeof session.latestPersistedState?.lastUserResponder === 'string' && session.latestPersistedState.lastUserResponder.trim()
                ? session.latestPersistedState.lastUserResponder.trim()
                : undefined)
              || session.runtime.rootId;
            if (!resolvedTarget) {
              throw new Error('Cannot resolve target minion for context compaction.');
            }
            if (activeLimitsConfig.limits) {
              session.runtime.updateConfig({ limits: activeLimitsConfig.limits });
            }
            const compactRes = await session.runtime.compactMinion(resolvedTarget, { resumeAfter: false });
            if (options?.resumeAfter === true && !compactRes.queued) {
              try {
                const retryPromise = session.runtime.retryMinion(compactRes.minionId);
                if (!session.running) {
                  void trackTurn(session, retryPromise).catch(() => { /* handled via runtime/telemetry events */ });
                } else {
                  void retryPromise.catch(() => { /* active turn already tracked */ });
                }
                return { ...compactRes, resumed: true };
              } catch {
                // Member was cleanly idle (nothing interrupted to retry) — compaction itself succeeded.
              }
            }
            return compactRes;
          },
          exportRunArchive: async (targetRunId, directory) => {
            const live = findLiveSession(targetRunId);
            if (live) {
              await live.telemetry.flush?.().catch(() => {});
            }
            return exportRunArchiveFile({
              workspace,
              runId: live?.runId ?? targetRunId,
              ...(directory ? { directory } : live ? { directory: live.stateDirectory } : {}),
              appVersion: CLI_VERSION,
            });
          },
          importRunArchive: async archive => {
            const summary = await importRunArchiveFile({ workspace, archive });
            notifyActiveRuns();
            return summary;
          },
        };

        // Start TUI before runtime.start() so subscribers catch frame-0 runtime.start & root minion.spawn events.
        const tuiPromise = activeTuiHost(bridge);
        if (!isStandbyEntry && activeSession) {
          const initial = activeSession;
          if (hydratedState) {
            const needsUserTextFirst = !goal && (hydratedState.status === 'waiting' || hydratedState.status === 'completed');
            if (!needsUserTextFirst) {
              void trackTurn(initial, initial.runtime.continueRun(goal || undefined, {
                ...(maxTokensOverride === undefined ? {} : { maxTokens: maxTokensOverride }),
                ...(activeLimitsConfig.limits?.maxTurns === undefined ? {} : { maxTurns: activeLimitsConfig.limits.maxTurns }),
                resumedFrom: initial.resumedFromRunId,
              })).catch(() => {});
            }
          } else {
            const instructions = await loadPrimeInstructions(config.promptFile);
            const initialGrants = initial.capabilities.map(({ name, bundle }) => ({
              name,
              delegable: true,
              ...(bundle && !mcpSession?.immediateNames.has(name) && !pluginRegistry.immediateCapabilityNames.has(name) ? { deferred: true } : {}),
            }));
            await initial.runtime.start({
              name: 'orchestrator',
              instructions,
              model: config.defaultModel,
              capabilities: initialGrants,
              initialMessage: goal,
            });
            void trackTurn(initial, initial.runtime.run()).catch(() => {});
          }
        }
        await tuiPromise;
        await sessionManager.stopAll('Interrupted by user');
        if (!activeSession) return 0;
        finalStatus = activeSession.latestResult?.status ?? activeSession.finalStatus;
        return finalStatus === 'completed' ? 0 : 2;
      }

      // Non-TUI / --plain / --verbose execution path
      const resumePointer = hydratedState && resumedDirectory && resumedFromRunId
        ? { directory: resumedDirectory, runId: resumedFromRunId }
        : undefined;
      const initialized = await initRunSession(hydratedState, resumedFromRunId, resumePointer);
      const activeRuntime = initialized.runtime;
      stopListener = () => activeRuntime.stop('Interrupted by user');
      process.once('SIGINT', stopListener);
      process.once('SIGTERM', stopListener);
      let result: RuntimeResult;
      if (hydratedState) {
        let resumeInput = goal || undefined;
        if (!resumeInput && hydratedState.status === 'waiting' && stdin.isTTY) {
          stdout.write(`\n${typeof hydratedState.question === 'string' ? hydratedState.question : 'The team needs your input.'}\n`);
          reader ??= createInterface({ input: stdin, output: stdout });
          resumeInput = await reader.question('> ');
        }
        result = await activeRuntime.continueRun(resumeInput, {
          ...(maxTokensOverride === undefined ? {} : { maxTokens: maxTokensOverride }),
          ...(activeLimitsConfig.limits?.maxTurns === undefined ? {} : { maxTurns: activeLimitsConfig.limits.maxTurns }),
          resumedFrom: resumedFromRunId,
        });
      } else {
        let effectiveGoal = goal;
        if (effectiveGoal.toLowerCase().startsWith('/skill:')) {
          const rest = effectiveGoal.slice('/skill:'.length).trim();
          const sp = rest.indexOf(' ');
          const sName = sp >= 0 ? rest.slice(0, sp).trim() : rest;
          const sTask = sp >= 0 ? rest.slice(sp + 1).trim() : '';
          const match = currentSkills.find(s => s.name === sName || s.name.toLowerCase() === sName.toLowerCase());
          if (!match) throw new Error(`Unknown skill "${sName}"`);
          effectiveGoal = await formatSkillUserPrompt(match, sTask);
        }
        const instructions = await loadPrimeInstructions(config.promptFile);
        const initialGrants = initialized.capabilities.map(({ name, bundle }) => ({
          name,
          delegable: true,
          ...(bundle && !mcpSession?.immediateNames.has(name) && !pluginRegistry.immediateCapabilityNames.has(name) ? { deferred: true } : {}),
        }));
        await activeRuntime.start({
          name: 'orchestrator',
          instructions,
          model: config.defaultModel,
          capabilities: initialGrants,
          initialMessage: effectiveGoal,
        });
        result = await activeRuntime.run();
      }
      while (result.status === 'waiting') {
        stdout.write(`\n${result.question ?? 'The team needs your input.'}\n`);
        if (!stdin.isTTY) {
          finalStatus = 'waiting';
          stderr.write(`Waiting for user input; resume with: clawminions resume "${getFocusedStateDir()}" "<answer>"\n`);
          return 2;
        }
        reader ??= createInterface({ input: stdin, output: stdout });
        const answer = await reader.question('> ');
        result = await activeRuntime.resume(answer);
      }
      finalStatus = result.status;
      stdout.write(`\n${result.output ?? result.reason ?? result.status}\n`);
      return result.status === 'completed' ? 0 : 2;
    } finally {
      reader?.close();
      if (stopListener) {
        process.removeListener('SIGINT', stopListener);
        process.removeListener('SIGTERM', stopListener);
      }
      // Cancel any in-flight deferred MCP connection before closing sessions so late connections never leak child processes.
      mcpConnectSeq++;
      await mcpConnectPromise?.catch(() => {});
      await mcpSession?.close();
      if (activeSession) {
        const summary = activeSession.telemetry.finish();
        await upsertRunIndexEntry(workspace, buildRunSummaryFromState({
          runId: activeSession.runId,
          directory: activeSession.stateDirectory,
          state: activeSession.latestPersistedState,
          totalTokens: summary.usage.totalTokens,
        })).catch(() => {});
        stdout.write(formatRunSummary({
          summary,
          finalStatus,
          logPath: logPathOverride ?? activeSession.runLogPath,
          stateDirectory: activeSession.stateDirectory,
          minionsCount: activeSession.runtime.list().length,
        }));
      }
      await flushRunsIndex(workspace).catch(() => {});
    }
  } finally {
    await pluginRegistry.dispose();
  }
}

function isCliDirectEntry(): boolean {
  if (!process.argv[1]) return false;
  if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) return true;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isCliDirectEntry()) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => { stderr.write(`ClawMinions: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
