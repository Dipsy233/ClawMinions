#!/usr/bin/env node
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stderr, stdin, stdout } from 'node:process';
import type { AttachmentRef, JsonObject } from '../core/types/index.js';
import {
  flushRunsIndex,
  getGlobalClawDir,
  getProjectClawDir,
  loadClawEnvironment,
  loadConfig,
  mergeLimitsConfigs,
  migrateLegacyWorkspaceState,
  type ClawConfig,
  type ClawLimitsConfig,
  type DiscoveredEnvironment,
} from '../config/index.js';
import { type CliTuiHost } from '../host/index.js';
import { APP_VERSION } from '../shared/update.js';
import { launchCliTui, loadUserSkinConfig, watchRunTui } from '../tui/index.js';
import { hasHelpOrVersion, parseCliArgs } from './args.js';
import { help } from './help.js';
import { runHeadlessCli } from './headless-runner.js';
import { loadDotEnvFile, loadPrimeInstructions, type MainOptions } from './prompt.js';
import { ResourceCoordinator } from './resource-coordinator.js';
import { loadHydratedState } from './resume.js';
import { RuntimeBridgeController } from './runtime-bridge.js';
import { createRunSession } from './session-factory.js';
import { SessionManager } from './session-manager.js';
import { createSessionObserver } from './session-observer.js';
import type { LiveSession } from './session-types.js';
import { analyzeRun, renderTraceHtml, renderTraceText, resolveRunDirectory } from './trace.js';
import { runCliUpdate } from './update.js';

export { DEFAULT_PRIME_PROMPT, buildModelHints, loadDotEnvFile, type MainOptions } from './prompt.js';
export { analyzeRun, renderTraceHtml, renderTraceText, resolveRunDirectory };

const CLI_VERSION = APP_VERSION;

