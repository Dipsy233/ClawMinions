import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { McpServerConfig } from '../capabilities/mcp/index.js';
import { parseJsonc } from '../shared/jsonc.js';
import { resolvePluginDirectoryEntry } from '../shared/plugin-entry.js';
import { isJsonConfigFile, isRecord, stripJsonConfigExt } from './paths.js';
import { validateMcpServerEntry } from './schema.js';
import { readWorkspaceTrust, type WorkspaceTrustOptions } from './workspace-trust.js';

export interface DiscoveredPlugin {
  id: string;
  name: string;
  entryPath: string;
  source: 'global' | 'project';
  enabled: boolean;
  /** Project execution is blocked until the local user approves this workspace. */
  requiresWorkspaceTrust?: boolean;
  version?: string;
  description?: string;
  author?: string;
  homepage?: string;
  tags?: string[];
  configSchema?: import('../shared/plugin-entry.js').PluginConfigSchema;
}

export interface DiscoveredMcpEntry {
  name: string;
  config: McpServerConfig;
  source: 'global' | 'project';
  filePath: string;
  enabled: boolean;
  /** Project execution is blocked until the local user approves this workspace. */
  requiresWorkspaceTrust?: boolean;
}

const PLUGIN_EXTS = new Set(['.mjs', '.js', '.cjs', '.ts']);

async function scanPluginsDir(
  dir: string,
  source: 'global' | 'project',
  disabled: ReadonlySet<string>,
): Promise<DiscoveredPlugin[]> {
  const out: DiscoveredPlugin[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isFile()) {
      if (entry.name.endsWith('.d.ts') || /\.test\.[a-z]+$/i.test(entry.name)) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!PLUGIN_EXTS.has(ext)) continue;
      const id = basename(entry.name, ext);
      out.push({ id, name: id, entryPath: resolve(full), source, enabled: !disabled.has(id) });
    } else if (entry.isDirectory()) {
      const resolved = await resolvePluginDirectoryEntry(full);
      if (!resolved.entry) continue;
      const id = entry.name;
      out.push({
        id,
        name: resolved.name ?? id,
        entryPath: resolved.entry,
        source,
        enabled: !disabled.has(id),
        ...(resolved.version ? { version: resolved.version } : {}),
        ...(resolved.description ? { description: resolved.description } : {}),
        ...(resolved.author ? { author: resolved.author } : {}),
        ...(resolved.homepage ? { homepage: resolved.homepage } : {}),
        ...(resolved.tags ? { tags: resolved.tags } : {}),
        ...(resolved.configSchema ? { configSchema: resolved.configSchema } : {}),
      });
    }
  }
  return out;
}
export async function discoverPlugins(options: {
  globalDir: string;
  projectDir?: string;
  disabledPlugins?: Iterable<string>;
  workspaceTrust?: WorkspaceTrustOptions;
}): Promise<DiscoveredPlugin[]> {
  const disabled = new Set(options.disabledPlugins ?? []);
  const byId = new Map<string, DiscoveredPlugin>();
  const trusted = options.projectDir
    ? (await readWorkspaceTrust(dirname(options.projectDir), options.workspaceTrust)).trusted : false;
  // globalDir is a host-selected authority, including when the workspace is HOME.
  for (const p of await scanPluginsDir(join(options.globalDir, 'plugins'), 'global', disabled)) {
    byId.set(p.id, p);
  }
  if (options.projectDir && resolve(options.projectDir) !== resolve(options.globalDir)) {
    for (const p of await scanPluginsDir(join(options.projectDir, 'plugins'), 'project', disabled)) {
      // An unapproved repository must not replace an intentional user-level resource.
      if (!trusted && byId.has(p.id)) continue;
      byId.set(p.id, trusted ? p : { ...p, enabled: false, requiresWorkspaceTrust: true });
    }
  }
  return [...byId.values()];
}

function interpolateEnvString(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, varName: string) => env[varName] ?? '');
}

function interpolateMcpConfig(cfg: McpServerConfig, env: NodeJS.ProcessEnv): McpServerConfig {
  const next: McpServerConfig = { ...cfg };
  if (next.url) next.url = interpolateEnvString(next.url, env);
  if (next.cwd) next.cwd = interpolateEnvString(next.cwd, env);
  if (next.args) next.args = next.args.map(a => interpolateEnvString(a, env));
  if (next.env) {
    next.env = Object.fromEntries(Object.entries(next.env).map(([k, v]) => [k, interpolateEnvString(v, env)]));
  }
  if (next.headers) {
    next.headers = Object.fromEntries(Object.entries(next.headers).map(([k, v]) => [k, interpolateEnvString(v, env)]));
  }
  return next;
}

