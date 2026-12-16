import { resolve } from 'node:path';
import type { DiscoveredEnvironment } from '../config/index.js';
import type { McpServerStatus } from '../capabilities/mcp/index.js';
import type { DiscoveredSkill } from '../capabilities/skills/index.js';
import type { ResourceStatusSummary } from '../host/index.js';

export function buildResourceStatus(options: {
  discoveredEnv?: DiscoveredEnvironment;
  explicitConfigPath?: string;
  pluginLoadDiagnostics: Array<{ id: string; error: string }>;
  cliPluginPaths: string[];
  mcpStatuses: Array<McpServerStatus & { source: 'global' | 'project' | 'config'; enabled: boolean }>;
  currentSkills: DiscoveredSkill[];
}): ResourceStatusSummary {
  const { discoveredEnv, explicitConfigPath, pluginLoadDiagnostics, cliPluginPaths, mcpStatuses, currentSkills } = options;
  return ({
  globalDir: discoveredEnv?.globalDir,
  projectDir: discoveredEnv?.projectDir,
  activeProfileId: discoveredEnv?.activeProfile?.id ?? 'config',
  activeProfileName: discoveredEnv?.activeProfile?.name ?? explicitConfigPath,
  plugins: [
    ...(discoveredEnv?.plugins.map(p => ({
      id: p.id,
      name: p.name,
      source: p.source,
      enabled: p.enabled,
      entryPath: p.entryPath,
      error: pluginLoadDiagnostics.find(d => d.id === p.id)?.error,
    })) ?? []),
    ...cliPluginPaths.map(p => ({
      id: p,
      name: p,
      source: 'cli' as const,
      enabled: true,
      entryPath: resolve(p),
    })),
  ],
  mcp: mcpStatuses,
  skills: currentSkills.map(s => ({
    name: s.name,
    description: s.description,
    source: s.source,
    enabled: s.enabled,
    ...(s.disableModelInvocation ? { disableModelInvocation: true } : {}),
  })),
  warnings: discoveredEnv?.warnings ?? [],
});
}
