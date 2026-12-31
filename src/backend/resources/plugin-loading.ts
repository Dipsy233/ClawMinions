import { resolve } from 'node:path';
import { readWorkspaceTrust, type ClawConfig } from '../../config/index.js';
import {
  extractPluginManifest,
  loadPluginConfigPayload,
  loadPluginModule,
  type ClawPlugin,
  type DiscoveredPlugin,
  type PluginConfigStoreDirs,
  type PluginRegistry,
} from '../../plugins/index.js';
import { WORKSPACE_TRUST_REQUIRED } from './status.js';

type ConfigInfo = Awaited<ReturnType<typeof loadPluginConfigPayload>>;

function configMetadata(info: ConfigInfo) {
  return {
    pluginConfig: info.payload.effective,
    hasGlobalConfig: info.hasGlobalConfig,
    hasProjectConfig: info.hasProjectConfig,
  };
}

/** Populate in precedence order. Only auto-discovered plugins isolate individual load failures. */
export async function populatePlugins(registry: PluginRegistry, options: {
  workspace: string;
  config: ClawConfig;
  dirs: PluginConfigStoreDirs;
  discovered: readonly DiscoveredPlugin[];
  pluginPaths: readonly string[];
  inlinePlugins: readonly ClawPlugin[];
  cacheBust: boolean;
}): Promise<void> {
  const { workspace, config, dirs, discovered, pluginPaths, inlinePlugins, cacheBust } = options;
  const trusted = discovered.some(plugin => plugin.source === 'project') && (await readWorkspaceTrust(workspace)).trusted;
  for (const { requiresWorkspaceTrust, ...meta } of discovered) {
    const blocked = meta.source === 'project' && (!trusted || requiresWorkspaceTrust);
    if (!meta.enabled || blocked) {
      const info = await loadPluginConfigPayload({ pluginId: meta.id, schema: meta.configSchema, ...dirs });
      registry.recordPluginState({
        ...meta,
        ...configMetadata(info),
        enabled: false,
        status: 'disabled',
        diagnostics: blocked ? [{ level: 'warn', stage: 'config', message: WORKSPACE_TRUST_REQUIRED }] : undefined,
      });
      continue;
    }
    try {
      const plugin = await loadPluginModule(meta.entryPath, workspace, { cacheBust });
      const schema = extractPluginManifest(plugin).configSchema ?? meta.configSchema;
      const info = await loadPluginConfigPayload({ pluginId: meta.id, schema, ...dirs });
      if (info.warnings.length) {
        registry.recordPluginState({
          ...meta,
          configSchema: schema,
          diagnostics: info.warnings.map(message => ({ level: 'warn', stage: 'config', message })),
        });
      }
      await registry.apply(plugin, config, workspace, { ...meta, configSchema: schema, ...configMetadata(info) });
    } catch (err) {
      registry.recordPluginState({ ...meta, status: 'error', error: err instanceof Error ? err.message : String(err) });
    }
  }

  async function applyExplicit(plugin: ClawPlugin, fallbackId: string, origin?: { source: 'config' | 'cli'; baseDir: string }) {
    const manifest = extractPluginManifest(plugin);
    const id = manifest.id ?? manifest.name ?? fallbackId;
    const info = await loadPluginConfigPayload({ pluginId: id, schema: manifest.configSchema, ...dirs }).catch(() => undefined);
    await registry.apply(plugin, config, workspace, {
      id,
      source: origin?.source ?? 'inline',
      ...(origin ? { name: manifest.name ?? fallbackId, entryPath: resolve(origin.baseDir, fallbackId) } : {}),
      configSchema: manifest.configSchema,
      ...(info ? configMetadata(info) : {}),
    });
  }

  const specs = [
    ...(config.plugins ?? []).map(spec => ({ spec, source: 'config' as const, baseDir: workspace })),
    ...pluginPaths.map(spec => ({ spec, source: 'cli' as const, baseDir: process.cwd() })),
  ];
  for (const origin of specs) {
    const plugin = await loadPluginModule(origin.spec, origin.baseDir, { cacheBust });
    await applyExplicit(plugin, origin.spec, origin);
  }
  for (const [index, plugin] of inlinePlugins.entries()) {
    await applyExplicit(plugin, `inline-${index + 1}`);
  }
}