async function parseMcpFile(
  filePath: string,
  fallbackServerName: string,
  source: 'global' | 'project',
  disabled: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): Promise<{ entries: DiscoveredMcpEntry[]; warnings: string[] }> {
  const entries: DiscoveredMcpEntry[] = [];
  const warnings: string[] = [];
  try {
    const parsed: unknown = parseJsonc(await readFile(filePath, 'utf8'));
    if (!isRecord(parsed)) throw new Error('MCP config must be a JSON object');
    if (isRecord(parsed.mcpServers)) {
      for (const [srvName, rawSrv] of Object.entries(parsed.mcpServers)) {
        try {
          const validated = interpolateMcpConfig(validateMcpServerEntry(srvName, rawSrv), env);
          const enabled = validated.enabled !== false && !disabled.has(srvName);
          entries.push({ name: srvName, config: { ...validated, enabled }, source, filePath: resolve(filePath), enabled });
        } catch (err) {
          warnings.push(`MCP "${srvName}" skipped (${filePath}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } else {
      const safeName = fallbackServerName.replace(/[^a-zA-Z0-9_-]/g, '_');
      const validated = interpolateMcpConfig(validateMcpServerEntry(safeName, parsed), env);
      const enabled = validated.enabled !== false && !disabled.has(safeName);
      entries.push({ name: safeName, config: { ...validated, enabled }, source, filePath: resolve(filePath), enabled });
    }
  } catch (err) {
    warnings.push(`MCP config skipped (${filePath}): ${err instanceof Error ? err.message : String(err)}`);
  }
  return { entries, warnings };
}

async function scanMcpLocation(
  rootDir: string,
  source: 'global' | 'project',
  disabled: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): Promise<{ entries: DiscoveredMcpEntry[]; warnings: string[] }> {
  const entries: DiscoveredMcpEntry[] = [];
  const warnings: string[] = [];
  const rootMcp = join(rootDir, 'mcp.json');
  if (existsSync(rootMcp)) {
    const res = await parseMcpFile(rootMcp, 'default', source, disabled, env);
    entries.push(...res.entries);
    warnings.push(...res.warnings);
  }
  const mcpSubdir = join(rootDir, 'mcp');
  const files = await readdir(mcpSubdir, { withFileTypes: true }).catch(() => []);
  files.sort((a, b) => a.name.localeCompare(b.name));
  for (const f of files) {
    if (!f.isFile() || !isJsonConfigFile(f.name)) continue;
    const base = stripJsonConfigExt(f.name);
    const res = await parseMcpFile(join(mcpSubdir, f.name), base, source, disabled, env);
    entries.push(...res.entries);
    warnings.push(...res.warnings);
  }
  return { entries, warnings };
}

export async function discoverMcpServers(options: {
  globalDir: string;
  projectDir?: string;
  disabledMcp?: Iterable<string>;
  workspaceTrust?: WorkspaceTrustOptions;
  env?: NodeJS.ProcessEnv;
}): Promise<{ servers: DiscoveredMcpEntry[]; warnings: string[] }> {
  const disabled = new Set(options.disabledMcp ?? []);
  const env = options.env ?? process.env;
  const byName = new Map<string, DiscoveredMcpEntry>();
  const warnings: string[] = [];

  const approval = options.projectDir
    ? await readWorkspaceTrust(dirname(options.projectDir), options.workspaceTrust) : undefined;
  const trusted = approval?.trusted ?? false;
  const approvalHint = approval?.trustFile
    ? 'clawminions trust --allow'
    : 'select the actual project directory; local approval storage must remain outside the workspace';
  const g = await scanMcpLocation(options.globalDir, 'global', disabled, env);
  warnings.push(...g.warnings);
  for (const s of g.entries) byName.set(s.name, s);

  if (options.projectDir && resolve(options.projectDir) !== resolve(options.globalDir)) {
    const pr = await scanMcpLocation(options.projectDir, 'project', disabled, env);
    warnings.push(...pr.warnings);
    if (!trusted && pr.entries.length) warnings.push(`Project MCP servers require local workspace approval: ${approvalHint}`);
    for (const s of pr.entries) {
      if (!trusted && byName.has(s.name)) continue;
      byName.set(s.name, trusted ? s : {
        ...s, enabled: false, config: { ...s.config, enabled: false }, requiresWorkspaceTrust: true,
      });
    }
  }
  return { servers: [...byName.values()], warnings };
}

