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
  buildCapabilitiesList(tracker: WorkspaceTrackerPort): Capability[];
  getPromptSkillCatalog(): Array<{ name: string; description: string }>;
  createObserver(sessionRef: { current?: LiveSession }, logPath: string, runId: string): (event: RuntimeEvent & { runId?: string; seq?: number }) => void;
  onPersistState(sessionRef: { current?: LiveSession }, state: Record<string, unknown>): void;
  onSessionCreated(session: LiveSession): void;
  runsMaxCount?: number;
  agentsInstructions?: string;
  getProtectedRunDirectories?: () => string[];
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

async function loadPriorEventsForHydration(
  runDirectory: string,
  runId: string,
): Promise<{ events: Array<RuntimeEvent & { runId?: string; seq?: number }>; lastSeq: number }> {
  try {
    const raw = await readFile(join(runDirectory, 'events.jsonl'), 'utf8');
    const parsed: Array<RuntimeEvent & { runId?: string; seq?: number }> = [];
    let nextSeq = 0;
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const item = JSON.parse(trimmed) as RuntimeEvent & { runId?: string; seq?: number };
        if (!item || typeof item !== 'object' || typeof item.type !== 'string') continue;
        nextSeq = typeof item.seq === 'number' && Number.isSafeInteger(item.seq) && item.seq > nextSeq
          ? item.seq
          : nextSeq + 1;
        parsed.push({
          ...item,
          runId: item.runId || runId,
          seq: nextSeq,
        });
      } catch {
        /* ignore malformed trailing line */
      }
    }
    const buffered = parsed.length > 4000 ? parsed.slice(parsed.length - 4000) : parsed;
    return { events: buffered, lastSeq: nextSeq };
  } catch {
    return { events: [], lastSeq: 0 };
  }
}

/** Create a fresh (or hydrated) LiveSession with telemetry, workspace tracker, runner, runtime, and observers. */
export async function createRunSession(
  host: RunSessionInitHost,
  hydrateFrom?: JsonObject,
  resumedFrom?: string,
  resumeTarget?: { directory: string; runId: string },
): Promise<LiveSession> {
  const { clawDirectory, workspace, config, activeLimitsConfig, modelConfigs, liveAdapter, pluginRegistry } = host;
  const resumeDir = hydrateFrom && resumeTarget ? resumeTarget.directory : undefined;
  const nextRunId = resumeDir && resumeTarget
    ? resumeTarget.runId
    : `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
  const nextStateDir = resumeDir ?? join(clawDirectory, 'runs', nextRunId);
  const nextRunLogPath = join(nextStateDir, 'run.log');
  const [seedSummary, priorEvents] = resumeDir
    ? await Promise.all([
        loadSeedSummary(nextStateDir, nextRunId),
        loadPriorEventsForHydration(nextStateDir, nextRunId),
      ])
    : [undefined, { events: [], lastSeq: 0 }];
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
  const createdAtIso = new Date().toISOString();
  let lastIndexKey = '';
  let lastIndexWriteMs = 0;
  const syncRunIndex = (state: Record<string, unknown>, force = false): void => {
    const summary = buildRunSummaryFromState({
      runId: nextRunId,
      directory: nextStateDir,
      state,
      createdAt: createdAtIso,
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
  const activeTelemetry = new FileTelemetry(
    nextStateDir,
    modelConfigs,
    host.createObserver(sessionRef, nextRunLogPath, nextRunId),
    {
      runId: nextRunId,
      ...(seedSummary ? { seedSummary } : {}),
      ...(priorUsage ? { priorUsage } : {}),
      onPersistState: state => {
        host.onPersistState(sessionRef, state);
        syncRunIndex(state);
      },
    },
  );
  await writeFileAtomic(
    join(clawDirectory, 'latest.json'),
    `${JSON.stringify({ runId: nextRunId, directory: nextStateDir }, null, 2)}\n`,
  );
  if (hydrateFrom) {
    syncRunIndex(hydrateFrom, true);
  }
  if (!resumeDir && host.runsMaxCount !== undefined && host.runsMaxCount > 0) {
    await pruneOldRuns(workspace, {
      maxRuns: host.runsMaxCount,
      keepRunIds: [nextRunId],
      keepDirectories: [...(host.getProtectedRunDirectories?.() ?? []), nextStateDir],
    }).catch(() => {});
  }

  const workspaceTracker = host.createWorkspaceTracker
    ? host.createWorkspaceTracker(nextRunId)
    : new WorkspaceTracker();
  if (hydrateFrom?.touchedByMinion) workspaceTracker.hydrateTouched(hydrateFrom.touchedByMinion);
  const capabilities = host.buildCapabilitiesList(workspaceTracker);
  const modelHints = buildModelHints(modelConfigs);
  const defaultRunner = new LlmRunner(liveAdapter, {
    compact: config.compact,
    maxSteps: activeLimitsConfig.maxSteps ?? config.maxSteps,
    maxStalledSteps: activeLimitsConfig.maxStalledSteps ?? config.maxStalledSteps,
    ...(host.attachments ? { attachments: host.attachments } : {}),
  });
  const runner = pluginRegistry.buildRunner(defaultRunner, liveAdapter, config);
  const skillCatalog = host.getPromptSkillCatalog();
  const workspaceOverview = hydrateFrom ? undefined : await buildWorkspaceOverview(workspace).catch(() => undefined);
  const runtimeOptions = {
    workspace,
    runner,
    capabilities,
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
    persistState: (state: JsonObject) => activeTelemetry.persistStateAsync(state),
  };
  const nextRuntime = hydrateFrom ? Runtime.hydrate(hydrateFrom, runtimeOptions) : new Runtime(runtimeOptions);
  const session: LiveSession = {
    runId: nextRunId,
    stateDirectory: nextStateDir,
    runLogPath: nextRunLogPath,
    telemetry: activeTelemetry,
    runtime: nextRuntime,
    runner: defaultRunner,
    capabilities,
    latestPersistedState: hydrateFrom,
    pendingHydratedWaiting: Boolean(hydrateFrom && hydrateFrom.status === 'waiting'),
    resumedFromRunId: resumedFrom ?? host.resumedFromRunId,
    finalStatus: hydrateFrom && typeof hydrateFrom.status === 'string' ? hydrateFrom.status : 'stopped',
    running: false,
    nextEventSeq: priorEvents.lastSeq,
    eventBuffer: priorEvents.events,
  };
  sessionRef.current = session;
  host.onSessionCreated(session);
  return session;
}
