import type { MemberStatus } from '../model/view-model.js';

export type CharsetMode = 'unicode' | 'ascii';
export type BuiltinThemeName = 'pink' | 'yellow' | 'green';

/**
 * Semantic color palette.
 * Built-in presets ('pink' | 'yellow' | 'green') use split-tone grading;
 * users can override individual hex slots via `ui.colors` or register a full custom ThemePalette.
 */
export interface ThemePalette {
  name: string;
  brand: string;
  text: string;
  muted: string;
  dim: string;
  border: string;
  selectionBg: string;
  selectionFg?: string;
  userText: string;
  working: string;
  waiting: string;
  queued: string;
  done: string;
  retry: string;
  error: string;
  rootBadgeBg: string;
  rootBadgeFg: string;
  avatarBadges: ReadonlyArray<{ fg: string; bg: string }>;
}

/** Input context passed to any custom or preset AvatarProvider. */
export interface AvatarContext {
  runId: string;
  memberId: string;
  memberName: string;
  orderIndex: number;
  isRoot: boolean;
  status: MemberStatus;
  charset: CharsetMode;
}

/** Visual avatar token produced by an AvatarProvider; renderer handles ANSI coloring and width alignment. */
export interface AvatarBadge {
  text: string;
  colorIndex: number;
  pill: boolean;
  dimmed: boolean;
}

/** Pluggable avatar generator interface so faces/badges remain decoupled from layout & reducer. */
export interface AvatarProvider {
  readonly id: string;
  readonly cellWidth: number;
  resolve(ctx: AvatarContext): AvatarBadge;
}

/** Authority & contract badges derived from CapabilityGrant[] without hardcoding glyphs in views. */
export interface AuthoritySeals {
  delegate: string;
  delegableMark: string;
  deliver: string;
  askUser: string;
  deferred: string;
  stepBack: string;
  writable: string;
  protected: string;
}

/** All structural glyphs, spinners, status marks, and swimlane characters. */
export interface GlyphSet {
  mode: CharsetMode;
  brandIcon: string;
  /** Brand icon animation sequence shown while the crew is working (one entry per spinner tick). */
  brandFrames: readonly string[];
  spin: readonly string[];
  tee: string;
  elbow: string;
  pipe: string;
  blank: string;
  foldOpen: string;
  foldClosed: string;
  barFull: string;
  barEmpty: string;
  prompt: string;
  arrowRight: string;
  arrowLeft: string;
  mail: string;
  status: Record<MemberStatus, string>;
  runStatus: {
    running: string;
    waiting: string;
    completed: string;
    stopped: string;
  };
  lane: {
    model: string;
    tool: string;
    wait: string;
    idle: string;
    error: string;
  };
  seals: AuthoritySeals;
}

/** Behavioral & terminal integration preferences. */
export interface UiBehaviorConfig {
  bellOnQuestion: boolean;
  osc7501Status: boolean;
  windowTitle: boolean;
  showSquadStrip: boolean;
  defaultSort: 'activity' | 'tree';
  receiptOnExit: boolean;
  labels: {
    rootName: string;
    youName: string;
    groupName: string;
    /** Heading of the member list in the sidebar. */
    crewName: string;
  };
}

/** Complete resolved skin injected into TUI views. */
export interface UiSkin {
  theme: ThemePalette;
  avatar: AvatarProvider;
  glyphs: GlyphSet;
  behavior: UiBehaviorConfig;
}

/**
 * JSON-serializable & programmatic customization schema.
 * Supported in `claw.config.local.json -> "ui"`, `.claw/ui.json`, `~/.clawminions/ui.json`, or `--skin <path>`.
 */
export interface UserSkinConfig {
  /** Built-in theme ('pink' | 'yellow' | 'green') or custom registered theme name. */
  theme?: BuiltinThemeName | (string & {});
  /** Alias for `theme` accepted in config.ui. */
  preset?: string;
  /** Partial hex color overrides (#rrggbb) layered onto the selected theme. */
  colors?: Partial<Omit<ThemePalette, 'name' | 'avatarBadges'>> & {
    avatarBadges?: Array<{ fg: string; bg: string }>;
  };
  /** Built-in avatar preset ('kaomoji' | 'claw' | 'minimal' | 'none'), custom kaomoji config, or custom AvatarProvider instance. */
  avatar?:
    | 'kaomoji'
    | 'claw'
    | 'minimal'
    | 'none'
    | (string & {})
    | AvatarProvider
    | {
        preset?: 'kaomoji' | 'claw' | 'minimal' | 'none';
        pill?: boolean;
        rootFace?: string;
        asciiRootFace?: string;
        faces?: string[];
        asciiFaces?: string[];
      };
  /** Force 'unicode' or 'ascii'; omit for terminal auto-detection. */
  charset?: CharsetMode;
  /** Shorthand boolean alias (`true` -> 'ascii', `false` -> 'unicode'). */
  ascii?: boolean;
  /** Partial authority seal overrides. */
  seals?: Partial<AuthoritySeals>;
  /** Partial behavior & label overrides. */
  behavior?: Partial<Omit<UiBehaviorConfig, 'labels'>> & {
    labels?: Partial<UiBehaviorConfig['labels']>;
  };
}
