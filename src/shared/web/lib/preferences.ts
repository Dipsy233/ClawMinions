import { useSyncExternalStore } from 'react';
import { isDmSoundEnabled, setDmSoundEnabled } from './sound';
import {
  readStoredAppearance,
  readStoredTheme,
  saveAppearance,
  saveTheme,
  type Appearance,
  type ThemeId,
} from './theme';

export type WordStyle = 'plain' | 'ship';
export type UiLanguage = 'zh' | 'en';
export type AvatarPreset = 'kaomoji' | 'claw' | 'minimal';
export type UiFontScale = 'compact' | 'standard' | 'comfortable';
export type CodeFontScale = 'compact' | 'standard' | 'comfortable';

export const UI_FONT_SIZES: Record<UiFontScale, number> = {
  compact: 13,
  standard: 14,
  comfortable: 15,
};

export const CODE_FONT_SIZES: Record<CodeFontScale, number> = {
  compact: 12,
  standard: 13,
  comfortable: 14,
};

export interface UserPreferences {
  /** In "My Messages" (dm), default `@` recipient follows the latest live member who messaged the user. */
  autoFollowDmTarget: boolean;
  /** After manually sending a directed `@member` message in dm/team, reset recipient back to default. */
  resetDirectedTargetAfterSend: boolean;
  /** When switching model profile (upstream), update all live members to the new default model. */
  syncAllModelsOnProfileSwitch: boolean;
  /** Play subtle chime on incoming DM / ask / delivery alerts. */
  dmSoundEnabled: boolean;
  /** Color scheme appearance (dark / light / system). */
  appearance: Appearance;
  /** Accent color theme. */
  theme: ThemeId;
  /** UI wording pack style: plain (default) or ship (nautical captain/first-mate/crew, UI-only). */
  wordStyle: WordStyle;
  /** UI display language: zh (default) or en. */
  language: UiLanguage;
  /** Avatar visual preset: kaomoji (default), claw, or minimal. */
  avatarPreset: AvatarPreset;
  /** Independent UI text font scale (never mutates html root font-size). */
  uiFontScale: UiFontScale;
  /** Independent monospace / code / diff font scale. */
  codeFontScale: CodeFontScale;
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  autoFollowDmTarget: true,
  resetDirectedTargetAfterSend: true,
  syncAllModelsOnProfileSwitch: true,
  dmSoundEnabled: true,
  appearance: 'dark',
  theme: 'yellow',
  wordStyle: 'plain',
  language: 'zh',
  avatarPreset: 'kaomoji',
  uiFontScale: 'standard',
  codeFontScale: 'standard',
};

const STORAGE_KEY = 'clawminions.desktop.preferences.v1';

type StorageReader = Pick<Storage, 'getItem'>;
type StorageWriter = Pick<Storage, 'setItem'>;

export function applyTypographyPreferences(prefs: Pick<UserPreferences, 'uiFontScale' | 'codeFontScale' | 'wordStyle'>): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.style.setProperty('--ui-font-size', `${UI_FONT_SIZES[prefs.uiFontScale]}px`);
  root.style.setProperty('--code-font-size', `${CODE_FONT_SIZES[prefs.codeFontScale]}px`);
  root.dataset.wordStyle = prefs.wordStyle;
}

