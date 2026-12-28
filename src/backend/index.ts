import { join, resolve } from 'node:path';
import type { JsonObject } from '../core/types/index.js';
import {
  flushRunsIndex,
  getGlobalClawDir,
  getProjectClawDir,
  loadClawEnvironment,
  loadConfig,
  mergeLimitsConfigs,
  migrateLegacyWorkspaceState,
  type ClawConfig,
  type DiscoveredEnvironment,
} from '../config/index.js';
import type { ClawPlugin, CliRuntimeBridge, CliTuiHost } from '../host/index.js';
import { loadDotEnvFile } from './prompt.js';
import { ResourceCoordinator } from './resource-coordinator.js';
import { RuntimeBridgeController } from './runtime-bridge.js';
import { createRunSession } from './session-factory.js';
import { SessionManager } from './session-manager.js';
import { createSessionObserver } from './session-observer.js';
import type { BackendTurn, LiveSession, PreparedRun } from './session-types.js';

export { DEFAULT_PRIME_PROMPT, buildModelHints, loadDotEnvFile } from './prompt.js';
export { analyzeRun, renderTraceHtml, renderTraceText, resolveRunDirectory } from './trace.js';
export type { BackendTurn, PreparedRun } from './session-types.js';

export interface BackendOptions {
  workspace: string;
  /** Explicit config and plugin paths are relative to cwd. Otherwise discover workspace + global profiles. */
  configPath?: string;
  model?: string;
  snapshot?: string;
  maxTokens?: number;
  pluginPaths?: string[];
  plugins?: ClawPlugin[];
  logPath?: string;
  onLogLine?(body: string): void;
  /** Interactive standby may select a profile or reload resources before the first turn. */
  deferPreflight?: boolean;
  deferMcp?: boolean;
  /** Replay frame zero to hosts that subscribe asynchronously. Off for in-process consumers. */
  bufferInitialEvents?: boolean;
}

export interface Backend {
  readonly bridge: CliRuntimeBridge;
  readonly pluginHost?: CliTuiHost;
  readonly status: string;
  submitGoal(goal: string): Promise<BackendTurn>;
  submitContinuation(runId: string, input?: string): Promise<BackendTurn>;
  prepareInitialRun(resumeTarget?: string): Promise<PreparedRun>;
  close(reason?: string): Promise<void>;
}

async function loadResources(workspace: string, options: BackendOptions, sessionManager: SessionManager) {
  await migrateLegacyWorkspaceState(workspace).catch(() => {});
  await loadDotEnvFile(join(workspace, '.env'));
  await loadDotEnvFile(resolve('.env'));

  let config: ClawConfig;
  let discoveredEnv: DiscoveredEnvironment | undefined;
  if (options.configPath) {
    config = await loadConfig(options.configPath);
  } else {
    await loadDotEnvFile(join(getGlobalClawDir(), '.env'));
    discoveredEnv = await loadClawEnvironment({ workspace, requestedProfileId: options.model });
    const { activeProfile, globalDir, projectDir, settings } = discoveredEnv;
    if (!activeProfile) {
      throw new Error(
        `No model profile found in ${join(globalDir, 'models')} or ${join(projectDir, 'models')}. `
        + 'Create a JSON file there (or pass --config <file>).',
      );
    }
    config = {
      compact: discoveredEnv.compact,
      defaultModel: activeProfile.defaultModel,
      models: structuredClone(activeProfile.models),
      ...discoveredEnv.limitsConfig,
      ...(settings.promptFile ? { promptFile: settings.promptFile } : {}),
    };
  }
  const activeLimitsConfig = mergeLimitsConfigs([
    config,
    options.maxTokens === undefined ? undefined : { limits: { maxTokens: options.maxTokens } },
  ]);
  if (options.maxTokens !== undefined) config.limits = activeLimitsConfig.limits;
  return new ResourceCoordinator({
    workspace, explicitConfigPath: options.configPath, discoveredEnv, config, activeLimitsConfig,
    snapshotMode: options.snapshot, pluginPaths: options.pluginPaths ?? [], inlinePlugins: options.plugins ?? [],
    sessionManager,
  });
}

