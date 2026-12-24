import { DEFAULT_KAOMOJI_FACES, DEFAULT_ROOT_FACE } from '../../ui-copy/index';
import type { Member, RunView } from '@claw-view';
import { getUserPreferences, type AvatarPreset } from './preferences';

const CLAW_FACES = ['(\\/)', '[><]', '{oo}', '<••>', '(°°)', '[°°]', '{><}'] as const;
const CLAW_ROOT_FACE = '(\\/)';
const MINIMAL_ROOT_FACE = '◆';
const MINIMAL_CREW_FACE = '●';

const MEMBER_CLASSES = ['a0', 'a1', 'a2', 'a3', 'a4', 'a5'] as const;
const MEMBER_COLORS = [
  'var(--m-0)',
  'var(--m-1)',
  'var(--m-2)',
  'var(--m-3)',
  'var(--m-4)',
  'var(--m-5)',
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
  presetOverride?: AvatarPreset,
): MemberVisual {
  const preset = presetOverride ?? getActiveAvatarPreset();
  if (isRoot) {
    const face =
      preset === 'claw'
        ? CLAW_ROOT_FACE
        : preset === 'minimal'
          ? MINIMAL_ROOT_FACE
          : DEFAULT_ROOT_FACE;
    return { face, cls: 'aroot', color: 'var(--m-root)', dimmed: false };
  }
  const orderIdx = member ? Math.max(0, view.order.indexOf(member.id) - 1) : 0;
  let face: string;
  if (preset === 'claw') {
    face = CLAW_FACES[orderIdx % CLAW_FACES.length]!;
  } else if (preset === 'minimal') {
    face = MINIMAL_CREW_FACE;
  } else {
    const pool = shuffledPool(view.runId || 'clawminions', DEFAULT_KAOMOJI_FACES.length);
    const faceIdx = pool[orderIdx % pool.length] ?? (orderIdx % DEFAULT_KAOMOJI_FACES.length);
    face = DEFAULT_KAOMOJI_FACES[faceIdx] ?? '•ᴗ•';
  }
  const active = member?.status === 'running' || member?.status === 'retry';
  const cls = MEMBER_CLASSES[orderIdx % MEMBER_CLASSES.length]!;
  const color = MEMBER_COLORS[orderIdx % MEMBER_COLORS.length]!;
  const dimmed = !active && (member?.status === 'idle' || member?.status === 'done' || member?.status === 'retired');
  return { face, cls, color, dimmed };
}
