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
 * Three curated GTA-inspired split-tone palettes:
 * 1. `pink`   — Vice City / Leonida Neon Sunset (hot flamingo pink + Ocean Drive aqua + twilight plum shadows)
 * 2. `yellow` — Los Santos Golden Hour (Vinewood sunburst gold + Pacific azure + warm asphalt sandstone)
 * 3. `green`  — Grove Street Night-Run (lush street-turf emerald + San Fierro bay cyan + cash lime + cedar shadows)
 */
export const BUILTIN_THEMES: Record<BuiltinThemeName, ThemePalette> = {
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
      { bg: '#3d152b', fg: '#ff6bb0' }, // Vice Flamingo
      { bg: '#103136', fg: '#4ce8e0' }, // Ocean Drive Aqua
      { bg: '#3d2018', fg: '#ff9666' }, // Sunset Coral
      { bg: '#123326', fg: '#5af0a6' }, // Palm Boulevard Mint
      { bg: '#2a1a40', fg: '#c49cff' }, // Starfish Island Violet
      { bg: '#3b2e12', fg: '#ffd15c' }, // Neon Sunburst
      { bg: '#3b1635', fg: '#ff7ee2' }, // Malibu Orchid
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
      { bg: '#3b2f10', fg: '#ffd24c' }, // Vinewood Gold
      { bg: '#112a3d', fg: '#66c7ff' }, // Vespucci Azure
      { bg: '#3d2112', fg: '#ff944d' }, // Blaine Sunset
      { bg: '#153320', fg: '#6ee68d' }, // Hills Sage-Mint
      { bg: '#291d3d', fg: '#c3a3ff' }, // Del Perro Dusk
      { bg: '#113030', fg: '#5ce0d2' }, // Alamo Sea Teal
      { bg: '#3b1a24', fg: '#ff859d' }, // Rockford Rose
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
      { bg: '#113622', fg: '#4cf097' }, // Grove Street Emerald
      { bg: '#0f2d3b', fg: '#5cdbff' }, // San Fierro Cyan
      { bg: '#233612', fg: '#b0f566' }, // Cash Stack Lime
      { bg: '#382b10', fg: '#ffca4d' }, // Streetlamp Amber
      { bg: '#241c3d', fg: '#b59eff' }, // Las Venturas Iris
      { bg: '#103330', fg: '#4de6cf' }, // Pier 69 Jade
      { bg: '#3b1c22', fg: '#ff857a' }, // Verona Sunset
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
  const key = (name ?? 'pink').trim().toLowerCase();
  if (CUSTOM_THEMES.has(key)) return CUSTOM_THEMES.get(key)!;
  const builtin = THEME_ALIASES[key] ?? 'pink';
  return BUILTIN_THEMES[builtin];
}

export const UNICODE_GLYPHS: GlyphSet = {
  mode: 'unicode',
  brandIcon: '(\\/)',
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
  runStatus: {
    running: '进行中',
    waiting: '◆ 等你拍板',
    completed: '✓ 已交付',
    stopped: '✗ 已停止',
  },
  lane: {
    model: '█',
    tool: '▓',
    wait: '░',
    idle: '·',
    error: '!',
  },
  seals: {
    delegate: '◈人事',
    delegableMark: '⇢',
    deliver: '⚑交付',
    askUser: '◈提问',
    deferred: '⊞延迟包',
    stepBack: '退居二线',
    writable: '✎',
    protected: '⊘',
  },
};

export const ASCII_GLYPHS: GlyphSet = {
  mode: 'ascii',
  brandIcon: '(\\/)',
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
  runStatus: {
    running: 'RUNNING',
    waiting: '? INPUT',
    completed: '+ DONE',
    stopped: 'x STOPPED',
  },
  lane: {
    model: '#',
    tool: '=',
    wait: ':',
    idle: '.',
    error: '!',
  },
  seals: {
    delegate: '[HR]',
    delegableMark: '->',
    deliver: '[OK]',
    askUser: '[?]',
    deferred: '[+]',
    stepBack: 'standby',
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
  labels: {
    rootName: '总包',
    youName: '你',
    groupName: '协作实况',
  },
};
