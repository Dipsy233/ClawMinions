import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { parseJsonc } from '../../shared/jsonc.js';
import { workspaceUiFile } from '../../shared/workspace-paths.js';
import type {
  AvatarProvider, CharsetMode, GlyphSet, ThemePalette, UiLayout, UiSkin, UserSkinConfig,
} from './types.js';
import {
  ASCII_GLYPHS, createClawAvatarProvider, createKaomojiAvatarProvider,
  createMinimalAvatarProvider, DEFAULT_BEHAVIOR, listThemeNames, lookupTheme,
  NONE_AVATAR_PROVIDER, UNICODE_GLYPHS,
} from './presets.js';
import { buildWords, parseLanguage, parseStyle } from '../i18n/words.js';

export function detectCharset(override: CharsetMode | undefined, env: NodeJS.ProcessEnv): CharsetMode {
  if (override) return override;
  if (process.platform === 'win32' && !env.WT_SESSION && !env.TERM_PROGRAM && !env.VSCODE_PID) {
    return 'ascii';
  }
  return 'unicode';
}

function isAvatarProvider(v: unknown): v is AvatarProvider {
  return Boolean(v && typeof v === 'object' && 'resolve' in v && typeof (v as AvatarProvider).resolve === 'function');
}

function buildAvatarProvider(spec: UserSkinConfig['avatar']): AvatarProvider {
  if (!spec || spec === 'kaomoji') return createKaomojiAvatarProvider();
  if (isAvatarProvider(spec)) return spec;
  if (typeof spec === 'string') {
    if (spec === 'minimal') return createMinimalAvatarProvider(false);
    if (spec === 'claw') return createClawAvatarProvider(true);
    if (spec === 'none') return NONE_AVATAR_PROVIDER;
    return createKaomojiAvatarProvider();
  }
  const preset = spec.preset ?? 'kaomoji';
  if (preset === 'none') return NONE_AVATAR_PROVIDER;
  if (preset === 'minimal') return createMinimalAvatarProvider(spec.pill ?? false);
  if (preset === 'claw') return createClawAvatarProvider(spec.pill ?? true);
  return createKaomojiAvatarProvider({
    pill: spec.pill,
    rootFace: spec.rootFace,
    asciiRootFace: spec.asciiRootFace,
    faces: spec.faces,
    asciiFaces: spec.asciiFaces,
  });
}

const parseLayout = (v: unknown): UiLayout | undefined =>
  v === 'inline' || v === 'dashboard' ? v : undefined;

/** Merge optional user config + CLI flags + env into an immutable UiSkin (defaults: `reef`, `kaomoji`, zh, ship, inline). */
export function resolveSkin(
  config: UserSkinConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): UiSkin {
  const requestedTheme = config.theme ?? config.preset ?? env.CLAW_THEME ?? 'reef';
  const baseTheme: ThemePalette = lookupTheme(requestedTheme);
  const theme: ThemePalette = {
    ...baseTheme,
    ...(config.colors ?? {}),
    avatarBadges: config.colors?.avatarBadges?.length ? config.colors.avatarBadges : baseTheme.avatarBadges,
  };

  const explicitCharset = config.charset ?? (typeof config.ascii === 'boolean' ? (config.ascii ? 'ascii' : 'unicode') : undefined);
  const charset = detectCharset(explicitCharset, env);
  const baseGlyphs: GlyphSet = charset === 'ascii' ? ASCII_GLYPHS : UNICODE_GLYPHS;
  const glyphs: GlyphSet = {
    ...baseGlyphs,
    seals: { ...baseGlyphs.seals, ...(config.seals ?? {}) },
  };

  const avatarSpec = config.avatar ?? (env.CLAW_AVATAR as UserSkinConfig['avatar'] | undefined) ?? 'kaomoji';
  const avatar = buildAvatarProvider(avatarSpec);

  const behavior = {
    ...DEFAULT_BEHAVIOR,
    ...(config.behavior ?? {}),
    layout: parseLayout(config.layout) ?? parseLayout(config.behavior?.layout) ?? DEFAULT_BEHAVIOR.layout,
    labels: { ...DEFAULT_BEHAVIOR.labels, ...(config.behavior?.labels ?? {}) },
  };

  const language = parseLanguage(config.language) ?? parseLanguage(env.CLAW_LANG) ?? 'zh';
  const style = parseStyle(config.style) ?? parseStyle(env.CLAW_STYLE) ?? 'ship';
  const words = buildWords(language, style, behavior.labels);

  return { theme, avatar, glyphs, behavior, words };
}

/** Rebuild only the wording pack (used by `/language` and `/style`). */
export function withWords(skin: UiSkin, patch: { language?: UserSkinConfig['language']; style?: UserSkinConfig['style'] }): UiSkin {
  const words = buildWords(patch.language ?? skin.words.lang, patch.style ?? skin.words.style, skin.behavior.labels);
  return { ...skin, words };
}

