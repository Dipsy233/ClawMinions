import { connectMcpCapabilities, type McpServerConfig } from '../../capabilities/mcp/index.js';
import { readWorkspaceTrust, type DiscoveredMcpEntry } from '../../config/index.js';
import type { ResourceStatusSummary } from '../contracts.js';
import { WORKSPACE_TRUST_REQUIRED } from './status.js';

export type McpSession = Awaited<ReturnType<typeof connectMcpCapabilities>>;
export interface McpResources {
  session?: McpSession;
  statuses: ResourceStatusSummary['mcp'];
}

export function pendingMcpStatuses(entries: DiscoveredMcpEntry[]): ResourceStatusSummary['mcp'] {
  return entries.map(entry => ({
    name: entry.name,
    connected: false,
    toolCount: 0,
    bundle: entry.config.bundle?.trim() || entry.name,
    ...(entry.config.description ? { description: entry.config.description } : {}),
    source: entry.source,
    enabled: entry.enabled,
    ...(entry.requiresWorkspaceTrust ? { error: WORKSPACE_TRUST_REQUIRED } : {}),
  }));
}

/** Connect and project status from the same inputs, even if discovery changes during startup. */
export async function loadMcp(
  workspace: string,
  servers: DiscoveredMcpEntry[] | Record<string, McpServerConfig>,
  signal: AbortSignal,
): Promise<McpResources> {
  if (!Array.isArray(servers)) {
    if (!Object.keys(servers).length) return { statuses: [] };
    const session = await connectMcpCapabilities(servers, { workspace, signal });
    return {
      session,
      statuses: session.statuses.map(status => ({
        ...status, source: 'config', enabled: servers[status.name]!.enabled !== false,
      })),
    };
  }

  if (!servers.length) return { statuses: [] };
  const trusted = servers.some(s => s.source === 'project') && (await readWorkspaceTrust(workspace)).trusted;
  if (signal.aborted) return { statuses: [] };
  type StatusMeta = Pick<ResourceStatusSummary['mcp'][number], 'source' | 'enabled' | 'error'>;
  const metadata = new Map<string, StatusMeta>();
  const configs: Record<string, McpServerConfig> = Object.create(null);
  for (const entry of servers) {
    const blocked = entry.source === 'project' && (!trusted || entry.requiresWorkspaceTrust);
    const enabled = entry.enabled && !blocked;
    configs[entry.name] = { ...entry.config, enabled };
    metadata.set(entry.name, { source: entry.source, enabled, ...(blocked ? { error: WORKSPACE_TRUST_REQUIRED } : {}) });
  }
  const session = await connectMcpCapabilities(configs, { workspace, signal, tolerant: true });
  return {
    session,
    statuses: session.statuses.map(status => ({ ...status, ...metadata.get(status.name)! })),
  };
}
