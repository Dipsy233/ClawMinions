import { join, resolve } from 'node:path';
import { discoverSkills, type DiscoveredSkill } from '../capabilities/skills/index.js';
import type { CompactConfig } from '../core/types/index.js';
import type { ListRecentRunsOptions, RecentRunSummary } from './types.js';
import { loadAgentsInstructions, type AgentsInstructionSource } from './agents-md.js';
import type { DiscoveredMcpEntry, DiscoveredPlugin } from './extensions.js';
import { discoverMcpServers, discoverPlugins } from './extensions.js';
import { loadMergedLimits } from './limits.js';
import { getGlobalClawDir, getProjectClawDir } from './paths.js';
import { discoverModelProfiles, type ModelProfile } from './profiles.js';
import { queryRunsIndex } from './runs-index.js';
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

export function selectModelProfile(profiles: ModelProfile[], id?: string): ModelProfile | undefined {
  return (id ? profiles.find(p => p.id.toLowerCase() === id.toLowerCase()) : undefined)
    ?? profiles.find(p => p.ready && p.id !== 'example')
    ?? profiles.find(p => p.ready)
    ?? profiles[0];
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

  const requestedId = options.requestedProfileId?.trim();
  if (options.requestedProfileId !== undefined) {
    if (!requestedId) throw new Error('--model must name a model profile ID');
    if (!modelsRes.profiles.some(profile => profile.id.toLowerCase() === requestedId.toLowerCase())) {
      const available = modelsRes.profiles.map(profile => profile.id).join(', ') || '(none)';
      throw new Error(`Unknown model profile "${requestedId}" (--model). Available model profiles: ${available}`);
    }
  }
  const wantedId = requestedId ?? settings.activeModelProfile;
  const activeProfile = selectModelProfile(modelsRes.profiles, wantedId);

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

/**
 * List recent `.clawminions/runs/<runId>` entries (with legacy `.claw/runs` fallback) ordered by `updatedAt` desc.
 * Uses `<workspace>/.clawminions/runs-index.json` when available and rebuilds/reconciles from `meta.json` automatically.
 */
export async function listRecentRuns(
  workspace: string,
  options?: number | ListRecentRunsOptions,
): Promise<RecentRunSummary[]> {
  return queryRunsIndex(workspace, options);
}
