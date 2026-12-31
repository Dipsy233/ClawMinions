import { useSyncExternalStore } from 'react';
import { setActiveAvatarPresetOverride } from '@claw-web/lib/avatars';
import { setActiveWordConfigOverride } from '@claw-web/lib/format';
import {
  applyTypographyPreferences, isFontScale, type AvatarPreset, type UiFontScale as FontScale, type UiLanguage,
} from '@claw-web/lib/preferences';
import {
  applyTheme, isAppearance, isThemeId, type Appearance as AppearanceMode, type ThemeId as AccentTheme,
} from '@claw-web/lib/theme';

export { APPEARANCES as APPEARANCE_MODES, THEMES as ACCENT_THEMES } from '@claw-web/lib/theme';
export type { AccentTheme, AppearanceMode, AvatarPreset, FontScale, UiLanguage };

export const LANGUAGE_OPTIONS: ReadonlyArray<{ id: UiLanguage; label: string; hint: string }> = [
  { id: 'zh', label: '简体中文', hint: '中文' },
  { id: 'en', label: 'English', hint: 'EN' },
];

export interface MobileSettings {
  appearance: AppearanceMode;
  theme: AccentTheme;
  language: UiLanguage;
  avatarPreset: AvatarPreset;
  defaultShowTraces: boolean;
  fontScale: FontScale;
  codeFontScale: FontScale;
  reducedMotion: boolean;
  hapticAlerts: boolean;
  enterToSend: boolean;
  autoFollowDmTarget: boolean;
  resetDirectedTargetAfterSend: boolean;
}

export const DEFAULT_MOBILE_SETTINGS: MobileSettings = {
  appearance: 'dark',
  theme: 'yellow',
  language: 'zh',
  avatarPreset: 'kaomoji',
  defaultShowTraces: false,
  fontScale: 'standard',
  codeFontScale: 'standard',
  reducedMotion: false,
  hapticAlerts: true,
  enterToSend: false,
  autoFollowDmTarget: true,
  resetDirectedTargetAfterSend: true,
};

const STORAGE_KEY = 'clawminions.mobile.settings.v1';

export function normalizeMobileSettings(raw: unknown): MobileSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_MOBILE_SETTINGS };
  }
  const input = raw as Record<string, unknown>;
  return {
    appearance: isAppearance(input.appearance) ? input.appearance : DEFAULT_MOBILE_SETTINGS.appearance,
    theme: isThemeId(input.theme) ? input.theme : DEFAULT_MOBILE_SETTINGS.theme,
    language: LANGUAGE_OPTIONS.find(option => option.id === input.language)?.id ?? DEFAULT_MOBILE_SETTINGS.language,
    avatarPreset: DEFAULT_MOBILE_SETTINGS.avatarPreset,
    defaultShowTraces: typeof input.defaultShowTraces === 'boolean'
      ? input.defaultShowTraces
      : DEFAULT_MOBILE_SETTINGS.defaultShowTraces,
    fontScale: isFontScale(input.fontScale) ? input.fontScale : DEFAULT_MOBILE_SETTINGS.fontScale,
    codeFontScale: isFontScale(input.codeFontScale) ? input.codeFontScale : DEFAULT_MOBILE_SETTINGS.codeFontScale,
    reducedMotion: typeof input.reducedMotion === 'boolean'
      ? input.reducedMotion
      : DEFAULT_MOBILE_SETTINGS.reducedMotion,
    hapticAlerts: typeof input.hapticAlerts === 'boolean'
      ? input.hapticAlerts
      : DEFAULT_MOBILE_SETTINGS.hapticAlerts,
    enterToSend: typeof input.enterToSend === 'boolean'
      ? input.enterToSend
      : DEFAULT_MOBILE_SETTINGS.enterToSend,
    autoFollowDmTarget: typeof input.autoFollowDmTarget === 'boolean'
      ? input.autoFollowDmTarget
      : DEFAULT_MOBILE_SETTINGS.autoFollowDmTarget,
    resetDirectedTargetAfterSend: typeof input.resetDirectedTargetAfterSend === 'boolean'
      ? input.resetDirectedTargetAfterSend
      : DEFAULT_MOBILE_SETTINGS.resetDirectedTargetAfterSend,
  };
}

export function loadMobileSettings(storage?: Pick<Storage, 'getItem'>): MobileSettings {
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return { ...DEFAULT_MOBILE_SETTINGS };
    const raw = target.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MOBILE_SETTINGS };
    return normalizeMobileSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_MOBILE_SETTINGS };
  }
}

export function saveMobileSettings(
  settings: MobileSettings,
  storage?: Pick<Storage, 'setItem'>,
): void {
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return;
    target.setItem(STORAGE_KEY, JSON.stringify(normalizeMobileSettings(settings)));
  } catch {
    /* ignore storage quota / private mode errors */
  }
}

function resolveEffectiveAppearance(appearance: AppearanceMode): 'dark' | 'light' {
  if (appearance !== 'system') return appearance;
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }
  } catch {
    /* ignore */
  }
  return 'dark';
}

export function syncMobileOverrides(settings: MobileSettings): void {
  setActiveWordConfigOverride({ language: settings.language });
  setActiveAvatarPresetOverride(settings.avatarPreset);
}

export function applyMobileSettingsToDocument(settings: MobileSettings): void {
  syncMobileOverrides(settings);
  if (typeof document === 'undefined' || !document.documentElement) return;
  const root = document.documentElement;
  const effectiveAppearance = resolveEffectiveAppearance(settings.appearance);
  root.dataset.appearance = effectiveAppearance;
  applyTheme(settings.theme);
  root.dataset.fontScale = settings.fontScale;
  applyTypographyPreferences({ uiFontScale: settings.fontScale, codeFontScale: settings.codeFontScale });
  root.dataset.lang = settings.language;
  root.dataset.motion = settings.reducedMotion ? 'reduced' : 'full';
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) {
    themeMeta.setAttribute('content', effectiveAppearance === 'light' ? '#f7f8fa' : '#09090b');
  }
}

export function triggerHaptic(pattern: number | number[], enabled: boolean): void {
  if (!enabled) return;
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(pattern);
    }
  } catch {
    /* ignore unsupported vibration errors */
  }
}

let currentSettings: MobileSettings = loadMobileSettings();
applyMobileSettingsToDocument(currentSettings);
const listeners = new Set<() => void>();

if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  try {
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    mq.addEventListener?.('change', () => {
      if (currentSettings.appearance === 'system') {
        applyMobileSettingsToDocument(currentSettings);
      }
    });
  } catch {
    /* ignore */
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): MobileSettings {
  return currentSettings;
}

export function updateMobileSettings(patch: Partial<MobileSettings>): MobileSettings {
  const next = normalizeMobileSettings({ ...currentSettings, ...patch });
  currentSettings = next;
  saveMobileSettings(next);
  applyMobileSettingsToDocument(next);
  for (const listener of listeners) listener();
  return next;
}

export function resetMobileSettings(): MobileSettings {
  return updateMobileSettings(DEFAULT_MOBILE_SETTINGS);
}

export function useMobileSettings() {
  const settings = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return {
    settings,
    updateSettings: updateMobileSettings,
    resetSettings: resetMobileSettings,
  };
}
