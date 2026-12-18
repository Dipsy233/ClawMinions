import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FileTelemetry, type LedgerSummary } from '../adapters/telemetry/index.js';
import { buildWorkspaceOverview, WorkspaceTracker } from '../capabilities/workspace/index.js';
import type { Capability, JsonObject, ModelAdapter, ModelConfig, RuntimeEvent, Usage } from '../core/types/index.js';
import { Runtime } from '../core/runtime/index.js';
import { pruneOldRuns, type ClawConfig, type ClawLimitsConfig } from '../config/index.js';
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
  resumedFromRunId?: string;
  buildCapabilitiesList(tracker: WorkspaceTracker): Capability[];
  getPromptSkillCatalog(): Array<{ name: string; description: string }>;
  createObserver(sessionRef: { current?: LiveSession }, logPath: string, runId: string): (event: RuntimeEvent & { runId?: string }) => void;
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
  const seedSummary = resumeDir ? await loadSeedSummary(nextStateDir, nextRunId) : undefined;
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
  const activeTelemetry = new FileTelemetry(
    nextStateDir,
    modelConfigs,
    host.createObserver(sessionRef, nextRunLogPath, nextRunId),
    {
      runId: nextRunId,
      ...(seedSummary ? { seedSummary } : {}),
      ...(priorUsage ? { priorUsage } : {}),
      onPersistState: state => host.onPersistState(sessionRef, state),
    },
  );
  await writeFile(join(clawDirectory, 'latest.json'), `${JSON.stringify({ runId: nextRunId, directory: nextStateDir }, null, 2)}\n`, 'utf8');
  if (!resumeDir && host.runsMaxCount !== undefined && host.runsMaxCount > 0) {
    await pruneOldRuns(workspace, {
      maxRuns: host.runsMaxCount,
      keepRunIds: [nextRunId],
      keepDirectories: [...(host.getProtectedRunDirectories?.() ?? []), nextStateDir],
    }).catch(() => {});
  }

  const workspaceTracker = new WorkspaceTracker();
  if (hydrateFrom?.touchedByMinion) workspaceTracker.hydrateTouched(hydrateFrom.touchedByMinion);
  const capabilities = host.buildCapabilitiesList(workspaceTracker);
  const modelHints = buildModelHints(modelConfigs);
  const defaultRunner = new LlmRunner(liveAdapter, {
    compact: config.compact,
    maxSteps: activeLimitsConfig.maxSteps ?? config.maxSteps,
    maxStalledSteps: activeLimitsConfig.maxStalledSteps ?? config.maxStalledSteps,
  });
  const runner = pluginRegistry.buildRunner(defaultRunner, liveAdapter, config);
  const skillCatalog = host.getPromptSkillCatalog();
  const workspaceOverview = hydrateFrom ? undefined : await buildWorkspaceOverview(workspace).catch(() => undefined);
  const runtimeOptions = {
    workspace,
    runner,
    capabilities,
    telemetry: activeTelemetry,
    limits: activeLimitsConfig.limits,
    concurrencyScope: 'request' as const,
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
    eventBuffer: [],
  };
  sessionRef.current = session;
  host.onSessionCreated(session);
  return session;
}
