/** Desktop accent themes. Names match the TUI palettes so both front ends speak the same vocabulary. */
export const THEMES = [
  { id: 'yellow', label: '琥珀黄', swatch: '#ffd23f' },
  { id: 'reef', label: '珊瑚橙', swatch: '#ff7b5c' },
  { id: 'pink', label: '霓虹粉', swatch: '#ff5da2' },
  { id: 'green', label: '翡翠绿', swatch: '#3be88a' },
] as const;

export type ThemeId = (typeof THEMES)[number]['id'];

const STORAGE_KEY = 'clawminions.desktop.theme';

function isThemeId(value: unknown): value is ThemeId {
  return THEMES.some((theme) => theme.id === value);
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

export function readStoredAppearance(): Appearance {
  try {
    const value = localStorage.getItem(APPEARANCE_KEY);
    return APPEARANCES.some(item => item.id === value) ? value as Appearance : 'dark';
  } catch { return 'dark'; }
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
export function watchDisplayPreferences(): () => void {
  const scheme = matchMedia('(prefers-color-scheme: light)');
  const updateScheme = () => applyAppearance(readStoredAppearance());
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
