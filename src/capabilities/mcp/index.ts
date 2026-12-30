import type { Capability, JsonObject } from '../../core/types/index.js';
import { APP_VERSION } from '../../updates/index.js';
import { HttpMcpClient, StdioMcpClient } from './transport.js';
import type { McpClient, McpServerConfig, McpServerStatus } from './types.js';

export type { McpServerConfig, McpServerStatus } from './types.js';

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function formatMcpResult(raw: unknown): unknown {
  if (!isObject(raw)) return raw;
  const isError = raw.isError === true;
  const content = Array.isArray(raw.content) ? raw.content : undefined;
  if (!content) {
    if (isError) throw new Error(`MCP tool error: ${JSON.stringify(raw)}`);
    return raw;
  }
  const parts: string[] = [];
  for (const item of content) {
    if (!isObject(item)) continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    } else if (item.type === 'resource' && isObject(item.resource)) {
      const uri = typeof item.resource.uri === 'string' ? item.resource.uri : '';
      const text = typeof item.resource.text === 'string' ? item.resource.text : JSON.stringify(item.resource);
      parts.push(uri ? `[Resource ${uri}]\n${text}` : text);
    } else {
      parts.push(JSON.stringify(item));
    }
  }
  const joined = parts.join('\n');
  if (isError) throw new Error(joined || 'MCP tool returned isError:true');
  if (raw.structuredContent !== undefined) return raw.structuredContent;
  return joined || raw;
}

/**
 * Connect to configured MCP servers (stdio or Streamable HTTP) using zero third-party dependencies
 * and wrap their discovered tools as ordinary ClawMinions Capabilities (grouped by bundle for lazy activation).
 */
