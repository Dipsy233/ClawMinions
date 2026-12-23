import type { DiscoveredEnvironment } from '../config/index.js';
import type { McpServerStatus } from '../capabilities/mcp/index.js';
import type { DiscoveredSkill } from '../capabilities/skills/index.js';
import type { PluginDescriptor, ResourceStatusSummary } from '../host/index.js';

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
