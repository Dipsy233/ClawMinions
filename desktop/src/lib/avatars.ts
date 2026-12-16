import { DEFAULT_KAOMOJI_FACES, DEFAULT_ROOT_FACE } from '@claw-tui/skin/presets';
import type { Member, RunView } from '@claw-view';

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

let cachedSeed: string | undefined;
let cachedPool: number[] = [];

function shuffledPool(seed: string): number[] {
  if (cachedSeed === seed) return cachedPool;
  const len = DEFAULT_KAOMOJI_FACES.length;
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
  cachedSeed = seed;
  cachedPool = indices;
  return indices;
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
): MemberVisual {
  if (isRoot) {
    const face = DEFAULT_ROOT_FACE;
    return { face, cls: 'aroot', color: 'var(--y)', dimmed: false };
  }
  const orderIdx = member ? Math.max(0, view.order.indexOf(member.id) - 1) : 0;
  const pool = shuffledPool(view.runId || 'clawminions');
  const faceIdx = pool[orderIdx % pool.length] ?? (orderIdx % DEFAULT_KAOMOJI_FACES.length);
  const face = DEFAULT_KAOMOJI_FACES[faceIdx] ?? '•ᴗ•';
  const active = member?.status === 'running' || member?.status === 'retry';
  const cls = MEMBER_CLASSES[orderIdx % MEMBER_CLASSES.length]!;
  const color = MEMBER_COLORS[orderIdx % MEMBER_COLORS.length]!;
  const dimmed = !active && (member?.status === 'idle' || member?.status === 'done' || member?.status === 'retired');
  return { face, cls, color, dimmed };
}