/** Shared production composition root. No terminal, signal handlers, or presentation host is started here. */
export async function openBackend(options: BackendOptions): Promise<Backend> {
  if (options.configPath !== undefined && !options.configPath.trim()) {
    throw new Error('configPath must not be empty');
  }
  if (options.maxTokens !== undefined && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens < 0)) {
    throw new Error('maxTokens must be a nonnegative integer (0 = unlimited)');
  }
  const workspace = resolve(options.workspace);
  const clawDirectory = getProjectClawDir(workspace);
  const sessionManager = new SessionManager();
  const resources = await loadResources(workspace, options, sessionManager);

  async function initRunSession(
    hydrateFrom?: JsonObject,
    resumedFrom?: string,
    resumeTarget?: { directory: string; runId: string },
  ): Promise<LiveSession> {
    const extensions = resources.acquireExtensions();
    try {
      return await createRunSession({
        clawDirectory,
        workspace,
        config: resources.config,
        activeLimitsConfig: resources.activeLimitsConfig,
        modelConfigs: resources.modelConfigs,
        liveAdapter: resources.liveAdapter,
        pluginRegistry: extensions.pluginRegistry,
        attachments: resources.attachmentStore,
        agentsInstructions: resources.discoveredEnv?.agentsInstructions,
        runsMaxCount: resources.activeLimitsConfig.runsMaxCount,
        withHistory: operation => sessionManager.withHistory(operation),
        register: session => sessionManager.register(session, controller.activeSession?.runId),
        getProtectedRunDirectories: () => controller.getProtectedRunDirectories(),
        createWorkspaceTracker: runId => sessionManager.createTrackerForRun(runId),
        buildTools: extensions.buildTools,
        getPromptSkillCatalog: () => resources.getPromptSkillCatalog(),
        createObserver: (sessionRef, sessionLogPath, runId) => createSessionObserver({
          sessionRef, sessionLogPath, runId,
          logPathOverride: options.logPath,
          onLogLine: options.onLogLine,
          emitPluginEvent: event => resources.pluginRegistry.emitEvent(event),
          emitUiEvent: controller.emitUiEvent,
          emitAnyRunEvent: controller.emitAnyRunEvent,
          isActiveSession: session => session === controller.activeSession,
          notifyActiveRuns: controller.notifyActiveRuns,
        }),
        onPersistState: (sessionRef, state) => {
          resources.pluginRegistry.emitState(state as JsonObject);
          controller.handlePersistState(sessionRef, state);
        },
        releaseExtensions: extensions.release,
      }, hydrateFrom, resumedFrom, resumeTarget);
    } catch (error) {
      extensions.release();
      throw error;
    }
  }

  let controller: RuntimeBridgeController;
  try {
    await resources.initialize();
    resources.validateInitialSnapshot();
    if (!resources.hasCustomModelAdapter && !options.deferPreflight) {
      const problems = resources.defaultAdapter.preflight();
      if (problems.length) {
        throw new Error(
          `Model configuration check failed:\n  - ${problems.join('\n  - ')}\n`
          + 'Set the required API key(s) in your environment or .env, or edit your model profile JSON.',
        );
      }
    }
    await resources.connectMcpAtStartup(Boolean(options.deferMcp));
    controller = new RuntimeBridgeController({
      workspace, clawDirectory, resources, sessionManager, initRunSession,
      bufferInitialEvents: Boolean(options.bufferInitialEvents),
    });
  } catch (error) {
    await resources.shutdown();
    throw error;
  }

  let closing: Promise<void> | undefined;
  async function shutdown(reason: string): Promise<void> {
    try {
      await controller.shutdown(reason);
    } finally {
      await flushRunsIndex(workspace).catch(() => {});
      await resources.shutdown();
    }
  }
  return {
    bridge: controller.bridge,
    pluginHost: resources.pluginRegistry.tuiHost,
    get status() { return controller.finalStatus; },
    submitGoal: goal => controller.submitGoal(goal),
    submitContinuation: (runId, input = '') => controller.submitContinuation(input, { runId, detached: false }),
    prepareInitialRun: target => controller.prepareInitialRun(target),
    close: (reason = 'Backend shutdown') => closing ??= shutdown(reason),
  };
}
