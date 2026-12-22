import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { AttachmentRef, JsonObject, ModelConfig, RuntimeEvent, RuntimeResult } from '../core/types/index.js';
import { runShell } from '../capabilities/workspace/index.js';
import {
  buildRunSummaryFromState,
  exportRunArchive,
  importRunArchive,
  listRecentRuns,
  upsertRunIndexEntry,
  type ClawRunArchiveV1,
  type RecentRunSummary,
} from '../config/index.js';
import type { CliRuntimeBridge } from '../host/index.js';
import type { UserSkinConfig } from '../tui/index.js';
import { APP_VERSION, checkForUpdates } from '../shared/update.js';
import { loadPrimeInstructions } from './prompt.js';
import { loadHydratedState } from './resume.js';
import type { ResourceCoordinator } from './resource-coordinator.js';
import type { SessionManager } from './session-manager.js';
import type { DeferredSession, LiveSession } from './session-types.js';
import { analyzeRun, renderTraceHtml, resolveRunDirectory } from './trace.js';

export interface RuntimeBridgeControllerOptions {
  workspace: string;
  clawDirectory: string;
  useTui: boolean;
  maxTokensOverride?: number;
  cliSkinOverrides?: UserSkinConfig;
  resources: ResourceCoordinator;
  sessionManager: SessionManager;
  initialState?: Record<string, unknown>;
  initRunSession: (
    hydrateFrom?: JsonObject,
    resumedFrom?: string,
    resumeTarget?: { directory: string; runId: string },
    options?: { detached?: boolean },
  ) => Promise<LiveSession>;
}

/** Read and normalize persisted JSONL events from disk, assigning monotonic 1-based sequence numbers. */
export async function readEventsFromDisk(
  dir: string,
  fallbackRunId: string,
): Promise<{ events: Array<RuntimeEvent & { runId?: string; seq?: number }>; lastSeq: number }> {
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
}

/**
 * Owns interactive multi-session focus pointers, event fanout, turn lifecycle tracking,
 * and construction of the `CliRuntimeBridge` surface consumed by TUI & desktop bridges.
 */
export class RuntimeBridgeController {
  readonly bridge: CliRuntimeBridge;

  activeSession?: LiveSession;
  deferredSession?: DeferredSession;
  latestPersistedState?: Record<string, unknown>;
  finalStatus = 'completed';

  private readonly workspace: string;
  private readonly clawDirectory: string;
  private readonly useTui: boolean;
  private readonly maxTokensOverride?: number;
  private readonly resources: ResourceCoordinator;
  private readonly sessionManager: SessionManager;
  private readonly initRunSession: RuntimeBridgeControllerOptions['initRunSession'];

  private readonly tuiEventListeners = new Set<(event: RuntimeEvent & { runId?: string; seq?: number }) => void>();
  private readonly runEventListeners = new Set<(event: RuntimeEvent & { runId?: string; seq?: number }) => void>();
  private readonly tuiStateListeners = new Set<(state: Record<string, unknown>) => void>();
  private readonly runStateListeners = new Set<(runId: string, state: Record<string, unknown>) => void>();
  private readonly activeRunsListeners = new Set<(runIds: string[]) => void>();
  private readonly earlyTuiEvents: Array<RuntimeEvent & { runId?: string; seq?: number }> = [];
  private tuiEventSubscribed = false;
  private readonly bridgeModels: Record<string, {
    inputCostPerMillion?: number;
    outputCostPerMillion?: number;
    cachedInputCostPerMillion?: number;
    cacheWriteCostPerMillion?: number;
    contextWindow?: number;
  }> = {};

  constructor(options: RuntimeBridgeControllerOptions) {
    this.workspace = options.workspace;
    this.clawDirectory = options.clawDirectory;
    this.useTui = options.useTui;
    this.maxTokensOverride = options.maxTokensOverride;
    this.resources = options.resources;
    this.sessionManager = options.sessionManager;
    this.initRunSession = options.initRunSession;
    this.latestPersistedState = options.initialState;

    this.syncBridgeModels(this.resources.modelConfigs);
    this.resources.onModelsChange(models => this.syncBridgeModels(models));
    this.bridge = this.createBridge(options.cliSkinOverrides);
  }

