import { open, readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { discoverSkills, type DiscoveredSkill } from '../capabilities/skills/index.js';
import { DEFAULT_COMPACT, type CompactConfig, type JsonObject } from '../core/types/index.js';
import type { RecentRunSummary } from './types.js';
import { loadAgentsInstructions, type AgentsInstructionSource } from './agents-md.js';
import type { DiscoveredMcpEntry, DiscoveredPlugin } from './extensions.js';
import { discoverMcpServers, discoverPlugins } from './extensions.js';
import { loadMergedLimits } from './limits.js';
import { getGlobalClawDir, getProjectClawDir, isRecord, readJsonOptional } from './paths.js';
import { legacyWorkspaceRunsDir, workspaceRunsDir } from '../shared/workspace-paths.js';
import { discoverModelProfiles, type ModelProfile } from './profiles.js';
import { ensureClawHomeScaffold } from './scaffold.js';
import { loadCompact, loadMergedSettings, type ClawSettings } from './settings.js';
import type { ClawLimitsConfig } from './types.js';

export interface DiscoveredEnvironment {
  globalDir: string;
  projectDir: string;
  settings: ClawSettings;
  activeProfileTargetDir: string;
  profiles: ModelProfile[];
  activeProfile?: ModelProfile;
  compact: Required<CompactConfig>;
  limitsConfig: ClawLimitsConfig;
  limitsTargetFile: string;
  plugins: DiscoveredPlugin[];
  mcpServers: DiscoveredMcpEntry[];
  skills: DiscoveredSkill[];
  agentsInstructions?: string;
  agentsSources: AgentsInstructionSource[];
  warnings: string[];
}

/** Discover the full dual-layer (`~/.clawminions` + `<workspace>/.clawminions`) environment. */
export async function loadClawEnvironment(options: {
  workspace: string;
  globalDir?: string;
  requestedProfileId?: string;
  scaffold?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<DiscoveredEnvironment> {
  const env = options.env ?? process.env;
  const globalDir = options.globalDir ? resolve(options.globalDir) : getGlobalClawDir(env);
  const projectDir = getProjectClawDir(options.workspace);

  if (options.scaffold !== false) {
    await ensureClawHomeScaffold(globalDir, { importFromDir: options.workspace });
  }

  const { settings, activeProfileTargetDir } = await loadMergedSettings({ globalDir, projectDir });
  const [compact, modelsRes, limitsRes, plugins, mcpRes, skillsRes, agentsRes] = await Promise.all([
    loadCompact(globalDir, projectDir),
    discoverModelProfiles({ globalDir, projectDir, env }),
    loadMergedLimits({ globalDir, projectDir }),
    discoverPlugins({ globalDir, projectDir, disabledPlugins: settings.disabledPlugins }),
    discoverMcpServers({ globalDir, projectDir, disabledMcp: settings.disabledMcp, env }),
    discoverSkills({
      globalDir: join(globalDir, 'skills'),
      projectDir: join(projectDir, 'skills'),
      disabledSkills: settings.disabledSkills,
    }),
    loadAgentsInstructions({ globalDir, projectDir, workspace: options.workspace }),
  ]);

  const wantedId = options.requestedProfileId?.trim() || settings.activeModelProfile;
  let activeProfile = wantedId
    ? modelsRes.profiles.find(p => p.id === wantedId || p.id.toLowerCase() === wantedId.toLowerCase())
    : undefined;
  if (!activeProfile) {
    activeProfile = modelsRes.profiles.find(p => p.ready && p.id !== 'example')
      ?? modelsRes.profiles.find(p => p.ready)
      ?? modelsRes.profiles[0];
  }

  return {
    globalDir,
    projectDir,
    settings,
    activeProfileTargetDir,
    profiles: modelsRes.profiles,
    activeProfile,
    compact,
    limitsConfig: limitsRes.limitsConfig,
    limitsTargetFile: limitsRes.targetFile,
    plugins,
    mcpServers: mcpRes.servers,
    skills: skillsRes.skills,
    ...(agentsRes.content ? { agentsInstructions: agentsRes.content } : {}),
    agentsSources: agentsRes.sources,
    warnings: [...modelsRes.warnings, ...limitsRes.warnings, ...mcpRes.warnings, ...skillsRes.warnings],
  };
}

async function readStateHeadMeta(statePath: string, fileSize: number): Promise<{ runId?: string; status?: string; goal?: string; totalTokens?: number } | undefined> {
  // Small state.json files are fast to parse directly; for large files (>256KB) read only the header bytes
  // because `runId`, `rootId`, `status`, and `goal` are always serialized before the bulky `minions` histories.
  if (fileSize <= 262_144) {
    const state = await readJsonOptional(statePath);
    if (!state) return undefined;
    const usage = isRecord(state.usage) ? state.usage : undefined;
    return {
      runId: typeof state.runId === 'string' ? state.runId : undefined,
      status: typeof state.status === 'string' ? state.status : undefined,
      goal: typeof state.goal === 'string' ? state.goal : undefined,
      totalTokens: typeof usage?.totalTokens === 'number' ? usage.totalTokens : undefined,
    };
  }
  const fh = await open(statePath, 'r').catch(() => undefined);
  if (!fh) return undefined;
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const head = buf.toString('utf8', 0, bytesRead);
    const extractStr = (key: string): string | undefined => {
      const m = head.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
      if (!m?.[1]) return undefined;
      try { return JSON.parse(`"${m[1]}"`) as string; } catch { return m[1]; }
    };
    const status = extractStr('status');
    const goal = extractStr('goal');
    const runId = extractStr('runId');
    if (status || goal || runId) return { runId, status, goal };
  } finally {
    await fh.close().catch(() => {});
  }
  const fallback = await readJsonOptional(statePath);
  if (!fallback) return undefined;
  const usage = isRecord(fallback.usage) ? fallback.usage : undefined;
  return {
    runId: typeof fallback.runId === 'string' ? fallback.runId : undefined,
    status: typeof fallback.status === 'string' ? fallback.status : undefined,
    goal: typeof fallback.goal === 'string' ? fallback.goal : undefined,
    totalTokens: typeof usage?.totalTokens === 'number' ? usage.totalTokens : undefined,
  };
}

/** List recent `.clawminions/runs/<runId>` entries (with legacy `.claw/runs` fallback) for interactive `/resume`. */
export async function listRecentRuns(workspace: string, maxCount = 12): Promise<RecentRunSummary[]> {
  const roots = [workspaceRunsDir(workspace), legacyWorkspaceRunsDir(workspace)];
  let runsRoot = roots[0]!;
  for (const root of roots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    if (entries.length > 0) { runsRoot = root; break; }
  }
  const entries = await readdir(runsRoot, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter(e => e.isDirectory()).map(e => e.name).sort().reverse().slice(0, maxCount * 2);
  const inspected = await Promise.all(dirs.map(async (name): Promise<RecentRunSummary | null> => {
    const dir = join(runsRoot, name);
    const statePath = join(dir, 'state.json');
    const st = await stat(statePath).catch(() => undefined);
    if (!st || !st.isFile()) return null;
    const [meta, summary] = await Promise.all([
      readStateHeadMeta(statePath, st.size),
      readJsonOptional(join(dir, 'summary.json')),
    ]);
    if (!meta) return null;
    const summaryUsage = isRecord(summary?.usage) ? summary.usage : undefined;
    const totalTokens = typeof summaryUsage?.totalTokens === 'number'
      ? summaryUsage.totalTokens
      : (meta.totalTokens ?? 0);
    return {
      runId: meta.runId || name,
      directory: dir,
      status: meta.status || 'unknown',
      goal: (meta.goal ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
      updatedAt: st.mtime.toISOString(),
      totalTokens,
    };
  }));
  const out: RecentRunSummary[] = [];
  for (const item of inspected) {
    if (!item) continue;
    out.push(item);
    if (out.length >= maxCount) break;
  }
  return out;
}
