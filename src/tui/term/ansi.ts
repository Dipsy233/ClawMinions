import type { MemberStatus } from '../../presentation/view/index.js';
import type { AvatarBadge, ThemePalette, UiSkin } from '../skin/types.js';

export type ColorDepth = 'truecolor' | '256' | '16' | 'none';

export function detectColorDepth(env: NodeJS.ProcessEnv = process.env): ColorDepth {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return 'none';
  if (env.FORCE_COLOR === '0') return 'none';
  if (env.FORCE_COLOR === '3') return 'truecolor';
  if (env.FORCE_COLOR === '2') return '256';
  if (env.FORCE_COLOR === '1') return '16';
  const ct = (env.COLORTERM ?? '').toLowerCase();
  if (ct === 'truecolor' || ct === '24bit' || env.WT_SESSION) return 'truecolor';
  const term = (env.TERM ?? '').toLowerCase();
  if (term === 'dumb') return 'none';
  if (term.includes('256color')) return '256';
  return 'truecolor';
}

function parseHex(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, '');
  const full = clean.length === 3
    ? clean.split('').map(c => c + c).join('')
    : clean.padEnd(6, '0');
  const num = Number.parseInt(full.slice(0, 6), 16) || 0;
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function rgbTo256(r: number, g: number, b: number): number {
  if (r === g && g === b) {
    if (r < 8) return 16;
    if (r > 248) return 231;
    return Math.round(((r - 8) / 247) * 24) + 232;
  }
  const ri = Math.round((r / 255) * 5);
  const gi = Math.round((g / 255) * 5);
  const bi = Math.round((b / 255) * 5);
  return 16 + 36 * ri + 6 * gi + bi;
}

function rgbTo16(r: number, g: number, b: number, bg: boolean): number {
  const bright = (r + g + b) / 3 > 140 ? 60 : 0;
  const base = bg ? 40 : 30;
  const max = Math.max(r, g, b);
  if (max - Math.min(r, g, b) < 32) return base + (max > 100 ? 7 : 0) + (max > 190 ? 60 : 0);
  const code = (r > 110 ? 1 : 0) | (g > 110 ? 2 : 0) | (b > 110 ? 4 : 0);
  return base + code + bright;
}

function compileCode(hex: string, depth: ColorDepth, bg = false): string {
  if (depth === 'none' || !hex) return '';
  const [r, g, b] = parseHex(hex);
  if (depth === 'truecolor') return `\x1b[${bg ? 48 : 38};2;${r};${g};${b}m`;
  if (depth === '256') return `\x1b[${bg ? 48 : 38};5;${rgbTo256(r, g, b)}m`;
  return `\x1b[${rgbTo16(r, g, b, bg)}m`;
}

export type ColorRole =
  | 'brand' | 'text' | 'muted' | 'dim' | 'border' | 'userText'
  | 'working' | 'waiting' | 'queued' | 'done' | 'retry' | 'error';

export class Styler {
  private readonly fgCodes: Record<ColorRole, string>;
  private readonly selCode: string;
  private readonly rootPillCode: string;
  private readonly avatarPillCodes: string[];
  private readonly avatarFgCodes: string[];
  readonly enabled: boolean;

  constructor(readonly palette: ThemePalette, readonly depth: ColorDepth) {
    this.enabled = depth !== 'none';
    const f = (hex: string) => compileCode(hex, depth, false);
    const b = (hex: string) => compileCode(hex, depth, true);
    this.fgCodes = {
      brand: f(palette.brand),
      text: f(palette.text),
      muted: f(palette.muted),
      dim: f(palette.dim),
      border: f(palette.border),
      userText: f(palette.userText),
      working: f(palette.working),
      waiting: f(palette.waiting),
      queued: f(palette.queued),
      done: f(palette.done),
      retry: f(palette.retry),
      error: f(palette.error),
    };
    this.selCode = this.enabled
      ? `${b(palette.selectionBg)}${palette.selectionFg ? f(palette.selectionFg) : ''}`
      : '\x1b[7m';
    this.rootPillCode = this.enabled
      ? `${b(palette.rootBadgeBg)}${f(palette.rootBadgeFg)}\x1b[1m`
      : '\x1b[1m';
    this.avatarPillCodes = palette.avatarBadges.map(x => `${b(x.bg)}${f(x.fg)}`);
    this.avatarFgCodes = palette.avatarBadges.map(x => f(x.fg));
  }

  fg(role: ColorRole, text: string): string {
    if (!text) return '';
    const code = this.fgCodes[role];
    return code ? `${code}${text}\x1b[0m` : text;
  }

  bold(text: string, role?: ColorRole): string {
    if (!text) return '';
    if (!this.enabled) return text;
    const code = role ? this.fgCodes[role] : '';
    return `\x1b[1m${code}${text}\x1b[0m`;
  }

  dim(text: string): string {
    if (!text) return '';
    return this.enabled ? `${this.fgCodes.dim}${text}\x1b[0m` : text;
  }

  muted(text: string): string {
    if (!text) return '';
    return this.enabled ? `${this.fgCodes.muted}${text}\x1b[0m` : text;
  }

  selected(text: string): string {
    if (!text) return '';
    const inner = text.replace(/\x1b\[0m/g, `\x1b[0m${this.selCode}`);
    return `${this.selCode}${inner}\x1b[0m`;
  }

  inverse(text: string): string {
    return `\x1b[7m${text}\x1b[0m`;
  }

  statusRole(status: MemberStatus): ColorRole {
    switch (status) {
      case 'running': return 'working';
      case 'queued': return 'queued';
      case 'waiting': return 'waiting';
      case 'done': return 'done';
      case 'retry': return 'retry';
      case 'failed': return 'error';
      case 'idle':
      case 'retired':
        return 'dim';
    }
  }

  status(status: MemberStatus, text: string): string {
    return this.fg(this.statusRole(status), text);
  }

  avatar(badge: AvatarBadge, isRoot: boolean): string {
    if (!badge.text) return '';
    if (!this.enabled) return badge.pill ? `[${badge.text.trim()}]` : badge.text;
    if (isRoot) return `${this.rootPillCode}${badge.text}\x1b[0m`;
    const idx = Math.abs(badge.colorIndex) % Math.max(1, this.avatarPillCodes.length);
    if (badge.dimmed) {
      return `\x1b[2m${badge.pill ? this.avatarPillCodes[idx] : this.avatarFgCodes[idx]}${badge.text}\x1b[0m`;
    }
    return `${badge.pill ? this.avatarPillCodes[idx] : this.avatarFgCodes[idx]}${badge.text}\x1b[0m`;
  }
}

export function createStyler(skin: UiSkin, env?: NodeJS.ProcessEnv): Styler {
  return new Styler(skin.theme, detectColorDepth(env));
}
