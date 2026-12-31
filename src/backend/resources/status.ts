import type { DiscoveredEnvironment } from './environment.js';
import type { McpServerStatus } from '../../capabilities/mcp/index.js';
import type { DiscoveredSkill } from '../../capabilities/skills/index.js';
import type { PluginDescriptor } from '../../plugins/index.js';
import type { ResourceStatusSummary } from '../contracts.js';

export const WORKSPACE_TRUST_REQUIRED = 'Project extensions require local workspace approval. Select the actual project directory and inspect clawminions trust --workspace <path>, then reload.';

export function buildResourceStatus(options: {
  discoveredEnv?: DiscoveredEnvironment;
  explicitConfigPath?: string;
  pluginDescriptors: PluginDescriptor[];
  mcpStatuses: Array<McpServerStatus & { source: 'global' | 'project' | 'config'; enabled: boolean }>;
  currentSkills: DiscoveredSkill[];
}): ResourceStatusSummary {
  const { discoveredEnv, explicitConfigPath, pluginDescriptors, mcpStatuses, currentSkills } = options;
  return {
    globalDir: discoveredEnv?.globalDir,
    projectDir: discoveredEnv?.projectDir,
    activeProfileId: discoveredEnv?.activeProfile?.id ?? 'config',
    activeProfileName: discoveredEnv?.activeProfile?.name ?? explicitConfigPath,
    plugins: pluginDescriptors,
    mcp: mcpStatuses,
    skills: currentSkills.map(s => ({
      name: s.name,
      description: s.description,
      source: s.source,
      enabled: s.enabled,
      ...(s.disableModelInvocation ? { disableModelInvocation: true } : {}),
    })),
    warnings: discoveredEnv?.warnings ?? [],
  };
}
