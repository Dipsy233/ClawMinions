import { DEFAULT_KAOMOJI_FACES, DEFAULT_ROOT_FACE } from '../../copy/index';
import { rootId, type Member, type RunView } from '@claw-view';
import { getUserPreferences, type AvatarPreset } from './preferences';

const MEMBER_CLASSES = ['a0', 'a1', 'a2', 'a3', 'a4', 'a5'] as const;
const MEMBER_COLORS = [
  'var(--p)',
  'var(--b2)',
  'var(--g)',
  'var(--o)',
  'var(--c)',
  'var(--r)',
] as const;

function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

let cachedKey: string | undefined;
let cachedPool: number[] = [];

function shuffledPool(seed: string, len: number): number[] {
  const key = `${seed}:${len}`;
  if (cachedKey === key) return cachedPool;
  const indices = Array.from({ length: len }, (_, i) => i);
  let state = hashSeed(seed || 'clawminions') || 1;
  const nextRand = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
  for (let i = len - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = indices[i]!;
    indices[i] = indices[j]!;
    indices[j] = tmp;
  }
  cachedKey = key;
  cachedPool = indices;
  return indices;
}

let avatarPresetOverride: AvatarPreset | null = null;

/** Optional runtime override used by Mobile settings when consuming shared avatar visuals. */
export function setActiveAvatarPresetOverride(preset: AvatarPreset | null): void {
  avatarPresetOverride = preset;
}

export function getActiveAvatarPreset(): AvatarPreset {
  return avatarPresetOverride ?? getUserPreferences().avatarPreset;
}

export interface MemberVisual {
  face: string;
  cls: string;
  color: string;
  dimmed: boolean;
}

export function resolveMemberVisual(
  view: RunView,
  member: Member | undefined,
  isRoot: boolean,
  _presetOverride?: AvatarPreset,
): MemberVisual {
  if (isRoot) {
    return { face: DEFAULT_ROOT_FACE, cls: 'aroot', color: 'var(--y)', dimmed: false };
  }
  // A partial replay can place several peers before the root. Skip only its actual slot.
  const index = member ? view.order.indexOf(member.id) : -1;
  const rootIndex = view.order.indexOf(rootId(view) ?? '');
  const orderIdx = rootIndex >= 0 && rootIndex < index ? index - 1 : Math.max(0, index);
  const pool = shuffledPool(view.runId || 'clawminions', DEFAULT_KAOMOJI_FACES.length);
  const faceIdx = pool[orderIdx % pool.length] ?? (orderIdx % DEFAULT_KAOMOJI_FACES.length);
  const face = DEFAULT_KAOMOJI_FACES[faceIdx] ?? '•ᴗ•';
  const active = member?.status === 'running' || member?.status === 'retry';
  const cls = MEMBER_CLASSES[orderIdx % MEMBER_CLASSES.length]!;
  const color = MEMBER_COLORS[orderIdx % MEMBER_COLORS.length]!;
  const dimmed = !active && (member?.status === 'idle' || member?.status === 'done' || member?.status === 'retired');
  return { face, cls, color, dimmed };
}