export function normalizeUserPreferences(
  raw: unknown,
  fallback: UserPreferences = DEFAULT_USER_PREFERENCES,
): UserPreferences {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...fallback };
  }
  const input = raw as Record<string, unknown>;
  const appearance =
    input.appearance === 'dark' || input.appearance === 'light' || input.appearance === 'system'
      ? input.appearance
      : fallback.appearance;
  const theme =
    input.theme === 'yellow' || input.theme === 'reef' || input.theme === 'pink' || input.theme === 'green'
      ? input.theme
      : fallback.theme;
  const wordStyle: WordStyle =
    input.wordStyle === 'plain' || input.wordStyle === 'ship' ? input.wordStyle : fallback.wordStyle;
  const language: UiLanguage =
    input.language === 'zh' || input.language === 'en' ? input.language : fallback.language;
  const avatarPreset: AvatarPreset =
    input.avatarPreset === 'kaomoji' || input.avatarPreset === 'claw' || input.avatarPreset === 'minimal'
      ? input.avatarPreset
      : fallback.avatarPreset;
  const uiFontScale: UiFontScale =
    input.uiFontScale === 'compact' || input.uiFontScale === 'standard' || input.uiFontScale === 'comfortable'
      ? input.uiFontScale
      : fallback.uiFontScale;
  const codeFontScale: CodeFontScale =
    input.codeFontScale === 'compact' || input.codeFontScale === 'standard' || input.codeFontScale === 'comfortable'
      ? input.codeFontScale
      : fallback.codeFontScale;

  return {
    autoFollowDmTarget:
      typeof input.autoFollowDmTarget === 'boolean' ? input.autoFollowDmTarget : fallback.autoFollowDmTarget,
    resetDirectedTargetAfterSend:
      typeof input.resetDirectedTargetAfterSend === 'boolean'
        ? input.resetDirectedTargetAfterSend
        : fallback.resetDirectedTargetAfterSend,
    syncAllModelsOnProfileSwitch:
      typeof input.syncAllModelsOnProfileSwitch === 'boolean'
        ? input.syncAllModelsOnProfileSwitch
        : fallback.syncAllModelsOnProfileSwitch,
    dmSoundEnabled:
      typeof input.dmSoundEnabled === 'boolean' ? input.dmSoundEnabled : fallback.dmSoundEnabled,
    appearance,
    theme,
    wordStyle,
    language,
    avatarPreset,
    uiFontScale,
    codeFontScale,
  };
}

export function loadUserPreferences(storage?: StorageReader): UserPreferences {
  const legacyFallback: UserPreferences = storage
    ? { ...DEFAULT_USER_PREFERENCES }
    : {
        ...DEFAULT_USER_PREFERENCES,
        dmSoundEnabled: isDmSoundEnabled(),
        appearance: readStoredAppearance(),
        theme: readStoredTheme(),
      };
  try {
    const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    if (!target) return legacyFallback;
    const raw = target.getItem(STORAGE_KEY);
    if (!raw) return legacyFallback;
    return normalizeUserPreferences(JSON.parse(raw), legacyFallback);
  } catch {
    return legacyFallback;
  }
}

export function saveUserPreferences(prefs: UserPreferences, storage?: StorageWriter): void {
  try {
    const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    target?.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore restricted webview storage errors */
  }
}

let currentPreferences: UserPreferences = loadUserPreferences();
applyTypographyPreferences(currentPreferences);
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function getUserPreferences(): UserPreferences {
  return currentPreferences;
}

export function subscribeUserPreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function updateUserPreferences(patch: Partial<UserPreferences>): UserPreferences {
  const next = normalizeUserPreferences({ ...currentPreferences, ...patch }, currentPreferences);
  const soundChanged = next.dmSoundEnabled !== currentPreferences.dmSoundEnabled;
  const themeChanged = next.theme !== currentPreferences.theme;
  const appearanceChanged = next.appearance !== currentPreferences.appearance;
  const typoChanged =
    next.uiFontScale !== currentPreferences.uiFontScale ||
    next.codeFontScale !== currentPreferences.codeFontScale ||
    next.wordStyle !== currentPreferences.wordStyle;
  currentPreferences = next;
  saveUserPreferences(next);
  if (soundChanged) setDmSoundEnabled(next.dmSoundEnabled);
  if (themeChanged) saveTheme(next.theme);
  if (appearanceChanged) saveAppearance(next.appearance);
  if (typoChanged) applyTypographyPreferences(next);
  notify();
  return next;
}

export function resetUserPreferences(): UserPreferences {
  return updateUserPreferences(DEFAULT_USER_PREFERENCES);
}

export function useUserPreferences() {
  const preferences = useSyncExternalStore(subscribeUserPreferences, getUserPreferences, getUserPreferences);
  return {
    preferences,
    updatePreferences: updateUserPreferences,
    resetPreferences: resetUserPreferences,
  };
}
