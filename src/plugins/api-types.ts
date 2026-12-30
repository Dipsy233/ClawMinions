import type { CliTuiHost } from '../backend/contracts.js';
import type { ClawPluginAPI as GenericClawPluginAPI, ClawPluginCleanup, PluginManifest } from './types.js';

export type ClawPluginAPI = GenericClawPluginAPI<CliTuiHost>;
export type ClawPluginSetup = (api: ClawPluginAPI) => void | ClawPluginCleanup | Promise<void | ClawPluginCleanup>;
export type ClawPlugin = ClawPluginSetup | (PluginManifest & { setup: ClawPluginSetup });
