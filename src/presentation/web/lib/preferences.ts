import { useSyncExternalStore } from 'react';
import { applyProjectSound, isDmSoundEnabled, setDmSoundEnabled } from './sound';
import {
  applyTheme,
  applyCustomAccent,
  readStoredCustomAccent,
  applyAppearance,
  readStoredAppearance,
  readStoredTheme,
  saveAppearance,
  saveTheme,
  type Appearance,
  type ThemeId,
} from './theme';

export type UiLanguage = 'zh' | 'en';
export type AvatarPreset = 'kaomoji';
export type UiFontScale = 'compact' | 'standard' | 'comfortable';
export type CodeFontScale = 'compact' | 'standard' | 'comfortable';
export type MemberListPosition = 'top' | 'sidebar';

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
  /** UI display language: zh (default) or en. */
  language: UiLanguage;
  /** Fixed avatar visual preset; retained for persisted preference compatibility. */
  avatarPreset: AvatarPreset;
  /** Independent UI text font scale (never mutates html root font-size). */
  uiFontScale: UiFontScale;
  /** Independent monospace / code / diff font scale. */
  codeFontScale: CodeFontScale;
  /** Desktop member list placement; narrow chat areas temporarily use the top strip. */
  memberListPosition: MemberListPosition;
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  autoFollowDmTarget: true,
  resetDirectedTargetAfterSend: true,
  syncAllModelsOnProfileSwitch: true,
  dmSoundEnabled: true,
  appearance: 'dark',
  theme: 'yellow',
  language: 'zh',
  avatarPreset: 'kaomoji',
  uiFontScale: 'standard',
  codeFontScale: 'standard',
  memberListPosition: 'top',
};

const STORAGE_KEY = 'clawminions.desktop.preferences.v1';

type StorageReader = Pick<Storage, 'getItem'>;
type StorageWriter = Pick<Storage, 'setItem'>;

export function applyTypographyPreferences(prefs: Pick<UserPreferences, 'uiFontScale' | 'codeFontScale'>): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.style.setProperty('--ui-font-size', `${UI_FONT_SIZES[prefs.uiFontScale]}px`);
  root.style.setProperty('--code-font-size', `${CODE_FONT_SIZES[prefs.codeFontScale]}px`);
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
    input.theme === 'yellow' || input.theme === 'orange' || input.theme === 'pink' || input.theme === 'green'
      ? input.theme
      : fallback.theme;
  const language: UiLanguage =
    input.language === 'zh' || input.language === 'en' ? input.language : fallback.language;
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
    language,
    avatarPreset: 'kaomoji',
    uiFontScale,
    codeFontScale,
    memberListPosition: input.memberListPosition === 'top' || input.memberListPosition === 'sidebar'
      ? input.memberListPosition : fallback.memberListPosition,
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

let globalPreferences = loadUserPreferences();
let projectPreferences: Partial<UserPreferences> = {};
let projectKey = '';
let currentPreferences = globalPreferences;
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

function applyLayers(): UserPreferences {
  currentPreferences = { ...globalPreferences, ...projectPreferences };
  applyProjectSound(projectPreferences.dmSoundEnabled);
  applyTypographyPreferences(currentPreferences);
  if (typeof document !== 'undefined') {
    applyTheme(currentPreferences.theme);
    applyCustomAccent(projectPreferences.theme ? null : readStoredCustomAccent());
    applyAppearance(currentPreferences.appearance);
  }
  notify();
  return currentPreferences;
}

/** Keep the existing global key intact. A project stores only explicitly changed fields. */
export function selectPreferenceProject(workspace: string): void {
  const key = workspace ? `${STORAGE_KEY}.project:${workspace}` : '';
  if (key === projectKey) return;
  projectKey = key;
  projectPreferences = {};
  if (key) {
    try {
      const raw = JSON.parse(window.localStorage.getItem(key) ?? '{}');
      const valid = normalizeUserPreferences(raw);
      projectPreferences = Object.fromEntries(Object.entries(valid).filter(([k, v]) => raw?.[k] === v));
    } catch { /* No readable overrides. */ }
  }
  applyLayers();
}

export function updateUserPreferences(patch: Partial<UserPreferences>, scope: 'global' | 'project' = projectKey ? 'project' : 'global'): UserPreferences {
  if (scope === 'project') {
    if (!projectKey) return currentPreferences;
    projectPreferences = { ...projectPreferences, ...patch };
    try { window.localStorage.setItem(projectKey, JSON.stringify(projectPreferences)); }
    catch { /* Session only. */ }
  } else {
    globalPreferences = normalizeUserPreferences(patch, globalPreferences);
    saveUserPreferences(globalPreferences);
    if (patch.dmSoundEnabled !== undefined) setDmSoundEnabled(globalPreferences.dmSoundEnabled);
    if (patch.theme) saveTheme(globalPreferences.theme);
    if (patch.appearance) saveAppearance(globalPreferences.appearance);
  }
  return applyLayers();
}

export function resetUserPreferences(scope: 'global' | 'project' = 'global'): UserPreferences {
  if (scope === 'global') return updateUserPreferences(DEFAULT_USER_PREFERENCES, 'global');
  projectPreferences = {};
  try { if (projectKey) window.localStorage.removeItem(projectKey); }
  catch { /* Session only. */ }
  return applyLayers();
}

export function useUserPreferences() {
  const preferences = useSyncExternalStore(subscribeUserPreferences, getUserPreferences, getUserPreferences);
  return {
    preferences, globalPreferences, projectPreferences,
    updatePreferences: updateUserPreferences,
    resetPreferences: resetUserPreferences,
  };
}
