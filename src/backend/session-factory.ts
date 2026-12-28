import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FileTelemetry, type LedgerSummary } from '../adapters/telemetry/index.js';
import { buildWorkspaceOverview, WorkspaceTracker, type WorkspaceTrackerPort } from '../capabilities/workspace/index.js';
import type { AttachmentResolver, Capability, JsonObject, ModelAdapter, ModelConfig, RuntimeEvent, Usage } from '../core/types/index.js';
import { Runtime } from '../core/runtime/index.js';
import {
  buildRunSummaryFromState,
  pruneOldRuns,
  upsertRunIndexEntry,
  writeFileAtomic,
  type ClawConfig,
  type ClawLimitsConfig,
} from '../config/index.js';
import type { PluginRegistry } from '../host/index.js';
import { LlmRunner } from '../runners/llm-loop/index.js';
import { buildModelHints } from './prompt.js';
import { readEventsFromDisk } from './resume.js';
import type { LiveSession } from './session-types.js';

export interface RunSessionInitHost {
  clawDirectory: string;
  workspace: string;
  config: ClawConfig;
  activeLimitsConfig: ClawLimitsConfig;
  modelConfigs: Record<string, ModelConfig>;
  liveAdapter: ModelAdapter;
  pluginRegistry: PluginRegistry;
  attachments?: AttachmentResolver;
  resumedFromRunId?: string;
  createWorkspaceTracker?(runId: string): WorkspaceTrackerPort;
  buildTools(tracker: WorkspaceTrackerPort): { capabilities: Capability[]; initialGrants: LiveSession['initialGrants'] };
  getPromptSkillCatalog(): Array<{ name: string; description: string }>;
  createObserver(sessionRef: { current?: LiveSession }, logPath: string, runId: string): (event: RuntimeEvent & { runId?: string; seq?: number }) => void;
  onPersistState(sessionRef: { current?: LiveSession }, state: Record<string, unknown>): void;
  releaseExtensions(): void;
  runsMaxCount?: number;
  agentsInstructions?: string;
  getProtectedRunDirectories?: () => string[];
  withHistory?<T>(operation: () => Promise<T>): Promise<T>;
  register?(session: LiveSession): void;
}

async function loadSeedSummary(runDirectory: string, runId: string): Promise<LedgerSummary | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(runDirectory, 'summary.json'), 'utf8')) as LedgerSummary;
    if (!parsed || typeof parsed !== 'object') return undefined;
    if (parsed.runId && parsed.runId !== runId) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/** Create a fresh (or hydrated) LiveSession with telemetry, workspace tracker, runner, runtime, and observers. */
