import type {
  AvatarBadge, AvatarContext, AvatarProvider, BuiltinThemeName, GlyphSet, ThemePalette, UiBehaviorConfig,
} from './types.js';

/** Strict 3-column visual width kaomoji pool (verified CJK/SSH alignment safe). */
export const DEFAULT_KAOMOJI_FACES: readonly string[] = [
  '•ᴗ•', '◕‿◕', 'ò_ó', 'ᵔᴥᵔ', '⊙_⊙', '^‿^', '-‿-', '°o°', '>‿<', '•_•',
  'ˇωˇ', '•ω•', '◔_◔', '≖_≖', 'ᵒᴥᵒ', 'σ_σ', 'ó‿ò', '¬_¬', 'ˆ⌣ˆ', 'ᴖ‿ᴖ',
  'º_º', '◉_◉', '·ᴥ·', 'Ò‿Ó', 'ᵕᴗᵕ', '˘ᵕ˘', '•̀ᴗ•́', '⁰▿⁰', '˘▾˘', '•▿•',
];

export const DEFAULT_ASCII_FACES: readonly string[] = [
  '^_^', 'o_O', '-_-', '>_<', '*_*', '0_0', '=_=', 'T_T', 'u_u', 'x_x',
  '@_@', '._.', 'e_e', 'q_p', 'n_n', 'v_v', '$_$', '#_#', '~_~', 'O_o',
];

export const DEFAULT_ROOT_FACE = '◕ᴗ◕';
export const DEFAULT_ASCII_ROOT_FACE = '^o^';

function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function shuffledIndices(length: number, seedText: string): number[] {
  const indices = Array.from({ length }, (_, i) => i);
  let state = hashSeed(seedText || 'clawminions') || 1;
  const nextRand = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
  for (let i = length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = indices[i]!;
    indices[i] = indices[j]!;
    indices[j] = tmp;
  }
  return indices;
}

export interface KaomojiOptions {
  pill?: boolean;
  rootFace?: string;
  asciiRootFace?: string;
  faces?: readonly string[];
  asciiFaces?: readonly string[];
}

/** Default AvatarProvider: deterministic kaomoji face + colored badge pill, stable across `clawminions resume`. */
export function createKaomojiAvatarProvider(options: KaomojiOptions = {}): AvatarProvider {
  const uniFaces = options.faces?.length ? options.faces : DEFAULT_KAOMOJI_FACES;
  const ascFaces = options.asciiFaces?.length ? options.asciiFaces : DEFAULT_ASCII_FACES;
  const rootUni = options.rootFace ?? DEFAULT_ROOT_FACE;
  const rootAsc = options.asciiRootFace ?? DEFAULT_ASCII_ROOT_FACE;
  const pill = options.pill ?? true;
  let cachedRunId = '';
  let cachedPool: number[] = [];

  return {
    id: 'kaomoji',
    cellWidth: pill ? 5 : 3,
    resolve(ctx: AvatarContext): AvatarBadge {
      const faces = ctx.charset === 'ascii' ? ascFaces : uniFaces;
      if (ctx.isRoot) {
        const raw = ctx.charset === 'ascii' ? rootAsc : rootUni;
        return { text: pill ? ` ${raw} ` : raw, colorIndex: 0, pill, dimmed: false };
      }
      if (ctx.runId !== cachedRunId || cachedPool.length !== faces.length) {
        cachedRunId = ctx.runId;
        cachedPool = shuffledIndices(faces.length, ctx.runId);
      }
      const slot = Math.max(0, ctx.orderIndex - 1);
      const faceIdx = cachedPool[slot % cachedPool.length] ?? (slot % faces.length);
      const face = faces[faceIdx % faces.length]!;
      const dimmed = ctx.status === 'idle' || ctx.status === 'done' || ctx.status === 'retired';
      return {
        text: pill ? ` ${face} ` : face,
        colorIndex: (faceIdx + slot) % 7,
        pill,
        dimmed,
      };
    },
  };
}

/** Minimal geometric dot/diamond avatar preset. */
export function createMinimalAvatarProvider(pill = false): AvatarProvider {
  return {
    id: 'minimal',
    cellWidth: pill ? 4 : 2,
    resolve(ctx: AvatarContext): AvatarBadge {
      const tag = ctx.isRoot
        ? (ctx.charset === 'ascii' ? 'R*' : '◆ ')
        : (ctx.charset === 'ascii' ? `#${ctx.orderIndex % 10}` : '● ');
      const dimmed = !ctx.isRoot && (ctx.status === 'idle' || ctx.status === 'done' || ctx.status === 'retired');
      return {
        text: pill ? ` ${tag.trim().padEnd(2)} ` : tag,
        colorIndex: ctx.orderIndex % 7,
        pill,
        dimmed,
      };
    },
  };
}

