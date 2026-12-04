import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import type {
  AvatarProvider, CharsetMode, GlyphSet, ThemePalette, UiSkin, UserSkinConfig,
} from './types.js';
import {
  ASCII_GLYPHS, BUILTIN_THEMES, createClawAvatarProvider, createKaomojiAvatarProvider,
  createMinimalAvatarProvider, DEFAULT_BEHAVIOR, listThemeNames, lookupTheme,
  NONE_AVATAR_PROVIDER, UNICODE_GLYPHS,
} from './presets.js';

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

/** Merge optional user config + CLI flags + env into an immutable UiSkin (defaults: GTA `pink` + `kaomoji`). */
export function resolveSkin(
  config: UserSkinConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): UiSkin {
  const requestedTheme = config.theme ?? config.preset ?? env.CLAW_THEME ?? 'pink';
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
    labels: {
      ...DEFAULT_BEHAVIOR.labels,
      ...(config.behavior?.labels ?? {}),
    },
  };

  return { theme, avatar, glyphs, behavior };
}

async function readJsonOptional(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw: unknown = JSON.parse(await readFile(filePath, 'utf8'));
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

/**
 * Load user skin configuration in priority order (lowest -> highest):
 * 1. ~/.clawminions/ui.json (user global preference)
 * 2. <workspace>/.claw/ui.json (workspace preference)
 * 3. inlineConfig (from claw.config.json -> "ui")
 * 4. Explicit --skin <pink|yellow|green|file.json> & CLI flags
 */
export async function loadUserSkinConfig(options: {
  workspace: string;
  inlineConfig?: Record<string, unknown>;
  skinArg?: string;
  charsetOverride?: CharsetMode;
  avatarOverride?: string;
  noBell?: boolean;
}): Promise<UserSkinConfig> {
  const layers: Array<UserSkinConfig | undefined> = [];

  const globalCfg = await readJsonOptional(join(homedir(), '.clawminions', 'ui.json'));
  if (globalCfg) layers.push(globalCfg as UserSkinConfig);

  const wsUiCfg = await readJsonOptional(join(options.workspace, '.claw', 'ui.json'));
  if (wsUiCfg) layers.push(wsUiCfg as UserSkinConfig);

  if (options.inlineConfig) {
    layers.push(options.inlineConfig as UserSkinConfig);
  }

  if (options.skinArg) {
    const known = new Set([...Object.keys(BUILTIN_THEMES), ...listThemeNames(), 'vice', 'amber', 'gold', 'grove', 'emerald']);
    const normalized = options.skinArg.trim().toLowerCase();
    if (known.has(normalized)) {
      layers.push({ theme: normalized });
    } else {
      const explicit = await readJsonOptional(resolve(options.skinArg));
      if (!explicit) {
        throw new Error(`Cannot load skin JSON "${options.skinArg}" (built-in themes: pink, yellow, green)`);
      }
      layers.push(explicit as UserSkinConfig);
    }
  }

  const cliLayer: UserSkinConfig = {};
  if (options.charsetOverride) cliLayer.charset = options.charsetOverride;
  if (options.avatarOverride) cliLayer.avatar = options.avatarOverride;
  if (options.noBell) cliLayer.behavior = { bellOnQuestion: false };
  layers.push(cliLayer);

  return mergeSkinLayers(layers);
}