export async function main(args = process.argv.slice(2), mainOptions: MainOptions = {}): Promise<number> {
  const earlyExit = hasHelpOrVersion(args);
  if (earlyExit === 'help') { stdout.write(help); return 0; }
  if (earlyExit === 'version') { stdout.write(`clawminions v${CLI_VERSION}\n`); return 0; }

  const parsed = parseCliArgs(args);
  const {
    mode,
    configPath: explicitConfigPath,
    modelProfile: requestedModelProfile,
    workspace,
    snapshotMode,
    maxTokensOverride,
    logPathOverride,
    htmlPath,
    skinArg,
    avatarOverride,
    charsetOverride,
    noBell,
    watchSpeed,
    dumpPanel,
    dashboard,
    verbose,
    plain,
    checkOnly,
    force,
    pluginPaths: cliPluginPaths,
    attachPaths: cliAttachPaths,
    positional,
  } = parsed;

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

  if (mode === 'run' && !goal && cliAttachPaths.length === 0 && !useTui) {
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

  let resources: ResourceCoordinator | undefined;
  const sessionManager = new SessionManager();

  try {
    let config: ClawConfig;
    let discoveredEnv: DiscoveredEnvironment | undefined;
    let activeLimitsConfig: ClawLimitsConfig;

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
      });
      activeLimitsConfig = discoveredEnv.limitsConfig;
      if (!discoveredEnv.activeProfile) {
        const defaultModelsDir = join(discoveredEnv.globalDir, 'models');
        throw new Error(
          `No model profile found in ${defaultModelsDir} or ${join(discoveredEnv.projectDir, 'models')}. `
          + 'Create a JSON file there (or pass --config <file>).',
        );
      }
      config = {
        compact: discoveredEnv.compact,
        defaultModel: discoveredEnv.activeProfile.defaultModel,
        models: structuredClone(discoveredEnv.activeProfile.models),
        ...activeLimitsConfig,
        ...(discoveredEnv.settings.promptFile ? { promptFile: discoveredEnv.settings.promptFile } : {}),
      };
    }

    if (maxTokensOverride !== undefined) {
      activeLimitsConfig = mergeLimitsConfigs([
        activeLimitsConfig,
        { limits: { maxTokens: maxTokensOverride, warnTokens: maxTokensOverride > 0 ? Math.floor(maxTokensOverride * 0.8) : 0 } },
      ]);
      config.limits = activeLimitsConfig.limits;
    }

    resources = new ResourceCoordinator({
      workspace,
      explicitConfigPath,
      discoveredEnv,
      config,
      activeLimitsConfig,
      snapshotMode,
      cliPluginPaths,
      inlinePlugins: mainOptions.plugins ?? [],
      sessionManager,
    });
    await resources.initialize();
    resources.validateInitialSnapshot();

    const initialAttachments: AttachmentRef[] = [];
    for (const rawAttachPath of cliAttachPaths) {
      const resolvedInput = isAbsolutePathOrUri(rawAttachPath) ? rawAttachPath : resolve(process.cwd(), rawAttachPath);
      initialAttachments.push(await resources.attachmentStore.resolveInput(resolvedInput));
    }

    // Strict preflight upfront unless entering zero-arg interactive standby (where user can run /model or /reload first).
    const isStandbyEntry = useTui && mode === 'run' && !goal && initialAttachments.length === 0;
    if (!resources.hasCustomModelAdapter && !isStandbyEntry) {
      const problems = resources.defaultAdapter.preflight();
      if (problems.length) {
        throw new Error(
          `Model configuration check failed:\n  - ${problems.join('\n  - ')}\n`
          + 'Set the required API key(s) in your environment or .env, or edit your model profile JSON.',
        );
      }
    }

    let hydratedState: JsonObject | undefined;
    let resumedFromRunId: string | undefined;
    let resumedDirectory: string | undefined;
    if (resumeTarget) {
      const loaded = await loadHydratedState(resumeTarget, workspace);
      hydratedState = loaded.state;
      resumedFromRunId = loaded.fromRunId;
      resumedDirectory = loaded.directory;
    }

    await resources.connectMcpAtStartup(Boolean(mainOptions.deferMcp && useTui));

    const clawDirectory = getProjectClawDir(workspace);
    if (logPathOverride) mkdirSync(dirname(logPathOverride), { recursive: true });

    const cliSkinOverrides = (skinArg || avatarOverride || charsetOverride || noBell || dashboard)
      ? await loadUserSkinConfig({
        workspace,
        skinArg,
        avatarOverride,
        charsetOverride,
        noBell,
        ...(dashboard ? { layout: 'dashboard' as const } : {}),
      })
      : undefined;

    const activeTuiHost: CliTuiHost = mainOptions.tui
      ?? resources.pluginRegistry.tuiHost
      ?? (bridge => launchCliTui(bridge, cliSkinOverrides));

    let bridgeController: RuntimeBridgeController | undefined;
    const initRunSession = (
      hydrateFrom?: JsonObject,
      resumedFrom?: string,
      resumeTargetInfo?: { directory: string; runId: string },
    ): Promise<LiveSession> => {
      const res = resources!;
      const extensions = res.acquireExtensions();
      return createRunSession({
        clawDirectory,
        workspace,
        config: res.config,
        activeLimitsConfig: res.activeLimitsConfig,
        modelConfigs: res.modelConfigs,
        liveAdapter: res.liveAdapter,
        pluginRegistry: extensions.pluginRegistry,
        attachments: res.attachmentStore,
        ...(resumedFrom ? { resumedFromRunId: resumedFrom } : {}),
        ...(res.discoveredEnv?.agentsInstructions ? { agentsInstructions: res.discoveredEnv.agentsInstructions } : {}),
        ...(res.activeLimitsConfig.runsMaxCount !== undefined ? { runsMaxCount: res.activeLimitsConfig.runsMaxCount } : {}),
        getProtectedRunDirectories: () => sessionManager.getProtectedRunDirectories(bridgeController?.activeSession?.runId),
        createWorkspaceTracker: targetRunId => sessionManager.createTrackerForRun(targetRunId),
        buildTools: extensions.buildTools,
        getPromptSkillCatalog: () => res.getPromptSkillCatalog(),
        createObserver: (sessionRef, logPath, observerRunId) => createSessionObserver({
          sessionRef,
          sessionLogPath: logPath,
          logPathOverride,
          runId: observerRunId,
          verbose,
          emitPluginEvent: event => { res.pluginRegistry.emitEvent(event); },
          emitUiEvent: event => { bridgeController?.emitUiEvent(event); },
          emitAnyRunEvent: event => { bridgeController?.emitAnyRunEvent(event); },
          isActiveSession: session => session === bridgeController?.activeSession,
          notifyActiveRuns: () => { bridgeController?.notifyActiveRuns(); },
        }),
        onPersistState: (sessionRef, state) => {
          res.pluginRegistry.emitState(state as JsonObject);
          bridgeController?.handlePersistState(sessionRef, state);
        },
        releaseExtensions: extensions.release,
      }, hydrateFrom, resumedFrom, resumeTargetInfo).catch(error => {
        extensions.release();
        throw error;
      });
    };

    if (useTui) {
      bridgeController = new RuntimeBridgeController({
        workspace,
        clawDirectory,
        useTui,
        resources,
        sessionManager,
        initialState: hydratedState,
        initRunSession,
      });

      if (!isStandbyEntry) {
        const resumePointer = hydratedState && resumedDirectory && resumedFromRunId
          ? { directory: resumedDirectory, runId: resumedFromRunId }
          : undefined;
        bridgeController.handleSessionCreated(await initRunSession(hydratedState, resumedFromRunId, resumePointer), false);
      }

      const bridge = bridgeController.bridge;
      // Start TUI before runtime.start() so subscribers catch frame-0 runtime.start & root minion.spawn events.
      const tuiPromise = activeTuiHost(bridge);
      const initial = bridgeController.activeSession;
      if (!isStandbyEntry && initial) {
        const { activeLimitsConfig, config } = resources;
        const controller = bridgeController;
        await sessionManager.withReservation(initial, async () => {
          if (hydratedState) {
            const needsUserTextFirst = !goal && initialAttachments.length === 0
              && (hydratedState.status === 'waiting' || hydratedState.status === 'completed');
            if (!needsUserTextFirst) {
              const { completion } = await initial.runtime.beginContinuation(goal || undefined, {
                ...(maxTokensOverride === undefined ? {} : { maxTokens: maxTokensOverride }),
                ...(activeLimitsConfig.limits?.maxTurns !== undefined
                  ? { maxTurns: activeLimitsConfig.limits.maxTurns }
                  : {}),
                resumedFrom: resumedFromRunId,
                ...(initialAttachments.length ? { attachments: initialAttachments } : {}),
              });
              void controller.trackTurn(initial, completion).catch(() => {});
            }
          } else {
            const instructions = await loadPrimeInstructions(config.promptFile);
            const { initialGrants } = initial;
            await initial.runtime.start({
              name: 'orchestrator',
              instructions,
              model: config.defaultModel,
              capabilities: initialGrants,
              initialMessage: goal || (initialAttachments.length ? '[Attached image]' : ''),
            }, initialAttachments.length ? { attachments: initialAttachments } : undefined);
            void controller.trackTurn(initial, initial.runtime.run()).catch(() => {});
          }
        });
      }

      await tuiPromise;
      await sessionManager.stopAll('Interrupted by user');
      const focused = bridgeController.activeSession;
      const finalStatus = focused?.finalStatus ?? bridgeController.finalStatus;
      return finalStatus === 'completed' ? 0 : finalStatus === 'waiting' || finalStatus === 'stopped' ? 2 : 1;
    }

    const exitCode = await runHeadlessCli({
      goal,
      ...(initialAttachments.length ? { initialAttachments } : {}),
      hydratedState,
      resumedFromRunId,
      resumedDirectory,
      maxTokensOverride,
      logPathOverride,
      isInteractive,
      verbose,
      resources,
      initRunSession: async (state, from, target) => {
        const session = await initRunSession(state, from, target);
        sessionManager.register(session);
        return session;
      },
    });
    return exitCode;
  } finally {
    if (sessionManager.size && [...sessionManager.values()].some(s => s.activeTurn)) {
      await sessionManager.stopAll('CLI shutdown');
    }
    await flushRunsIndex(workspace).catch(() => {});
    await resources?.shutdown();
  }
}

function isAbsolutePathOrUri(input: string): boolean {
  const trimmed = input.trim();
  return trimmed.startsWith('attachment://') || resolve(trimmed) === trimmed || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('/');
}

function isCliDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    const resolvedEntry = existsSync(entry) ? realpathSync(entry) : resolve(entry);
    const resolvedSelf = existsSync(selfPath) ? realpathSync(selfPath) : resolve(selfPath);
    return resolvedEntry === resolvedSelf || pathToFileURL(resolvedEntry).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isCliDirectEntry()) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    stderr.write(`ClawMinions: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
