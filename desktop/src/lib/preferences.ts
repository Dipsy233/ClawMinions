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
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  autoFollowDmTarget: true,
  resetDirectedTargetAfterSend: true,
  syncAllModelsOnProfileSwitch: true,
  dmSoundEnabled: true,
  appearance: 'dark',
  theme: 'yellow',
};

const STORAGE_KEY = 'clawminions.desktop.preferences.v1';

type StorageReader = Pick<Storage, 'getItem'>;
type StorageWriter = Pick<Storage, 'setItem'>;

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
  currentPreferences = next;
  saveUserPreferences(next);
  if (soundChanged) setDmSoundEnabled(next.dmSoundEnabled);
  if (themeChanged) saveTheme(next.theme);
  if (appearanceChanged) saveAppearance(next.appearance);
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