export async function connectMcpCapabilities(
  servers: Record<string, McpServerConfig>,
  options: { workspace?: string; signal?: AbortSignal; tolerant?: boolean } = {},
): Promise<{ capabilities: Capability[]; immediateNames: Set<string>; statuses: McpServerStatus[]; close: () => Promise<void> }> {
  const clients: McpClient[] = [];
  const capabilities: Capability[] = [];
  const immediateNames = new Set<string>();
  const statuses: McpServerStatus[] = [];
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    closing ??= Promise.allSettled(clients.map(client => client.close())).then(() => {});
  interface ServerConnectOutcome {
    client?: McpClient;
    capabilities: Capability[];
    immediateNames: string[];
    status: McpServerStatus;
  }
  const connectOne = async ([serverName, config]: [string, McpServerConfig]): Promise<ServerConnectOutcome> => {
    const bundle = config.bundle?.trim() || serverName;
    if (config.enabled === false) {
      return {
        capabilities: [],
        immediateNames: [],
        status: {
          name: serverName,
          connected: false,
          toolCount: 0,
          bundle,
          ...(config.description ? { description: config.description } : {}),
        },
      };
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(serverName)) {
      const msg = `MCP server key "${serverName}" must match /^[a-zA-Z0-9_-]+$/`;
      if (!options.tolerant) throw new Error(msg);
      return { capabilities: [], immediateNames: [], status: { name: serverName, connected: false, toolCount: 0, bundle, error: msg } };
    }
    const hasCommand = typeof config.command === 'string' && Boolean(config.command.trim());
    const hasUrl = typeof config.url === 'string' && Boolean(config.url.trim());
    if (hasCommand === hasUrl) {
      const msg = `MCP server "${serverName}" must specify exactly one of command or url`;
      if (!options.tolerant) throw new Error(msg);
      return { capabilities: [], immediateNames: [], status: { name: serverName, connected: false, toolCount: 0, bundle, error: msg } };
    }
    let client: McpClient | undefined;
    try {
      options.signal?.throwIfAborted();
      client = hasCommand
        ? new StdioMcpClient(serverName, config, options.workspace)
        : new HttpMcpClient(serverName, config);
      await client.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'clawminions', version: APP_VERSION },
      }, options.signal);
      await client.notify('notifications/initialized', undefined, options.signal);
      const serverCaps: Capability[] = [];
      const serverImmediate: string[] = [];
      const remoteNames = new Map<string, string>();
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const listResult = await client.request('tools/list', cursor ? { cursor } : undefined, options.signal);
        const tools = isObject(listResult) && Array.isArray(listResult.tools) ? listResult.tools : [];
        for (const rawTool of tools) {
          if (!isObject(rawTool) || typeof rawTool.name !== 'string' || !rawTool.name.trim()) continue;
          const remoteName = rawTool.name.trim();
          const safeRemote = remoteName.replace(/[^a-zA-Z0-9_-]/g, '_');
          const capName = `mcp__${serverName}__${safeRemote}`;
          const previous = remoteNames.get(capName);
          if (previous !== undefined) {
            throw new Error(`MCP server "${serverName}" tools "${previous}" and "${remoteName}" both normalize to "${capName}"`);
          }
          remoteNames.set(capName, remoteName);
          const legacyName = `mcp.${serverName}.${remoteName}`;
          const desc = typeof rawTool.description === 'string' && rawTool.description.trim()
            ? `[MCP ${serverName}] ${rawTool.description.trim()}`
            : `[MCP ${serverName}] ${remoteName}`;
          const parameters: JsonObject = isObject(rawTool.inputSchema)
            ? { type: 'object', ...rawTool.inputSchema }
            : { type: 'object', properties: {} };
          const readOnly = isObject(rawTool.annotations) && rawTool.annotations.readOnlyHint === true;
          if (config.deferred === false) serverImmediate.push(capName);
          const activeClient = client;
          serverCaps.push({
            name: capName,
            aliases: legacyName !== capName ? [legacyName] : undefined,
            description: desc,
            parameters,
            bundle,
            ...(readOnly ? { readOnly: true } : {}),
            async execute(args, ctx) {
              const raw = await activeClient.request('tools/call', { name: remoteName, arguments: args }, ctx.signal);
              return formatMcpResult(raw);
            },
          });
        }
        const next = isObject(listResult) && typeof listResult.nextCursor === 'string' && listResult.nextCursor
          ? listResult.nextCursor
          : undefined;
        if (!next) break;
        cursor = next;
      }
      return {
        client,
        capabilities: serverCaps,
        immediateNames: serverImmediate,
        status: {
          name: serverName,
          connected: true,
          toolCount: serverCaps.length,
          bundle,
          ...(config.description ? { description: config.description } : {}),
        },
      };
    } catch (serverErr) {
      if (client) await client.close().catch(() => {});
      if (!options.tolerant) throw serverErr;
      return {
        capabilities: [],
        immediateNames: [],
        status: {
          name: serverName,
          connected: false,
          toolCount: 0,
          bundle,
          ...(config.description ? { description: config.description } : {}),
          error: serverErr instanceof Error ? serverErr.message : String(serverErr),
        },
      };
    }
  };

  const settled = await Promise.allSettled(Object.entries(servers).map(connectOne));
  // Both server and tool names can contain "__". Publish whole servers in config order.
  const owners = new Map<string, string>();
  const rejectedClients: Promise<void>[] = [];
  let firstError: unknown;
  for (const item of settled) {
    if (item.status === 'fulfilled') {
      const { client, capabilities: tools, immediateNames: immediate, status } = item.value;
      const conflict = tools.find(tool => owners.has(tool.name));
      if (conflict) {
        const error = `MCP servers "${owners.get(conflict.name)}" and "${status.name}" both expose "${conflict.name}"`;
        if (client) rejectedClients.push(client.close());
        if (!options.tolerant) firstError ??= new Error(error);
        statuses.push({ ...status, connected: false, toolCount: 0, error });
        continue;
      }
      if (client) clients.push(client);
      for (const tool of tools) owners.set(tool.name, status.name);
      capabilities.push(...tools);
      for (const name of immediate) immediateNames.add(name);
      statuses.push(status);
    } else if (firstError === undefined) {
      firstError = item.reason;
    }
  }
  await Promise.allSettled(rejectedClients);
  if (firstError !== undefined) {
    await close();
    throw firstError;
  }
  return { capabilities, immediateNames, statuses, close };
}
