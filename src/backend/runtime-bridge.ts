import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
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
import { APP_VERSION, checkForUpdates } from '../shared/update.js';
import { loadPrimeInstructions } from './prompt.js';
import { loadHydratedState, readEventsFromDisk } from './resume.js';
import type { ResourceCoordinator } from './resource-coordinator.js';
import type { SessionManager } from './session-manager.js';
import type { BackendTurn, DeferredSession, LiveSession, PreparedRun } from './session-types.js';
import { analyzeRun, renderTraceHtml, resolveRunDirectory } from './trace.js';

type FollowUpOptions = Parameters<CliRuntimeBridge['continueRun']>[1];

export interface RuntimeBridgeControllerOptions {
  workspace: string;
  clawDirectory: string;
  bufferInitialEvents: boolean;
  resources: ResourceCoordinator;
  sessionManager: SessionManager;
  initRunSession: (
    hydrateFrom?: JsonObject,
    resumedFrom?: string,
    resumeTarget?: { directory: string; runId: string },
  ) => Promise<LiveSession>;
}

export { readEventsFromDisk } from './resume.js';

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
  private readonly submissions = new Set<Promise<unknown>>();
  private closed = false;
  private readonly resources: ResourceCoordinator;
  private readonly sessionManager: SessionManager;
  private readonly initRunSession: RuntimeBridgeControllerOptions['initRunSession'];
  private readonly hydrating = new Map<string, { directory: string; pending: Promise<LiveSession> }>();
  private readonly removing = new Set<{ target: string }>();
  private readonly trackedDrives = new WeakMap<Promise<RuntimeResult>, Promise<RuntimeResult>>();

  private readonly tuiEventListeners = new Set<(event: RuntimeEvent & { runId?: string; seq?: number }) => void>();
  private readonly runEventListeners = new Set<(event: RuntimeEvent & { runId?: string; seq?: number }) => void>();
  private readonly tuiStateListeners = new Set<(state: Record<string, unknown>) => void>();
  private readonly runStateListeners = new Set<(runId: string, state: Record<string, unknown>) => void>();
  private readonly activeRunsListeners = new Set<(runIds: string[]) => void>();
  private readonly earlyTuiEvents: Array<RuntimeEvent & { runId?: string; seq?: number }> = [];
  private tuiEventSubscribed: boolean;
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
    this.tuiEventSubscribed = !options.bufferInitialEvents;
    this.resources = options.resources;
    this.sessionManager = options.sessionManager;
    this.initRunSession = options.initRunSession;

    this.syncBridgeModels(this.resources.modelConfigs);
    this.resources.onModelsChange(models => this.syncBridgeModels(models));
    this.bridge = this.createBridge();
  }

  getFocusedStateDir(): string {
    return this.activeSession?.stateDirectory
      ?? this.deferredSession?.directory
      ?? join(this.clawDirectory, 'runs', 'standby');
  }

  getProtectedRunDirectories(): string[] {
    const resident = this.sessionManager.getProtectedRunDirectories(this.activeSession?.runId);
    return [
      ...resident,
      ...this.sessionManager.getFlushingDirectories(),
      ...[...this.hydrating.values()].map(item => item.directory),
      ...(this.deferredSession ? [this.deferredSession.directory] : []),
    ];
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
    // A member retry can join an already tracked team drive.
    const existing = this.trackedDrives.get(turnPromise);
    if (existing) return existing;
    const wasRunning = session.running;
    session.running = true;
    this.sessionManager.touch(session.runId);
    const tracked = turnPromise.then(
      async res => {
        if (session.activeTurn !== tracked) return res;
        session.latestResult = res;
        session.finalStatus = res.status;
        if (session === this.activeSession) this.finalStatus = res.status;
        try {
          const summary = await session.telemetry.finish();
          if (session.latestPersistedState) {
            void upsertRunIndexEntry(this.workspace, buildRunSummaryFromState({
              runId: session.runId,
              directory: session.stateDirectory,
              state: session.latestPersistedState,
              totalTokens: summary.cumulativeUsage?.totalTokens ?? summary.usage.totalTokens,
            })).catch(() => {});
          }
        } catch (error) {
          // The ledger itself is unavailable: notify live subscribers without trying to append to it.
          const event = {
            type: 'runtime.persistence_error', ephemeral: true, runId: session.runId,
            timestamp: new Date().toISOString(), data: { error: error instanceof Error ? error.message : String(error) },
          };
          this.emitAnyRunEvent(event);
          if (session === this.activeSession) this.emitUiEvent(event);
          throw error;
        }
        return res;
      },
      err => {
        if (session.activeTurn !== tracked) throw err;
        session.finalStatus = 'stopped';
        if (session === this.activeSession) this.finalStatus = 'stopped';
        throw err;
      },
    ).finally(() => {
      if (session.activeTurn !== tracked) return;
      session.running = false;
      session.settling = false;
      session.activeTurn = undefined;
      this.sessionManager.evictWarmSessions(this.activeSession ? new Set([this.activeSession.runId]) : undefined);
      this.notifyActiveRuns();
    });
    this.trackedDrives.set(turnPromise, tracked);
    session.activeTurn = tracked;
    // ACK-only clients need not observe completion; clients awaiting it still see rejection.
    void tracked.catch(() => {});
    if (!wasRunning) this.notifyActiveRuns();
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

  private preflightModelCheck(detached: boolean): void {
    if (this.resources.hasCustomModelAdapter) return;
    const problems = this.resources.defaultAdapter.preflight();
    if (!problems.length) return;
    const error = `Model configuration check failed: ${problems.join('; ')}`;
    if (!detached) this.emitUiEvent({
      type: 'model.error',
      timestamp: new Date().toISOString(),
      data: { error, kind: 'auth' },
    });
    throw new Error(error);
  }

  private assertNotRemoving(runId: string, directory: string): void {
    for (const { target } of this.removing) {
      if (this.sessionManager.matches(target, runId, directory)) throw new Error(`Run "${runId}" is closing`);
    }
  }

  private async loadState(target: string) {
    const loaded = await loadHydratedState(target, this.workspace);
    this.assertNotRemoving(loaded.fromRunId, loaded.directory);
    return loaded;
  }

  /** Resolve aliases under the GC lock; replay and tool creation can run outside it. */
  private async openSession(target: string): Promise<LiveSession> {
    const live = this.sessionManager.find(target);
    if (live) return live;
    const { pending } = await this.sessionManager.withLoadHistory(target, async () => {
      const { state, directory, fromRunId: runId } = await this.loadState(target);
      const current = this.sessionManager.find(runId) ?? this.sessionManager.find(directory);
      if (current) return { pending: Promise.resolve(current) };
      for (const [id, item] of this.hydrating) {
        if (id === runId || this.sessionManager.matches(directory, id, item.directory)) return item;
      }
      // Return a wrapper instead of awaiting the factory: publication also takes the history lock.
      const pending = this.initRunSession(state, runId, { directory, runId }).then(session => {
        this.handleSessionCreated(session, true);
        return session;
      }).finally(() => { this.hydrating.delete(runId); });
      const item = { pending, directory };
      this.hydrating.set(runId, item);
      return item;
    });
    return pending;
  }

  /** Run IDs, directory aliases and deferred focus must share one runtime and one ledger writer. */
  private withSession<T>(
    targetRunId: string | undefined,
    detached: boolean,
    action: string,
    submit: (session: LiveSession) => Promise<T>,
  ): Promise<T> {
    return this.accept(() => this.resolveAndSubmit(targetRunId, detached, action, submit));
  }

  private async resolveAndSubmit<T>(
    targetRunId: string | undefined,
    detached: boolean,
    action: string,
    submit: (session: LiveSession) => Promise<T>,
  ): Promise<T> {
    const focused = this.activeSession;
    const deferred = this.deferredSession;
    const target = targetRunId || deferred?.runId;
    let session = target ? this.sessionManager.find(target) : focused;
    if (!session) {
      if (!target) throw new Error(`No active session to ${action}.`);
      session = await this.openSession(targetRunId || deferred!.directory);
    }
    this.assertNotRemoving(session.runId, session.stateDirectory);
    this.sessionManager.assertOpen(session);
    if (!detached && this.activeSession === focused && this.deferredSession === deferred) {
      this.syncFocusedPointers(session);
    }
    return this.sessionManager.withReservation(session, async () => {
      // Event callbacks can submit the next turn before the previous state/ledger is durable.
      if (session.settling && session.activeTurn) await session.activeTurn;
      // Cold initialization or settlement can outlive shutdown's cancellation pass.
      if (this.closed) throw new Error('Backend is closed');
      this.sessionManager.assertOpen(session);
      return submit(session);
    });
  }

  /** Track acceptance separately from execution: opening/hydrating can race shutdown. */
  private async accept<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('Backend is closed');
    const pending = operation();
    this.submissions.add(pending);
    try {
      return await pending;
    } finally {
      this.submissions.delete(pending);
    }
  }

  async shutdown(reason: string): Promise<void> {
    this.closed = true;
    // Interrupt current drives first (a queued continuation may itself await one).
    await this.sessionManager.stopAll(reason);
    if (this.submissions.size) await Promise.allSettled(this.submissions);
    if (this.sessionManager.listRunningRunIds().length) await this.sessionManager.stopAll(reason);
  }

  private acceptedTurn(session: LiveSession, drive: Promise<RuntimeResult>, previous?: Set<string>): BackendTurn {
    const completion = this.trackTurn(session, drive).then(result => ({
      ...result,
      messages: session.runtime.getUserMessages().filter(message => !previous?.has(message.id)),
    }));
    // A UI may only need the ACK. Awaiting completion still observes any ledger failure.
    void completion.catch(() => {});
    return { runId: session.runId, runDir: session.stateDirectory, completion };
  }

  private async start(session: LiveSession, goal: string, attachments?: AttachmentRef[], preparedPrompt?: string): Promise<BackendTurn> {
    const instructions = preparedPrompt ?? await loadPrimeInstructions(this.resources.config.promptFile);
    await session.runtime.start({
      name: 'orchestrator',
      instructions,
      model: this.resources.config.defaultModel,
      capabilities: session.initialGrants,
      initialMessage: goal.trim() || (attachments?.length ? '[Attached image]' : ''),
    }, attachments?.length ? { attachments } : undefined);
    return this.acceptedTurn(session, session.runtime.run());
  }

  submitGoal(goal: string, options?: { detached?: boolean; attachments?: AttachmentRef[] }): Promise<BackendTurn> {
    return this.accept(async () => {
      const detached = options?.detached === true;
      this.preflightModelCheck(detached);
      const instructions = await loadPrimeInstructions(this.resources.config.promptFile);
      const session = await this.initRunSession();
      this.handleSessionCreated(session, detached);
      return this.sessionManager.withReservation(session, () => this.start(session, goal, options?.attachments, instructions));
    });
  }

  submitContinuation(input: string, overrides?: FollowUpOptions): Promise<BackendTurn> {
    const targeted = overrides?.targetId !== undefined || overrides?.targetIds !== undefined;
    const explicitRunId = overrides?.runId?.trim();
    const detached = overrides?.detached ?? Boolean(explicitRunId);
    if (!explicitRunId && !this.activeSession && !this.deferredSession) {
      if (targeted) return Promise.reject(new Error('Cannot target a minion before a run has started'));
      return this.submitGoal(input, { detached, attachments: overrides?.attachments });
    }
    return this.withSession(explicitRunId, detached, 'continue a run', async session => {
      if (session.running && targeted) {
        throw new Error('Run is already active; send a live note instead of continuing it');
      }
      this.preflightModelCheck(detached || targeted);
      const { runId: _ignoredRunId, detached: _ignoredDetached, ...runtimeOverrides } = overrides ?? {};
      if (this.resources.activeLimitsConfig.limits) {
        session.runtime.updateConfig({ limits: this.resources.activeLimitsConfig.limits });
      }
      // Continuation can keep or reset the inbox; neither length nor text identifies new mail.
      const previous = new Set(session.runtime.getUserMessages().map(message => message.id));
      const { completion } = await session.runtime.beginContinuation(input, {
        ...(session.resumedFromRunId ? { resumedFrom: session.resumedFromRunId } : {}),
        ...runtimeOverrides,
        onlyTarget: runtimeOverrides.onlyTarget ?? targeted,
      });
      session.pendingHydratedWaiting = false;
      return this.acceptedTurn(session, completion, previous);
    });
  }

  private submitAnswer(answer: string, targetRunId?: string, attachments?: AttachmentRef[]): Promise<BackendTurn> {
    return this.withSession(targetRunId, Boolean(targetRunId), 'answer a question', async session => {
      this.preflightModelCheck(Boolean(targetRunId));
      if (this.resources.activeLimitsConfig.limits) {
        session.runtime.updateConfig({ limits: this.resources.activeLimitsConfig.limits });
      }
      const previous = new Set(session.runtime.getUserMessages().map(message => message.id));
      const { completion } = await session.runtime.beginResume(
        answer, attachments, session.pendingHydratedWaiting ? session.resumedFromRunId : undefined,
      );
      session.pendingHydratedWaiting = false;
      return this.acceptedTurn(session, completion, previous);
    });
  }

  /** Bind the initial run before a host subscribes, but do not dispatch its first event yet. */
  prepareInitialRun(resumeTarget?: string): Promise<PreparedRun> {
    return this.accept(async () => {
      const session = resumeTarget ? await this.openSession(resumeTarget) : await this.initRunSession();
      this.assertNotRemoving(session.runId, session.stateDirectory);
      if (resumeTarget) this.sessionManager.assertOpen(session);
      this.handleSessionCreated(session, false);
      const { runId, runtime, telemetry, stateDirectory, runLogPath } = session;
      return {
        status: resumeTarget ? session.finalStatus : undefined,
        get hasUserMessages() { return runtime.getUserMessages().length > 0; },
        question: typeof session.latestPersistedState?.question === 'string' ? session.latestPersistedState.question : undefined,
        submit: (input = '', attachments?: AttachmentRef[]) => resumeTarget
          ? this.submitContinuation(input, { runId, detached: false, attachments })
          : this.accept(() => this.sessionManager.withReservation(session, () => this.start(session, input, attachments))),
        answer: (input: string) => this.submitAnswer(input, runId),
        stop: (reason: string) => runtime.stop(reason),
        settle: () => {
          this.sessionManager.assertOpen(session);
          return this.acceptedTurn(session, runtime.run());
        },
        summary: () => ({
          summary: telemetry.summary(), logPath: runLogPath, stateDirectory, minionsCount: runtime.list().length,
        }),
      };
    });
  }

  private createBridge(): CliRuntimeBridge {
    const self = this;
    return {
      workspace: this.workspace,
      get runDir() { return self.getFocusedStateDir(); },
      models: this.bridgeModels,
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
      startGoal: async (nextGoal, options) => (await this.submitGoal(nextGoal, options)).runId,
      startNewSession: async (nextGoal, options) => {
        this.syncFocusedPointers(undefined, undefined);
        if (nextGoal?.trim() || options?.attachments?.length) {
          await this.submitGoal(nextGoal?.trim() ?? '', options);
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
      stopSession: async (target, reason) => {
        const marker = { target };
        this.removing.add(marker);
        const deferred = this.deferredSession;
        try {
          if (!this.sessionManager.find(target)) {
            // A cold lookup that has not yet resolved its aliases will see the marker.
            // An already started hydration must finish before its directory can be removed.
            const loading = await this.sessionManager.withHistory(async () => {
              for (const [runId, item] of this.hydrating) {
                if (this.sessionManager.matches(target, runId, item.directory)) return item;
              }
            });
            await loading?.pending.catch(() => {});
          }
          const removed = await this.sessionManager.stopAndRemove(target, reason ?? 'Session deleted');
          const focused = Boolean(removed && this.activeSession === removed)
            || Boolean(deferred && this.deferredSession === deferred
              && this.sessionManager.matches(target, deferred.runId, deferred.directory));
          if (focused) this.syncFocusedPointers(undefined, undefined);
          if (removed) this.notifyActiveRuns();
          return focused;
        } finally {
          this.removing.delete(marker);
        }
      },
      flushSession: async runIdOrDir => {
        const live = this.sessionManager.find(runIdOrDir);
        if (live) await this.sessionManager.flush(live);
      },
      switchSessionToRun: async runIdOrDir => {
        const focusLive = (session: LiveSession) => {
          this.assertNotRemoving(session.runId, session.stateDirectory);
          this.sessionManager.assertOpen(session);
          this.syncFocusedPointers(session);
          if (session.latestPersistedState) {
            for (const listener of this.tuiStateListeners) {
              try { listener(session.latestPersistedState); } catch { /* isolate UI listener errors */ }
            }
          }
        };
        const live = this.sessionManager.find(runIdOrDir);
        if (live) return focusLive(live);
        return this.sessionManager.withLoadHistory(runIdOrDir, async () => {
          const loaded = await this.loadState(runIdOrDir);
          const liveById = this.sessionManager.find(loaded.fromRunId);
          if (liveById) return focusLive(liveById);
          const state = loaded.state.status === 'running'
            ? { ...loaded.state, status: 'stopped' as const }
            : loaded.state;
          this.syncFocusedPointers(undefined, { runId: loaded.fromRunId, directory: loaded.directory, state });
          for (const listener of this.tuiStateListeners) {
            try { listener(state); } catch { /* isolate UI listener errors */ }
          }
        });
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
          if (live) await this.sessionManager.flush(live);
          targetRunDir = live
            ? live.stateDirectory
            : await resolveRunDirectory(explicitRunId, this.workspace);
        } else {
          if (this.activeSession) await this.sessionManager.flush(this.activeSession);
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
        if (live) await this.sessionManager.flush(live);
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
        const { completion } = await this.bridge.submitAnswer!(answer, targetRunId, attachments);
        await completion;
      },
      submitAnswer: (answer, targetRunId, attachments) => this.submitAnswer(answer, targetRunId, attachments),
      continueRun: async (followUp, overrides) => {
        const { runId, completion } = await this.bridge.submitContinuation!(followUp, overrides);
        await completion;
        return runId;
      },
      submitContinuation: (followUp, overrides) => this.submitContinuation(followUp, overrides),
      sendFromUser: (content, recipients, targetRunId, attachments) => {
        const target = targetRunId ? this.sessionManager.find(targetRunId) : this.activeSession;
        if (!target) {
          throw new Error(targetRunId
            ? `Run "${targetRunId}" is not currently live; continue it instead of sending a live note.`
            : 'No active session; start or resume a session before sending a message.');
        }
        this.sessionManager.assertOpen(target);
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
        return this.withSession(explicitRunId, Boolean(explicitRunId), 'retry minion', async session => {
          this.preflightModelCheck(true);
          if (this.resources.activeLimitsConfig.limits) {
            session.runtime.updateConfig({ limits: this.resources.activeLimitsConfig.limits });
          }
          const { minionId, completion } = await session.runtime.beginRetryMinion(targetId);
          this.trackTurn(session, completion);
          return { ok: true, minionId, runId: session.runId };
        });
      },
      compactMinion: async (targetId, options) => {
        const explicitRunId = options?.runId?.trim();
        return this.withSession(explicitRunId, Boolean(explicitRunId), 'compact minion', async session => {
          const rawTarget = targetId?.trim();
          const resolvedTarget = rawTarget || session.runtime.rootId;
          if (!resolvedTarget) {
            throw new Error('Session has not started yet.');
          }
          if (this.resources.activeLimitsConfig.limits) {
            session.runtime.updateConfig({ limits: this.resources.activeLimitsConfig.limits });
          }
          const compactRes = await session.runtime.compactMinion(resolvedTarget, { resumeAfter: options?.resumeAfter });
          if (compactRes.resumed) this.trackTurn(session, session.runtime.run());
          return compactRes;
        });
      },
    };
  }
}