async function readJsonOptional(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw: unknown = parseJsonc(await readFile(filePath, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  } catch {
    // Missing or malformed optional user skin file falls back cleanly.
  }
  return undefined;
}

export function mergeSkinLayers(layers: ReadonlyArray<UserSkinConfig | undefined>): UserSkinConfig {
  const merged: UserSkinConfig = {};
  for (const layer of layers) {
    if (!layer) continue;
    const t = layer.theme ?? layer.preset;
    if (t !== undefined) merged.theme = t;
    if (layer.language !== undefined) merged.language = layer.language;
    if (layer.style !== undefined) merged.style = layer.style;
    if (layer.layout !== undefined) merged.layout = layer.layout;
    if (layer.charset !== undefined) merged.charset = layer.charset;
    else if (typeof layer.ascii === 'boolean') merged.charset = layer.ascii ? 'ascii' : 'unicode';
    if (layer.avatar !== undefined) {
      if (typeof layer.avatar === 'string' || isAvatarProvider(layer.avatar) || typeof merged.avatar !== 'object' || isAvatarProvider(merged.avatar)) {
        merged.avatar = layer.avatar;
      } else {
        merged.avatar = { ...merged.avatar, ...layer.avatar };
      }
    }
    if (layer.colors) {
      merged.colors = {
        ...(merged.colors ?? {}),
        ...layer.colors,
        ...(layer.colors.avatarBadges ? { avatarBadges: layer.colors.avatarBadges } : {}),
      };
    }
    if (layer.seals) merged.seals = { ...(merged.seals ?? {}), ...layer.seals };
    if (layer.behavior) {
      merged.behavior = {
        ...(merged.behavior ?? {}),
        ...layer.behavior,
        labels: { ...(merged.behavior?.labels ?? {}), ...(layer.behavior.labels ?? {}) },
      };
    }
  }
  return merged;
}

export const getClawGlobalDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CLAWMINIONS_DIR?.trim() ? resolve(env.CLAWMINIONS_DIR.trim()) : join(homedir(), '.clawminions');

export const userUiConfigPath = (env: NodeJS.ProcessEnv = process.env): string => join(getClawGlobalDir(env), 'ui.json');

/** Persist `/style`, `/language` and `/theme` choices to `~/.clawminions/ui.json`, keeping other keys. */
export async function saveUserPreference(patch: Pick<UserSkinConfig, 'language' | 'style' | 'theme'>, file = userUiConfigPath()): Promise<void> {
  const current = (await readJsonOptional(file)) ?? {};
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ ...current, ...patch }, null, 2) + '\n', 'utf8');
}

export interface CliSkinOptions {
  skinArg?: string;
  charsetOverride?: CharsetMode;
  avatarOverride?: string;
  noBell?: boolean;
  layout?: UiLayout;
}

/**
 * Load user skin configuration in priority order (lowest -> highest):
 * 1. ~/.clawminions/ui.json (user global preference)
 * 2. <workspace>/.clawminions/ui.json (workspace preference; legacy .claw/ui.json still readable)
 * 3. inlineConfig (from claw.config.json -> "ui")
 * 4. Explicit --skin <reef|pink|yellow|green|file.json> & CLI flags
 */
export async function loadUserSkinConfig(options: CliSkinOptions & {
  workspace: string;
  inlineConfig?: Record<string, unknown>;
}): Promise<UserSkinConfig> {
  const layers: Array<UserSkinConfig | undefined> = [];

  const globalCfg = await readJsonOptional(userUiConfigPath());
  if (globalCfg) layers.push(globalCfg as UserSkinConfig);

  // Legacy <workspace>/.claw/ui.json remains readable until migrated; unified .clawminions wins.
  const wsLegacyUi = await readJsonOptional(join(options.workspace, '.claw', 'ui.json'));
  if (wsLegacyUi) layers.push(wsLegacyUi as UserSkinConfig);

  const wsProjectUi = await readJsonOptional(workspaceUiFile(options.workspace));
  if (wsProjectUi) layers.push(wsProjectUi as UserSkinConfig);

  if (options.inlineConfig) {
    layers.push(options.inlineConfig as UserSkinConfig);
  }

  layers.push(await loadCliSkinOverrides(options));
  return mergeSkinLayers(layers);
}

/** Validate explicit flags before starting a run, without promoting user preferences to overrides. */
export async function loadCliSkinOverrides(options: CliSkinOptions): Promise<UserSkinConfig> {
  const layers: UserSkinConfig[] = [];
  if (options.skinArg) {
    const known = new Set([...listThemeNames(), 'vice', 'amber', 'gold', 'grove', 'emerald', 'coral', 'sea']);
    const normalized = options.skinArg.trim().toLowerCase();
    if (known.has(normalized)) {
      layers.push({ theme: normalized });
    } else {
      const explicit = await readJsonOptional(resolve(options.skinArg));
      if (!explicit) {
        throw new Error(`Cannot load skin JSON "${options.skinArg}" (built-in themes: ${listThemeNames().join(', ')})`);
      }
      layers.push(explicit as UserSkinConfig);
    }
  }

  const cliLayer: UserSkinConfig = {};
  if (options.charsetOverride) cliLayer.charset = options.charsetOverride;
  if (options.avatarOverride) cliLayer.avatar = options.avatarOverride;
  if (options.noBell) cliLayer.behavior = { bellOnQuestion: false };
  if (options.layout) cliLayer.layout = options.layout;
  layers.push(cliLayer);

  return mergeSkinLayers(layers);
}
