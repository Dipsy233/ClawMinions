import { readdir } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { readWorkspaceTrust, type WorkspaceTrustOptions } from '../config/index.js';
import { resolvePluginDirectoryEntry, type PluginConfigSchema } from './manifest.js';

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
  configSchema?: PluginConfigSchema;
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
