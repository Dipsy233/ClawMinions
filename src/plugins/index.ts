export type { ClawPlugin, ClawPluginAPI, ClawPluginSetup } from './api-types.js';
export type {
  ClawPluginCleanup,
  CreatePluginScaffoldOptions,
  CreatePluginScaffoldResult,
  ModelSwitchContext,
  PluginApplyMetadata,
  PluginCapabilityInfo,
  PluginCommandContext,
  PluginCommandSummary,
  PluginConfigChangeListener,
  PluginConfigField,
  PluginConfigFieldType,
  PluginConfigOption,
  PluginConfigPayload,
  PluginConfigSchema,
  PluginDescriptor,
  PluginDiagnostic,
  PluginHookKind,
  PluginManifest,
  PluginScope,
  PluginSlashCommand,
  PluginSourceKind,
  PluginTemplateKind,
  PluginUiActionContribution,
  PluginUiCardContribution,
  PluginUiContribution,
  PluginUiContributionInput,
  PluginUiSlot,
  PluginUiThemeContribution,
} from './types.js';
export { PluginRegistry, extractPluginManifest } from './registry.js';
export { loadPluginModule, type LoadPluginOptions } from './loader.js';
export {
  normalizePluginConfigSchema,
  resolvePluginDirectoryEntry,
  type ResolvedPluginDirectoryEntry,
} from './manifest.js';
export { discoverPlugins, type DiscoveredPlugin } from './discovery.js';
export {
  PLUGIN_CONFIGS_DIRNAME,
  PLUGIN_ID_PATTERN,
  assertSafePluginId,
  extractSchemaDefaults,
  getPluginConfigFilePath,
  getPluginConfigsDir,
  loadPluginConfigPayload,
  readPluginConfigLayer,
  redactPluginConfigSecrets,
  savePluginConfigLayer,
  validatePluginConfigValues,
  type PluginConfigStoreDirs,
  type ValidatePluginConfigOptions,
} from './config.js';
export { createPluginScaffold } from './scaffold.js';