/** Playful ClawMinions crustacean/pincer preset. */
export function createClawAvatarProvider(pill = true): AvatarProvider {
  const faces = ['(\\/)', '[><]', '{oo}', '<••>', '(°°)', '[°°]', '{><}'];
  const asc = ['(\\/)', '[><]', '{oo}', '<..>', '(oo)', '[oo]', '{><}'];
  return {
    id: 'claw',
    cellWidth: pill ? 6 : 4,
    resolve(ctx: AvatarContext): AvatarBadge {
      const pool = ctx.charset === 'ascii' ? asc : faces;
      const raw = ctx.isRoot ? '(\\/)' : pool[(ctx.orderIndex - 1) % pool.length]!;
      const dimmed = !ctx.isRoot && (ctx.status === 'idle' || ctx.status === 'done' || ctx.status === 'retired');
      return { text: pill ? ` ${raw} ` : raw, colorIndex: ctx.orderIndex % 7, pill, dimmed };
    },
  };
}

export const NONE_AVATAR_PROVIDER: AvatarProvider = {
  id: 'none',
  cellWidth: 0,
  resolve: () => ({ text: '', colorIndex: 0, pill: false, dimmed: false }),
};

/**
 * Built-in palettes:
 * - `reef` (default, signature) — crab-shell coral on deep-sea slate, lagoon-teal waiting, sunlit-sand working,
 *   sea-glass done; badges are reef creatures (coral, lagoon, sand, kelp, jelly, shrimp, deep water)
 * - `pink`   — neon sunset pink + aqua accents + plum shadows
 * - `yellow` — golden-hour amber + azure accents + warm sandstone shadows
 * - `green`  — emerald + bay cyan + lime accents + cedar shadows
 */
export const BUILTIN_THEMES: Record<BuiltinThemeName, ThemePalette> = {
  reef: {
    name: 'reef',
    brand: '#ff7b5c',
    text: '#e4eef2',
    muted: '#8ea5b1',
    dim: '#566d79',
    border: '#1f3440',
    selectionBg: '#12303b',
    selectionFg: '#f2fbff',
    userText: '#ffb59e',
    working: '#ffc861',
    waiting: '#46d3cf',
    queued: '#8fa2ff',
    done: '#72e0a1',
    retry: '#ffa24c',
    error: '#ff5d73',
    rootBadgeBg: '#ff7b5c',
    rootBadgeFg: '#1a0b07',
    avatarBadges: [
      { bg: '#3a1d17', fg: '#ff8a6b' },
      { bg: '#0f3133', fg: '#4fd8d2' },
      { bg: '#3a3015', fg: '#ffcf6e' },
      { bg: '#173320', fg: '#7fe3a3' },
      { bg: '#2a1f3f', fg: '#b9a1ff' },
      { bg: '#3b1a2b', fg: '#ff8fc0' },
      { bg: '#122640', fg: '#73b4ff' },
    ],
  },
  pink: {
    name: 'pink',
    brand: '#ff5da2',
    text: '#f8eef6',
    muted: '#b8a3c2',
    dim: '#786282',
    border: '#3b2442',
    selectionBg: '#2d1934',
    selectionFg: '#fff2fa',
    userText: '#ff8ec6',
    working: '#ff6bb0',
    waiting: '#3ee6e0',
    queued: '#b692ff',
    done: '#5af0a6',
    retry: '#ff965a',
    error: '#ff4f6d',
    rootBadgeBg: '#ff5da2',
    rootBadgeFg: '#190711',
    avatarBadges: [
      { bg: '#3d152b', fg: '#ff6bb0' },
      { bg: '#103136', fg: '#4ce8e0' },
      { bg: '#3d2018', fg: '#ff9666' },
      { bg: '#123326', fg: '#5af0a6' },
      { bg: '#2a1a40', fg: '#c49cff' },
      { bg: '#3b2e12', fg: '#ffd15c' },
      { bg: '#3b1635', fg: '#ff7ee2' },
    ],
  },
  yellow: {
    name: 'yellow',
    brand: '#ffc83b',
    text: '#f5efe4',
    muted: '#afa593',
    dim: '#6e6658',
    border: '#363024',
    selectionBg: '#2e2616',
    selectionFg: '#fff9ec',
    userText: '#ffdc73',
    working: '#ffd24c',
    waiting: '#5cc4ff',
    queued: '#b99aff',
    done: '#6ee68d',
    retry: '#ff8b3d',
    error: '#ff5449',
    rootBadgeBg: '#ffc83b',
    rootBadgeFg: '#1a1305',
    avatarBadges: [
      { bg: '#3b2f10', fg: '#ffd24c' },
      { bg: '#112a3d', fg: '#66c7ff' },
      { bg: '#3d2112', fg: '#ff944d' },
      { bg: '#153320', fg: '#6ee68d' },
      { bg: '#291d3d', fg: '#c3a3ff' },
      { bg: '#113030', fg: '#5ce0d2' },
      { bg: '#3b1a24', fg: '#ff859d' },
    ],
  },
  green: {
    name: 'green',
    brand: '#3be88a',
    text: '#e8f5ee',
    muted: '#94b0a2',
    dim: '#567063',
    border: '#1f3329',
    selectionBg: '#162b21',
    selectionFg: '#effff6',
    userText: '#78f5b2',
    working: '#4cf097',
    waiting: '#4ad8ff',
    queued: '#a695ff',
    done: '#a8f568',
    retry: '#ffaa3b',
    error: '#ff5757',
    rootBadgeBg: '#3be88a',
    rootBadgeFg: '#061a0f',
    avatarBadges: [
      { bg: '#113622', fg: '#4cf097' },
      { bg: '#0f2d3b', fg: '#5cdbff' },
      { bg: '#233612', fg: '#b0f566' },
      { bg: '#382b10', fg: '#ffca4d' },
      { bg: '#241c3d', fg: '#b59eff' },
      { bg: '#103330', fg: '#4de6cf' },
      { bg: '#3b1c22', fg: '#ff857a' },
    ],
  },
};