export async function createRunSession(
  host: RunSessionInitHost,
  hydrateFrom?: JsonObject,
  resumedFrom?: string,
  resumeTarget?: { directory: string; runId: string },
): Promise<LiveSession> {
  const { clawDirectory, workspace } = host;
  const resumeDir = hydrateFrom && resumeTarget ? resumeTarget.directory : undefined;
  const nextRunId = resumeDir && resumeTarget
    ? resumeTarget.runId
    : `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
  const nextStateDir = resumeDir ?? join(clawDirectory, 'runs', nextRunId);
  const [seedSummary, priorEvents] = resumeDir
    ? await Promise.all([
        loadSeedSummary(nextStateDir, nextRunId),
        readEventsFromDisk(nextStateDir, nextRunId, 4000),
      ])
    : [undefined, { events: [], lastSeq: 0 }];
  const workspaceOverview = hydrateFrom ? undefined : await buildWorkspaceOverview(workspace).catch(() => undefined);
  // Keep slow preparation outside the history queue. From mkdir through registration,
  // no other GC may see a fresh directory without its owner.
  const create = () => openPreparedSession(host, {
    nextRunId, nextStateDir, resumeDir, hydrateFrom, resumedFrom, seedSummary, priorEvents, workspaceOverview,
  });
  return host.withHistory ? host.withHistory(create) : create();
}

async function openPreparedSession(host: RunSessionInitHost, prepared: {
  nextRunId: string;
  nextStateDir: string;
  resumeDir?: string;
  hydrateFrom?: JsonObject;
  resumedFrom?: string;
  seedSummary?: LedgerSummary;
  priorEvents: Awaited<ReturnType<typeof readEventsFromDisk>>;
  workspaceOverview?: string;
}): Promise<LiveSession> {
  const { clawDirectory, workspace, config, activeLimitsConfig, modelConfigs, liveAdapter, pluginRegistry } = host;
  const { nextRunId, nextStateDir, resumeDir, hydrateFrom, resumedFrom, seedSummary, priorEvents, workspaceOverview } = prepared;
  const nextRunLogPath = join(nextStateDir, 'run.log');
  const workspaceTracker = host.createWorkspaceTracker
    ? host.createWorkspaceTracker(nextRunId)
    : new WorkspaceTracker();
  if (hydrateFrom?.touchedByMinion) workspaceTracker.hydrateTouched(hydrateFrom.touchedByMinion);
  const { capabilities, initialGrants } = host.buildTools(workspaceTracker);
  const priorUsage = (
    !seedSummary
    && hydrateFrom
    && hydrateFrom.status !== 'completed'
    && hydrateFrom.usage
    && typeof hydrateFrom.usage === 'object'
    && !Array.isArray(hydrateFrom.usage)
  )
    ? hydrateFrom.usage as Usage
    : undefined;
  const sessionRef: { current?: LiveSession } = {};
  let lastIndexKey = '';
  let lastIndexWriteMs = 0;
  const syncRunIndex = (state: Record<string, unknown>, force = false): void => {
    const ledger = activeTelemetry.summary();
    const summary = buildRunSummaryFromState({
      totalTokens: (ledger.cumulativeUsage ?? ledger.usage).totalTokens,
      runId: nextRunId,
      directory: nextStateDir,
      state,
      createdAt: activeTelemetry.createdAt,
    });
    const key = `${summary.status}|${summary.goal}|${summary.totalTokens}|${summary.minions ?? 0}|${summary.lastPreview ?? ''}`;
    const nowMs = Date.now();
    // Always write immediately on status transitions or forced finish; throttle noisy mid-turn updates to 1s.
    const statusChanged = !lastIndexKey.startsWith(`${summary.status}|`);
    if (!force && !statusChanged && (key === lastIndexKey || nowMs - lastIndexWriteMs < 1000)) {
      return;
    }
    lastIndexKey = key;
    lastIndexWriteMs = nowMs;
    void upsertRunIndexEntry(workspace, summary).catch(() => {});
  };
  let published = Boolean(hydrateFrom);
  const publish = async () => {
    await writeFileAtomic(
      join(clawDirectory, 'latest.json'),
      `${JSON.stringify({ runId: nextRunId, directory: nextStateDir }, null, 2)}\n`,
    );
    if (!resumeDir && host.runsMaxCount !== undefined && host.runsMaxCount > 0) {
      await pruneOldRuns(workspace, {
        maxRuns: host.runsMaxCount,
        keepRunIds: [nextRunId],
        keepDirectories: [...(host.getProtectedRunDirectories?.() ?? []), nextStateDir],
      }).catch(() => {});
    }
  };
  const activeTelemetry = new FileTelemetry(
    nextStateDir,
    modelConfigs,
    host.createObserver(sessionRef, nextRunLogPath, nextRunId),
    {
      runId: nextRunId,
      ...(seedSummary ? { seedSummary } : {}),
      ...(priorUsage ? { priorUsage } : {}),
    },
  );
  const modelHints = buildModelHints(modelConfigs);
  const defaultRunner = new LlmRunner(liveAdapter, {
    compact: config.compact,
    maxSteps: activeLimitsConfig.maxSteps ?? config.maxSteps,
    maxStalledSteps: activeLimitsConfig.maxStalledSteps ?? config.maxStalledSteps,
    ...(host.attachments ? { attachments: host.attachments } : {}),
  });
  const runner = pluginRegistry.buildRunner(defaultRunner, liveAdapter, config);
  const skillCatalog = host.getPromptSkillCatalog();
  const runtimeOptions = {
    workspace,
    runner,
    capabilities,
    defaultSend: !config.promptFile,
    telemetry: activeTelemetry,
    limits: activeLimitsConfig.limits ?? config.limits,
    concurrencyScope: 'request' as const,
    defaultModel: config.defaultModel,
    validModels: Object.keys(modelConfigs),
    ...(modelHints ? { modelHints } : {}),
    ...(skillCatalog.length ? { availableSkills: skillCatalog } : {}),
    ...(workspaceOverview ? { workspaceOverview } : {}),
    ...(host.agentsInstructions ? { agentsInstructions: host.agentsInstructions } : {}),
    touchedFiles: (id: string) => workspaceTracker.touchedFiles(id),
    persistState: async (state: JsonObject) => {
      // Runtime already detached this snapshot. Share it internally and copy only at plugin/UI boundaries.
      const saving = activeTelemetry.persistStateAsync(state);
      if (published) syncRunIndex(state);
      host.onPersistState(sessionRef, { ...state, runId: nextRunId });
      await saving;
      // A prepared run may never start (e.g. missing prompt). Only a durable first
      // snapshot is allowed to replace latest or prune an older recoverable run.
      if (!published && state.rootId) {
        await (host.withHistory ? host.withHistory(publish) : publish());
        published = true;
        syncRunIndex(state, true);
      }
    },
  };
  const nextRuntime = hydrateFrom ? Runtime.hydrate(hydrateFrom, runtimeOptions) : new Runtime(runtimeOptions);
  const session: LiveSession = {
    runId: nextRunId,
    stateDirectory: nextStateDir,
    runLogPath: nextRunLogPath,
    telemetry: activeTelemetry,
    runtime: nextRuntime,
    runner: defaultRunner,
    initialGrants,
    releaseExtensions: host.releaseExtensions,
    latestPersistedState: hydrateFrom,
    pendingHydratedWaiting: Boolean(hydrateFrom && hydrateFrom.status === 'waiting'),
    resumedFromRunId: resumedFrom ?? host.resumedFromRunId,
    finalStatus: hydrateFrom && typeof hydrateFrom.status === 'string' ? hydrateFrom.status : 'stopped',
    running: false,
    nextEventSeq: priorEvents.lastSeq,
    eventBuffer: priorEvents.events,
  };
  sessionRef.current = session;
  if (hydrateFrom) {
    await publish();
    syncRunIndex(hydrateFrom, true);
  }
  host.register?.(session);
  return session;
}
