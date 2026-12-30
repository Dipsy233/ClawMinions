import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizePluginConfigSchema, resolvePluginDirectoryEntry, type ResolvedPluginDirectoryEntry } from './manifest.js';
import type { ClawPlugin } from './api-types.js';
import type { PluginManifest } from './types.js';

function isObjectRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export interface LoadPluginOptions {
  /** Append a cache-busting query string to local file URLs so `/reload` picks up edited plugin files. */
  cacheBust?: boolean;
}

/** Merge directory `package.json` metadata with an imported plugin object without clobbering plugin-declared fields. */
function mergeDirectoryMeta(plugin: ClawPlugin, dirMeta?: ResolvedPluginDirectoryEntry): ClawPlugin {
  if (!dirMeta) return plugin;
  const hasMeta = Boolean(
    dirMeta.name || dirMeta.version || dirMeta.description || dirMeta.author
    || dirMeta.homepage || dirMeta.tags?.length || dirMeta.configSchema,
  );
  if (!hasMeta) return plugin;

  if (typeof plugin === 'function') {
    return {
      name: dirMeta.name ?? 'plugin',
      ...(dirMeta.version ? { version: dirMeta.version } : {}),
      ...(dirMeta.description ? { description: dirMeta.description } : {}),
      ...(dirMeta.author ? { author: dirMeta.author } : {}),
      ...(dirMeta.homepage ? { homepage: dirMeta.homepage } : {}),
      ...(dirMeta.tags ? { tags: dirMeta.tags } : {}),
      ...(dirMeta.configSchema ? { configSchema: dirMeta.configSchema } : {}),
      setup: plugin,
    };
  }
  const obj = plugin as unknown as Record<string, unknown>;
  const existingSchema = normalizePluginConfigSchema(obj.configSchema);
  return {
    ...(dirMeta.version ? { version: dirMeta.version } : {}),
    ...(dirMeta.description ? { description: dirMeta.description } : {}),
    ...(dirMeta.author ? { author: dirMeta.author } : {}),
    ...(dirMeta.homepage ? { homepage: dirMeta.homepage } : {}),
    ...(dirMeta.tags ? { tags: dirMeta.tags } : {}),
    ...(dirMeta.configSchema ? { configSchema: dirMeta.configSchema } : {}),
    ...plugin,
    name: (typeof obj.name === 'string' && obj.name.trim()) ? obj.name.trim() : (dirMeta.name ?? 'plugin'),
    ...(existingSchema ? { configSchema: existingSchema } : {}),
  };
}

/** Dynamically import plugin specifiers (relative/absolute file or directory paths, or package names) from disk. */
export async function loadPluginModule(
  specifier: string,
  baseDir = process.cwd(),
  options?: LoadPluginOptions,
): Promise<ClawPlugin> {
  const trimmed = specifier.trim();
  if (!trimmed) throw new Error('Plugin specifier must not be empty');
  const isPathLike = trimmed.startsWith('.') || trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed);
  let target = trimmed;
  let dirMeta: ResolvedPluginDirectoryEntry | undefined;
  const localCandidate = resolve(baseDir, trimmed);
  if (isPathLike || existsSync(localCandidate)) {
    const st = await stat(localCandidate).catch(() => undefined);
    let entryFile = localCandidate;
    if (st?.isDirectory()) {
      const resolvedDir = await resolvePluginDirectoryEntry(localCandidate);
      if (!resolvedDir.entry) {
        throw new Error(`Plugin directory "${specifier}" has no entry file (expected package.json "clawminions.plugin"/"main" or index.{mjs,js,cjs,ts})`);
      }
      dirMeta = resolvedDir;
      entryFile = resolvedDir.entry;
    } else if (st?.isFile()) {
      // If loading a file inside a plugin directory that has a sibling package.json, read optional metadata
      const parentDir = resolve(entryFile, '..');
      const siblingPkg = resolve(parentDir, 'package.json');
      if (existsSync(siblingPkg)) {
        const resolvedParent = await resolvePluginDirectoryEntry(parentDir);
        if (resolvedParent.entry && resolve(resolvedParent.entry) === resolve(entryFile)) {
          dirMeta = resolvedParent;
        }
      }
    }
    const fileUrl = pathToFileURL(entryFile).href;
    target = options?.cacheBust
      ? `${fileUrl}?t=${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      : fileUrl;
  }
  const mod = await import(target) as {
    default?: unknown;
    plugin?: unknown;
    setup?: unknown;
    name?: unknown;
    manifest?: unknown;
  };
  const candidate = mod.default ?? mod.plugin ?? (typeof mod.setup === 'function' ? mod : undefined);
  let loaded: ClawPlugin;
  if (typeof candidate === 'function') {
    if (isObjectRecord(mod.manifest)) {
      loaded = {
        ...(mod.manifest as unknown as PluginManifest),
        name: typeof mod.manifest.name === 'string' && mod.manifest.name.trim()
          ? mod.manifest.name.trim()
          : (dirMeta?.name ?? basename(trimmed, extname(trimmed))),
        setup: candidate as ClawPlugin & ((...args: never[]) => unknown),
      } as ClawPlugin;
    } else {
      loaded = candidate as ClawPlugin;
    }
  } else if (candidate && typeof candidate === 'object' && typeof (candidate as { setup?: unknown }).setup === 'function') {
    loaded = isObjectRecord(mod.manifest)
      ? ({ ...(mod.manifest as unknown as Partial<PluginManifest>), ...(candidate as object) } as ClawPlugin)
      : (candidate as ClawPlugin);
  } else {
    throw new Error(`Plugin "${specifier}" must default-export a setup(api) function or { name, setup(api) } object`);
  }
  return mergeDirectoryMeta(loaded, dirMeta);
}