  getFocusedStateDir(): string {
    return this.activeSession?.stateDirectory
      ?? this.deferredSession?.directory
      ?? join(this.clawDirectory, 'runs', 'standby');
  }

  syncFocusedPointers(session?: LiveSession, deferred?: DeferredSession): void {
    this.activeSession = session;
    this.deferredSession = deferred;
    if (session) {
      this.sessionManager.touch(session.runId);
      this.latestPersistedState = session.latestPersistedState;
      this.finalStatus = session.finalStatus;
    } else if (deferred) {
      this.latestPersistedState = deferred.state;
      this.finalStatus = typeof deferred.state.status === 'string' ? deferred.state.status : 'stopped';
    } else {
      this.latestPersistedState = undefined;
      this.finalStatus = 'completed';
    }
  }

  emitUiEvent = (event: RuntimeEvent & { runId?: string; seq?: number }): void => {
    if (!this.useTui) return;
    if (!this.tuiEventSubscribed) {
      this.earlyTuiEvents.push(event);
    } else {
      for (const listener of this.tuiEventListeners) {
        try { listener(event); } catch { /* isolate UI listener errors */ }
      }
    }
  };

  emitAnyRunEvent = (event: RuntimeEvent & { runId?: string; seq?: number }): void => {
    for (const listener of this.runEventListeners) {
      try { listener(event); } catch { /* isolate run event listener errors */ }
    }
  };

  notifyActiveRuns = (): void => {
    const ids = this.sessionManager.listRunningRunIds();
    for (const listener of this.activeRunsListeners) {
      try { listener(ids); } catch { /* isolate UI listener errors */ }
    }
  };

  handlePersistState = (sessionRef: { current?: LiveSession }, state: Record<string, unknown>): void => {
    const owner = sessionRef.current;
    if (owner) {
      owner.latestPersistedState = state;
      for (const listener of this.runStateListeners) {
        try { listener(owner.runId, state); } catch { /* isolate run state listener errors */ }
      }
    }
    if (!owner || owner === this.activeSession) {
      this.latestPersistedState = state;
      for (const listener of this.tuiStateListeners) {
        try { listener(state); } catch { /* isolate UI listener errors */ }
      }
    }
  };

  handleSessionCreated = (session: LiveSession, detached: boolean): void => {
    this.sessionManager.register(session, this.activeSession?.runId);
    if (!detached) {
      this.syncFocusedPointers(session, undefined);
    }
  };

  trackTurn(session: LiveSession, turnPromise: Promise<RuntimeResult>): Promise<RuntimeResult> {
    session.running = true;
    this.sessionManager.touch(session.runId);
    this.notifyActiveRuns();
    const tracked = turnPromise.then(
      async res => {
        session.latestResult = res;
        session.finalStatus = res.status;
        session.running = false;
        if (session === this.activeSession) this.finalStatus = res.status;
        try {
          const summary = await session.telemetry.finish();
          if (session.latestPersistedState) {
            void upsertRunIndexEntry(this.workspace, buildRunSummaryFromState({
              runId: session.runId,
              directory: session.stateDirectory,
              state: session.latestPersistedState,
              totalTokens: summary.usage.totalTokens,
            })).catch(() => {});
          }
        } catch { /* ignore telemetry finish errors during teardown */ }
        this.sessionManager.evictWarmSessions(this.activeSession ? new Set([this.activeSession.runId]) : undefined);
        this.notifyActiveRuns();
        return res;
      },
      err => {
        session.running = false;
        session.finalStatus = 'stopped';
        if (session === this.activeSession) this.finalStatus = 'stopped';
        this.notifyActiveRuns();
        throw err;
      },
    ).finally(() => {
      if (session.activeTurn === tracked) session.activeTurn = undefined;
    });
    session.activeTurn = tracked;
    return tracked;
  }

