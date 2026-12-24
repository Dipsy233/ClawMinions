/** Desktop accent themes. Names match the TUI palettes so both front ends speak the same vocabulary. */
export const THEMES = [
  { id: 'yellow', label: '琥珀黄', swatch: '#ffd23f' },
  { id: 'reef', label: '珊瑚橙', swatch: '#ff7b5c' },
  { id: 'pink', label: '霓虹粉', swatch: '#ff5da2' },
  { id: 'green', label: '翡翠绿', swatch: '#3be88a' },
] as const;

export type ThemeId = (typeof THEMES)[number]['id'];

const STORAGE_KEY = 'clawminions.desktop.theme';
const CUSTOM_ACCENT_KEY = 'clawminions.desktop.customAccent';
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function isThemeId(value: unknown): value is ThemeId {
  return THEMES.some((theme) => theme.id === value);
}

export function isValidHexAccent(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value.trim());
}

export function readStoredCustomAccent(): string | null {
  try {
    const stored = window.localStorage.getItem(CUSTOM_ACCENT_KEY);
    return isValidHexAccent(stored) ? stored.trim() : null;
  } catch {
    return null;
  }
}

export function applyCustomAccent(accent: string | null): void {
  const root = document.documentElement;
  if (accent && isValidHexAccent(accent)) {
    const hex = accent.trim();
    root.style.setProperty('--accent', hex);
    root.style.setProperty('--accent-hover', `color-mix(in srgb, ${hex} 84%, white)`);
    root.style.setProperty('--accent-soft', `color-mix(in srgb, ${hex} 13%, transparent)`);
    root.style.setProperty('--accent-line', `color-mix(in srgb, ${hex} 48%, transparent)`);
  } else {
    root.style.removeProperty('--accent');
    root.style.removeProperty('--accent-hover');
    root.style.removeProperty('--accent-soft');
    root.style.removeProperty('--accent-line');
  }
}

export function saveCustomAccent(accent: string | null): void {
  const normalized = accent && isValidHexAccent(accent) ? accent.trim() : null;
  applyCustomAccent(normalized);
  try {
    if (normalized) window.localStorage.setItem(CUSTOM_ACCENT_KEY, normalized);
    else window.localStorage.removeItem(CUSTOM_ACCENT_KEY);
  } catch {
    /* session-only accent override */
  }
}

export function readStoredTheme(): ThemeId {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return isThemeId(stored) ? stored : 'yellow';
  } catch {
    return 'yellow';
  }
}

export function applyTheme(theme: ThemeId): void {
  const root = document.documentElement;
  if (theme === 'yellow') delete root.dataset.theme;
  else root.dataset.theme = theme;
}

export function saveTheme(theme: ThemeId): void {
  saveCustomAccent(null);
  applyTheme(theme);
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    /* storage can be unavailable in locked-down webviews; the theme still applies for this session */
  }
}
export const APPEARANCES = [
  { id: 'dark', label: '深色' },
  { id: 'light', label: '浅色' },
  { id: 'system', label: '跟随系统' },
] as const;
export type Appearance = (typeof APPEARANCES)[number]['id'];
const APPEARANCE_KEY = 'clawminions.desktop.appearance';

/** The installed app keeps its dark default; the page opened in a browser starts light. */
const defaultAppearance = (): Appearance => ('__TAURI_INTERNALS__' in globalThis ? 'dark' : 'light');

export function readStoredAppearance(): Appearance {
  try {
    const value = localStorage.getItem(APPEARANCE_KEY);
    return APPEARANCES.some(item => item.id === value) ? value as Appearance : defaultAppearance();
  } catch { return defaultAppearance(); }
}

export function applyAppearance(appearance: Appearance): void {
  document.documentElement.dataset.appearance = appearance === 'system'
    ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : appearance;
}

export function saveAppearance(appearance: Appearance): void {
  applyAppearance(appearance);
  try { localStorage.setItem(APPEARANCE_KEY, appearance); } catch { /* Session-only appearance. */ }
}

/** Install once at the composition root; hidden windows spend no work on decorative motion. */
export function watchDisplayPreferences(getAppearance = readStoredAppearance): () => void {
  const scheme = matchMedia('(prefers-color-scheme: light)');
  const updateScheme = () => applyAppearance(getAppearance());
  const updateVisibility = () => { document.documentElement.dataset.background = String(document.hidden); };
  scheme.addEventListener('change', updateScheme);
  document.addEventListener('visibilitychange', updateVisibility);
  updateScheme();
  updateVisibility();
  return () => {
    scheme.removeEventListener('change', updateScheme);
    document.removeEventListener('visibilitychange', updateVisibility);
  };
}