const CUSTOM_THEMES = new Map<string, ThemePalette>();

/** Register a custom named ThemePalette at runtime so users/plugins can extend beyond pink/yellow/green. */
export function registerTheme(palette: ThemePalette): void {
  if (!palette.name?.trim()) throw new Error('ThemePalette.name must be a nonempty string');
  CUSTOM_THEMES.set(palette.name.trim().toLowerCase(), palette);
}

export function listThemeNames(): string[] {
  return [...Object.keys(BUILTIN_THEMES), ...CUSTOM_THEMES.keys()];
}

const THEME_ALIASES: Record<string, BuiltinThemeName> = {
  reef: 'reef',
  coral: 'reef',
  sea: 'reef',
  pink: 'pink',
  vice: 'pink',
  yellow: 'yellow',
  amber: 'yellow',
  gold: 'yellow',
  green: 'green',
  grove: 'green',
  emerald: 'green',
};

export function lookupTheme(name?: string): ThemePalette {
  const key = (name ?? 'reef').trim().toLowerCase();
  if (CUSTOM_THEMES.has(key)) return CUSTOM_THEMES.get(key)!;
  const builtin = THEME_ALIASES[key] ?? 'reef';
  return BUILTIN_THEMES[builtin];
}

/**
 * A little boat drifting on the waves while the crew works; calm water when idle.
 * Every frame has the same width so the top bar never jitters.
 */
function boatFrames(hull: string, waveA: string, waveB: string): { still: string; frames: string[] } {
  const field = 9;
  const offsets = [1, 2, 3, 2];
  const frames: string[] = [];
  for (let k = 0; k < offsets.length * 2; k++) {
    const off = offsets[Math.floor(k / 2)]!;
    let s = '';
    for (let i = 0; i < field; i++) {
      if (i >= off && i < off + hull.length) s += hull[i - off];
      else s += (i + k) % 2 === 0 ? waveA : waveB;
    }
    frames.push(s);
  }
  const still = waveA.repeat(2) + hull + waveA.repeat(field - 2 - hull.length);
  return { still, frames };
}

const UNI_BOAT = boatFrames('\\_▲_/', '~', '≈');
const ASC_BOAT = boatFrames('\\_^_/', '~', '-');

export const UNICODE_GLYPHS: GlyphSet = {
  mode: 'unicode',
  brandIcon: UNI_BOAT.still,
  brandFrames: UNI_BOAT.frames,
  spin: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'],
  tee: '├ ',
  elbow: '└ ',
  pipe: '│ ',
  blank: '  ',
  foldOpen: '▾',
  foldClosed: '▸',
  barFull: '▮',
  barEmpty: '▯',
  prompt: '›',
  arrowRight: '→',
  arrowLeft: '←',
  mail: '✉',
  status: {
    running: '⠹',
    queued: '⏳',
    waiting: '●',
    idle: '○',
    done: '✓',
    retry: '↻',
    failed: '✗',
    retired: '·',
  },
  lane: {
    model: '█',
    tool: '▓',
    wait: '░',
    idle: '·',
    error: '!',
  },
  seals: {
    delegableMark: '⇢',
    deliver: '⚑',
    deferred: '⊞',
    writable: '✎',
    protected: '⊘',
  },
};

export const ASCII_GLYPHS: GlyphSet = {
  mode: 'ascii',
  brandIcon: ASC_BOAT.still,
  brandFrames: ASC_BOAT.frames,
  spin: ['-', '\\', '|', '/'],
  tee: '|- ',
  elbow: '`- ',
  pipe: '|  ',
  blank: '   ',
  foldOpen: 'v',
  foldClosed: '>',
  barFull: '#',
  barEmpty: '-',
  prompt: '>',
  arrowRight: '->',
  arrowLeft: '<-',
  mail: '@',
  status: {
    running: '*',
    queued: '~',
    waiting: '?',
    idle: 'o',
    done: '+',
    retry: 'r',
    failed: 'x',
    retired: '.',
  },
  lane: {
    model: '#',
    tool: '=',
    wait: ':',
    idle: '.',
    error: '!',
  },
  seals: {
    delegableMark: '->',
    deliver: '[OK]',
    deferred: '[..]',
    writable: 'W:',
    protected: 'RO:',
  },
};

export const DEFAULT_BEHAVIOR: UiBehaviorConfig = {
  bellOnQuestion: true,
  osc7501Status: true,
  windowTitle: true,
  showSquadStrip: true,
  defaultSort: 'tree',
  receiptOnExit: true,
  layout: 'inline',
  labels: {},
};