  private syncBridgeModels(models: Record<string, ModelConfig>): void {
    for (const k of Object.keys(this.bridgeModels)) delete this.bridgeModels[k];
    for (const [alias, cfg] of Object.entries(models)) {
      this.bridgeModels[alias] = {
        ...(cfg.inputCostPerMillion !== undefined ? { inputCostPerMillion: cfg.inputCostPerMillion } : {}),
        ...(cfg.outputCostPerMillion !== undefined ? { outputCostPerMillion: cfg.outputCostPerMillion } : {}),
        ...(cfg.cachedInputCostPerMillion !== undefined ? { cachedInputCostPerMillion: cfg.cachedInputCostPerMillion } : {}),
        ...(cfg.cacheWriteCostPerMillion !== undefined ? { cacheWriteCostPerMillion: cfg.cacheWriteCostPerMillion } : {}),
      };
    }
  }

  private preflightModelCheck(detached: boolean): boolean {
    if (this.resources.hasCustomModelAdapter) return true;
    const problems = this.resources.defaultAdapter.preflight();
    if (!problems.length) return true;
    if (detached) {
      throw new Error(`Model configuration check failed: ${problems.join('; ')}`);
    }
    this.emitUiEvent({
      type: 'model.error',
      timestamp: new Date().toISOString(),
      data: { error: `Model configuration check failed: ${problems.join('; ')}`, kind: 'auth' },
    });
    return false;
  }

  private async ensureHydratedActiveSession(): Promise<LiveSession | undefined> {
    if (this.activeSession) return this.activeSession;
    if (!this.deferredSession) return undefined;
    const target = this.deferredSession;
    const hydrated = await this.initRunSession(
      target.state,
      target.runId,
      { directory: target.directory, runId: target.runId },
    );
    hydrated.pendingHydratedWaiting = target.state.status === 'waiting';
    return hydrated;
  }

  private async ensureHydratedSessionByRunId(targetRunId: string, detached = true): Promise<LiveSession> {
    const existing = this.sessionManager.find(targetRunId);
    if (existing) return existing;
    const loaded = await loadHydratedState(targetRunId, this.workspace);
    const existingById = this.sessionManager.find(loaded.fromRunId);
    if (existingById) return existingById;
    const hydrated = await this.initRunSession(
      loaded.state,
      loaded.fromRunId,
      { directory: loaded.directory, runId: loaded.fromRunId },
      { detached },
    );
    hydrated.pendingHydratedWaiting = loaded.state.status === 'waiting';
    return hydrated;
  }

  private async launchFreshGoal(
    goalText: string,
    options?: { detached?: boolean; attachments?: AttachmentRef[] },
  ): Promise<string | undefined> {
    const detached = options?.detached === true;
    if (!this.preflightModelCheck(detached)) return undefined;
    const session = !detached && this.activeSession && this.activeSession.runtime.list().length === 0
      ? this.activeSession
      : await this.initRunSession(undefined, undefined, undefined, { detached });
    const instructions = await loadPrimeInstructions(this.resources.config.promptFile);
    const initialGrants = this.resources.buildInitialGrants(session.capabilities);
    const effectiveGoal = goalText.trim() || (options?.attachments?.length ? '[Attached image]' : '');
    await session.runtime.start({
      name: 'orchestrator',
      instructions,
      model: this.resources.config.defaultModel,
      capabilities: initialGrants,
      initialMessage: effectiveGoal,
    }, options?.attachments?.length ? { attachments: options.attachments } : undefined);
    void this.trackTurn(session, session.runtime.run()).catch(() => {});
    return session.runId;
  }

