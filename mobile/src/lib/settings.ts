import { useSyncExternalStore } from 'react';
import { setActiveAvatarPresetOverride } from '@claw-web/lib/avatars';
import { setActiveWordConfigOverride } from '@claw-web/lib/format';
import { UI_FONT_SIZES, CODE_FONT_SIZES, type AvatarPreset, type UiLanguage, type WordStyle } from '@claw-web/lib/preferences';

export type FontScale = 'compact' | 'standard' | 'comfortable';
export type AppearanceMode = 'dark' | 'light' | 'system';
export type AccentTheme = 'yellow' | 'reef' | 'pink' | 'green';
export type { AvatarPreset, UiLanguage, WordStyle };

export const ACCENT_THEMES: ReadonlyArray<{ id: AccentTheme; label: string; swatch: string }> = [
  { id: 'yellow', label: '琥珀黄', swatch: '#ffd23f' },
  { id: 'reef', label: '珊瑚橙', swatch: '#ff7b5c' },
  { id: 'pink', label: '霓虹粉', swatch: '#ff5da2' },
  { id: 'green', label: '翡翠绿', swatch: '#3be88a' },
];

export const APPEARANCE_MODES: ReadonlyArray<{ id: AppearanceMode; label: string }> = [
  { id: 'dark', label: '深色' },
  { id: 'light', label: '浅色' },
  { id: 'system', label: '跟随系统' },
];

export const WORD_STYLE_OPTIONS: ReadonlyArray<{ id: WordStyle; label: string; hint: string }> = [
  { id: 'plain', label: '标准专业', hint: '领队 / 成员' },
  { id: 'ship', label: '航海皮肤', hint: '大副 / 船长' },
];

export const LANGUAGE_OPTIONS: ReadonlyArray<{ id: UiLanguage; label: string; hint: string }> = [
  { id: 'zh', label: '简体中文', hint: '中文' },
  { id: 'en', label: 'English', hint: 'EN' },
];

export const AVATAR_PRESET_OPTIONS: ReadonlyArray<{ id: AvatarPreset; label: string; sample: string }> = [
  { id: 'kaomoji', label: '颜文字', sample: '•ᴗ•' },
  { id: 'claw', label: '钳爪风', sample: '(\\/)' },
  { id: 'minimal', label: '极简点', sample: '◆ / ●' },
];

export interface MobileSettings {
  appearance: AppearanceMode;
  theme: AccentTheme;
  wordStyle: WordStyle;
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
  wordStyle: 'plain',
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
const VALID_FONT_SCALES = new Set<FontScale>(['compact', 'standard', 'comfortable']);
const VALID_APPEARANCES = new Set<AppearanceMode>(['dark', 'light', 'system']);
const VALID_THEMES = new Set<AccentTheme>(['yellow', 'reef', 'pink', 'green']);
const VALID_WORD_STYLES = new Set<WordStyle>(['plain', 'ship']);
const VALID_LANGUAGES = new Set<UiLanguage>(['zh', 'en']);
const VALID_AVATAR_PRESETS = new Set<AvatarPreset>(['kaomoji', 'claw', 'minimal']);

export function normalizeMobileSettings(raw: unknown): MobileSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_MOBILE_SETTINGS };
  }
  const input = raw as Record<string, unknown>;
  const fontScale = VALID_FONT_SCALES.has(input.fontScale as FontScale)
    ? (input.fontScale as FontScale)
    : DEFAULT_MOBILE_SETTINGS.fontScale;
  const appearance = VALID_APPEARANCES.has(input.appearance as AppearanceMode)
    ? (input.appearance as AppearanceMode)
    : DEFAULT_MOBILE_SETTINGS.appearance;
  const theme = VALID_THEMES.has(input.theme as AccentTheme)
    ? (input.theme as AccentTheme)
    : DEFAULT_MOBILE_SETTINGS.theme;
  const wordStyle = VALID_WORD_STYLES.has(input.wordStyle as WordStyle)
    ? (input.wordStyle as WordStyle)
    : DEFAULT_MOBILE_SETTINGS.wordStyle;
  const language = VALID_LANGUAGES.has(input.language as UiLanguage)
    ? (input.language as UiLanguage)
    : DEFAULT_MOBILE_SETTINGS.language;
  const avatarPreset = VALID_AVATAR_PRESETS.has(input.avatarPreset as AvatarPreset)
    ? (input.avatarPreset as AvatarPreset)
    : DEFAULT_MOBILE_SETTINGS.avatarPreset;
  return {
    appearance,
    theme,
    wordStyle,
    language,
    avatarPreset,
    defaultShowTraces: typeof input.defaultShowTraces === 'boolean'
      ? input.defaultShowTraces
      : DEFAULT_MOBILE_SETTINGS.defaultShowTraces,
    fontScale,
    codeFontScale: VALID_FONT_SCALES.has(input.codeFontScale as FontScale) ? input.codeFontScale as FontScale : 'standard',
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
    target.setItem(STORAGE_KEY, JSON.stringify(settings));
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
  setActiveWordConfigOverride({ language: settings.language, wordStyle: settings.wordStyle });
  setActiveAvatarPresetOverride(settings.avatarPreset);
}

export function applyMobileSettingsToDocument(settings: MobileSettings): void {
  syncMobileOverrides(settings);
  if (typeof document === 'undefined' || !document.documentElement) return;
  const root = document.documentElement;
  const effectiveAppearance = resolveEffectiveAppearance(settings.appearance);
  root.dataset.appearance = effectiveAppearance;
  if (settings.theme === 'yellow') delete root.dataset.theme;
  else root.dataset.theme = settings.theme;
  root.dataset.fontScale = settings.fontScale;
  root.style.setProperty('--ui-font-size', `${UI_FONT_SIZES[settings.fontScale]}px`);
  root.style.setProperty('--code-font-size', `${CODE_FONT_SIZES[settings.codeFontScale]}px`);
  root.dataset.wordStyle = settings.wordStyle;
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