  private createBridge(cliSkinOverrides?: UserSkinConfig): CliRuntimeBridge {
    const self = this;
    return {
      workspace: this.workspace,
      get runDir() { return self.getFocusedStateDir(); },
      models: this.bridgeModels,
      ...(cliSkinOverrides ? { cliSkinOverrides } : {}),
      ...(this.resources.config.ui ? { uiConfig: this.resources.config.ui } : {}),
      runCommand: (command, opts) => runShell(
        command,
        { workspace: this.workspace, signal: opts.signal },
        opts.timeoutMs ?? this.resources.activeLimitsConfig.commandTimeoutMs ?? this.resources.config.commandTimeoutMs,
        opts.outputLimit ?? this.resources.activeLimitsConfig.maxOutputChars ?? this.resources.config.maxOutputChars,
      ),
      onEvent: listener => {
        this.tuiEventListeners.add(listener);
        if (!this.tuiEventSubscribed) {
          this.tuiEventSubscribed = true;
          for (const queued of this.earlyTuiEvents.splice(0)) {
            try { listener(queued); } catch { /* isolate UI listener errors */ }
          }
        }
        return () => { this.tuiEventListeners.delete(listener); };
      },
      onRunEvent: listener => {
        this.runEventListeners.add(listener);
        return () => { this.runEventListeners.delete(listener); };
      },
      onState: listener => {
        const hadNone = this.tuiStateListeners.size === 0;
        this.tuiStateListeners.add(listener);
        if (hadNone && this.latestPersistedState !== undefined) {
          try { listener(this.latestPersistedState); } catch { /* isolate UI listener errors */ }
        }
        return () => { this.tuiStateListeners.delete(listener); };
      },
      onRunState: listener => {
        this.runStateListeners.add(listener);
        return () => { this.runStateListeners.delete(listener); };
      },
      getRunSnapshot: async runIdOrDir => {
        const live = this.sessionManager.find(runIdOrDir);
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
        const loaded = await loadHydratedState(runIdOrDir, this.workspace);
        const liveById = this.sessionManager.find(loaded.fromRunId);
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
        const live = this.sessionManager.find(runIdOrDir);
        if (!live) return undefined;
        if (sinceSeq > live.nextEventSeq) return undefined;
        if (sinceSeq === live.nextEventSeq) return [];
        const firstBufferedSeq = live.eventBuffer[0]?.seq;
        if (firstBufferedSeq === undefined) return undefined;
        if (sinceSeq + 1 < firstBufferedSeq) return undefined;
        return live.eventBuffer.filter(ev => typeof ev.seq === 'number' && ev.seq > sinceSeq);
      },
      startGoal: async (nextGoal, options) => this.launchFreshGoal(nextGoal, options),
      startNewSession: async (nextGoal, options) => {
        this.syncFocusedPointers(undefined, undefined);
        if (nextGoal?.trim() || options?.attachments?.length) {
          await this.launchFreshGoal(nextGoal?.trim() ?? '', options);
        }
      },
      listRecentRuns: () => listRecentRuns(this.workspace),
      listActiveRunIds: () => this.sessionManager.listRunningRunIds(),
      onActiveRunsChange: listener => {
        this.activeRunsListeners.add(listener);
        return () => { this.activeRunsListeners.delete(listener); };
      },
      getSessionReplayEvents: runIdOrDir => {
        const live = this.sessionManager.find(runIdOrDir);
        return live ? [...live.eventBuffer] : undefined;
      },
      stopSession: async (runIdOrDir, reason) => {
        const live = this.sessionManager.find(runIdOrDir);
        if (live) {
          const wasFocused = this.activeSession === live;
          await this.sessionManager.stopAndRemove(live.runId, reason ?? 'Session deleted');
          if (wasFocused) this.syncFocusedPointers(undefined, undefined);
          this.notifyActiveRuns();
          return wasFocused;
        }
        if (this.deferredSession && (this.deferredSession.runId === runIdOrDir || this.deferredSession.directory === runIdOrDir)) {
          this.syncFocusedPointers(undefined, undefined);
          return true;
        }
        return false;
      },
      flushSession: async runIdOrDir => {
        const live = this.sessionManager.find(runIdOrDir);
        if (live) await live.telemetry.flush?.().catch(() => {});
      },
      switchSessionToRun: async runIdOrDir => {
        const live = this.sessionManager.find(runIdOrDir);
        if (live) {
          this.syncFocusedPointers(live, undefined);
          if (live.latestPersistedState) {
            for (const listener of this.tuiStateListeners) {
              try { listener(live.latestPersistedState); } catch { /* isolate UI listener errors */ }
            }
          }
          return;
        }
        const loaded = await loadHydratedState(runIdOrDir, this.workspace);
        const liveById = this.sessionManager.find(loaded.fromRunId);
        if (liveById) {
          this.syncFocusedPointers(liveById, undefined);
          if (liveById.latestPersistedState) {
            for (const listener of this.tuiStateListeners) {
              try { listener(liveById.latestPersistedState); } catch { /* isolate UI listener errors */ }
            }
          }
          return;
        }
        const state = loaded.state.status === 'running'
          ? { ...loaded.state, status: 'stopped' as const }
          : loaded.state;
        this.syncFocusedPointers(undefined, {
          runId: loaded.fromRunId,
          directory: loaded.directory,
          state,
        });
        for (const listener of this.tuiStateListeners) {
          try { listener(state); } catch { /* isolate UI listener errors */ }
        }
      },
      listModelProfiles: () => this.resources.buildProfileList(),
      switchModelProfile: async (profileId, options) => {
        const next = await this.resources.switchModelProfile(profileId, options);
        this.syncBridgeModels(this.resources.modelConfigs);
        return next;
      },
      getModelSettings: () => this.resources.getModelSettings(),
      getResourceSettings: () => this.resources.getResourceSettings(),
      getLimitsSettings: () => this.resources.getLimitsSettings(),
      getCompactConfig: () => this.resources.getCompactConfig(),
      updateCompactConfig: (scope, value) => this.resources.updateCompactConfig(scope, value),
      getLimitsConfig: () => structuredClone(this.resources.activeLimitsConfig),
      updateLimitsConfig: (patch, opts) => this.resources.updateLimitsConfig(patch, opts),
      getResourceStatus: () => this.resources.buildResourceStatus(),
      onResourcesChange: listener => this.resources.onResourcesChange(listener),
      toggleResource: (kind, id, explicitEnabled, scope) => this.resources.toggleResource(kind, id, explicitEnabled, scope),
      reloadResources: async options => {
        const next = await this.resources.reloadResources(options);
        this.syncBridgeModels(this.resources.modelConfigs);
        return next;
      },
      getPluginConfig: pluginId => this.resources.getPluginConfig(pluginId),
      updatePluginConfig: (pluginId, scope, values, opts) => this.resources.updatePluginConfig(pluginId, scope, values, opts),
      createPluginScaffold: options => this.resources.createPluginScaffold(options),
      expandSkillCommand: (skillName, taskText) => this.resources.expandSkillCommand(skillName, taskText),
      exportTraceReport: async (outputPath, targetRunId) => {
        const explicitRunId = typeof targetRunId === 'string' ? targetRunId.trim() : '';
        let targetRunDir: string;
        if (explicitRunId) {
          const live = this.sessionManager.find(explicitRunId);
          if (live) await live.telemetry.flush?.().catch(() => {});
          targetRunDir = live
            ? live.stateDirectory
            : await resolveRunDirectory(explicitRunId, this.workspace);
        } else {
          if (this.activeSession) await this.activeSession.telemetry.flush?.().catch(() => {});
          const focusedDir = this.getFocusedStateDir();
          targetRunDir = existsSync(join(focusedDir, 'events.jsonl'))
            ? focusedDir
            : await resolveRunDirectory('latest', this.workspace);
        }
        const report = await analyzeRun(targetRunDir);
        const outFile = outputPath ? resolve(this.workspace, outputPath) : join(targetRunDir, 'trace.html');
        await writeFile(outFile, renderTraceHtml(report), 'utf8');
        return outFile;
      },
      exportRunArchive: async (targetRunId, directory): Promise<ClawRunArchiveV1> => {
        const live = this.sessionManager.find(targetRunId);
        if (live) await live.telemetry.flush?.().catch(() => {});
        return exportRunArchive({
          workspace: this.workspace,
          runId: live?.runId ?? targetRunId,
          directory: directory ?? live?.stateDirectory,
          appVersion: APP_VERSION,
        });
      },
      importRunArchive: async (archive): Promise<RecentRunSummary> => {
        const summary = await importRunArchive({ workspace: this.workspace, archive });
        this.notifyActiveRuns();
        return summary;
      },
      checkForUpdates: () => checkForUpdates(),
      listPluginCommands: () => this.resources.pluginRegistry.commands,
      runPluginCommand: (name, cmdArgs, notify) => this.resources.runPluginCommand(name, cmdArgs, notify),
      stageAttachment: async input => {
        if (input.bytes instanceof Uint8Array && input.bytes.length > 0) {
          return this.resources.attachmentStore.stageBytes(input.bytes, {
            name: input.name,
            mime: input.mime,
            caption: input.caption,
          });
        }
        if (typeof input.path === 'string' && input.path.trim()) {
          return this.resources.attachmentStore.resolveInput(input.path, {
            caption: input.caption,
          });
        }
        throw new Error('stageAttachment requires either a non-empty path or bytes');
      },
      readAttachment: idOrUri => this.resources.attachmentStore.readBytes(idOrUri),
      replyQuestion: async (answer, targetRunId, attachments) => {
        const session = targetRunId
          ? await this.ensureHydratedSessionByRunId(targetRunId, true)
          : await this.ensureHydratedActiveSession();
        if (!session) return;
        const effectiveAnswer = answer.trim() ? answer : (attachments?.length ? '[Attached image]' : answer);
        if (session.pendingHydratedWaiting) {
          session.pendingHydratedWaiting = false;
          if (this.resources.activeLimitsConfig.limits) {
            session.runtime.updateConfig({ limits: this.resources.activeLimitsConfig.limits });
          }
          await this.trackTurn(session, session.runtime.continueRun(effectiveAnswer, {
            ...(this.maxTokensOverride === undefined ? {} : { maxTokens: this.maxTokensOverride }),
            ...(this.resources.activeLimitsConfig.limits?.maxTurns !== undefined
              ? { maxTurns: this.resources.activeLimitsConfig.limits.maxTurns }
              : {}),
            resumedFrom: session.resumedFromRunId,
            ...(attachments?.length ? { attachments } : {}),
          }));
          return;
        }
        await this.trackTurn(session, session.runtime.resume(effectiveAnswer, attachments));
      },
      continueRun: async (followUp, overrides) => {
        const { runId, completion } = await this.bridge.submitContinuation!(followUp, overrides);
        await completion;
        return runId;
      },
      submitContinuation: async (followUp, overrides) => {
        const targeted = overrides?.targetId !== undefined || overrides?.targetIds !== undefined;
        const explicitRunId = overrides?.runId?.trim();
        const detached = overrides?.detached ?? Boolean(explicitRunId);
        const session = explicitRunId
          ? await this.ensureHydratedSessionByRunId(explicitRunId, detached)
          : await this.ensureHydratedActiveSession();
        if (!session) {
          if (targeted) throw new Error('Cannot target a minion before a run has started');
          return { runId: await this.launchFreshGoal(followUp, { detached, attachments: overrides?.attachments }) };
        }
        if (session.running && overrides?.targetIds !== undefined) {
          throw new Error('Run is already active; send a live note instead of continuing it');
        }
        if (!this.preflightModelCheck(detached || targeted)) return { runId: session.runId };
        const { runId: _ignoredRunId, detached: _ignoredDetached, ...runtimeOverrides } = overrides ?? {};
        if (this.resources.activeLimitsConfig.limits) {
          session.runtime.updateConfig({ limits: this.resources.activeLimitsConfig.limits });
        }
        const { completion } = await session.runtime.beginContinuation(followUp, {
          ...(session.resumedFromRunId ? { resumedFrom: session.resumedFromRunId } : {}),
          ...runtimeOverrides,
          onlyTarget: runtimeOverrides.onlyTarget ?? targeted,
        });
        return { runId: session.runId, completion: this.trackTurn(session, completion) };
      },
      sendFromUser: (content, recipients, targetRunId, attachments) => {
        const target = targetRunId ? this.sessionManager.find(targetRunId) : this.activeSession;
        if (!target) {
          throw new Error(targetRunId
            ? `Run "${targetRunId}" is not currently live; continue it instead of sending a live note.`
            : 'No active session; start or resume a session before sending a message.');
        }
        target.runtime.sendFromUser(content, recipients, attachments);
      },
      stop: (reason, targetRunId) => {
        const target = targetRunId ? this.sessionManager.find(targetRunId) : this.activeSession;
        target?.runtime.stop(reason ?? 'Interrupted by user');
      },
      stopMinion: async (targetId, reason, targetRunId) => {
        const explicitRunId = targetRunId?.trim();
        const session = explicitRunId ? this.sessionManager.find(explicitRunId) : this.activeSession;
        if (!session) {
          throw new Error(explicitRunId
            ? `Run "${explicitRunId}" is not currently live.`
            : 'No active session to stop minion.');
        }
        const res = session.runtime.stopMinion(targetId, reason);
        return { ok: true, minionId: res.minionId, wasRunning: res.wasRunning };
      },
      retryMinion: async (targetId, targetRunId) => {
        const explicitRunId = targetRunId?.trim();
        const session = explicitRunId
          ? await this.ensureHydratedSessionByRunId(explicitRunId, true)
          : await this.ensureHydratedActiveSession();
        if (!session) {
          throw new Error(explicitRunId
            ? `Run "${explicitRunId}" not found.`
            : 'No active session to retry minion.');
        }
        if (!this.preflightModelCheck(true)) {
          return { ok: false, minionId: targetId, runId: session.runId };
        }
        if (this.resources.activeLimitsConfig.limits) {
          session.runtime.updateConfig({ limits: this.resources.activeLimitsConfig.limits });
        }
        const resolvedMinionId = session.runtime.list().find(
          m => m.id === targetId || m.name === targetId,
        )?.id ?? targetId;
        const turn = session.runtime.retryMinion(targetId);
        void this.trackTurn(session, turn).catch(() => {});
        return { ok: true, minionId: resolvedMinionId, runId: session.runId };
      },
      compactMinion: async (targetId, options) => {
        const explicitRunId = options?.runId?.trim();
        const session = explicitRunId
          ? await this.ensureHydratedSessionByRunId(explicitRunId, true)
          : await this.ensureHydratedActiveSession();
        if (!session) {
          throw new Error(explicitRunId
            ? `Run "${explicitRunId}" not found.`
            : 'No active session to compact minion.');
        }
        const rawTarget = targetId?.trim();
        const fallbackResponder = typeof session.latestPersistedState?.lastUserResponder === 'string'
          ? session.latestPersistedState.lastUserResponder
          : undefined;
        const resolvedTarget = rawTarget || fallbackResponder || session.runtime.rootId;
        if (!resolvedTarget) {
          throw new Error('Session has not started yet.');
        }
        if (this.resources.activeLimitsConfig.limits) {
          session.runtime.updateConfig({ limits: this.resources.activeLimitsConfig.limits });
        }
        const compactRes = await session.runtime.compactMinion(resolvedTarget, { resumeAfter: false });
        if (options?.resumeAfter && !compactRes.queued) {
          try {
            const turn = session.runtime.retryMinion(compactRes.minionId);
            void this.trackTurn(session, turn).catch(() => {});
            return { ...compactRes, resumed: true };
          } catch {
            return compactRes;
          }
        }
        return compactRes;
      },
    };
  }
}
