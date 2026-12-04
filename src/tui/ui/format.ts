import type { Member, MemberStatus, RunView } from '../model/view-model.js';
import { displayName, rootId } from '../adapter/reduce.js';
import type { UiSkin } from '../skin/types.js';
import type { Styler } from '../term/ansi.js';
import { truncateAnsi } from '../term/width.js';

export const fmtTok = (n: number): string => {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + 'M';
  if (n >= 10_000) return Math.round(n / 1000) + 'k';
  if (n >= 1_000) return (n / 1000).toFixed(1) + 'k';
  return String(Math.round(n));
};

export const fmtDur = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

export const fmtSec = (ms: number): string =>
  ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;

export const fmtCost = (usd: number, digits = 2): string =>
  `≈ $${usd.toFixed(digits)}`;

export const STATUS_TEXT: Record<MemberStatus, string> = {
  running: '干活中',
  queued: '排队中',
  waiting: '等待中',
  idle: '休息中',
  done: '完工',
  retry: '补漏中',
  failed: '搁浅了',
  retired: '被丢进海里',
};

export function statusMark(m: Member, skin: UiSkin, frame: number): string {
  if (m.status === 'running') {
    return skin.glyphs.spin[frame % skin.glyphs.spin.length]!;
  }
  return skin.glyphs.status[m.status];
}

export function renderAvatar(m: Member | undefined, v: RunView, skin: UiSkin, st: Styler): string {
  if (!m || skin.avatar.cellWidth === 0) return '';
  const rId = rootId(v);
  const isRoot = m.id === rId;
  const idx = Math.max(0, v.order.indexOf(m.id));
  const badge = skin.avatar.resolve({
    runId: v.runId ?? 'default',
    memberId: m.id,
    memberName: m.name,
    orderIndex: idx,
    isRoot,
    status: m.status,
    charset: skin.glyphs.mode,
  });
  if (!badge.text) return '';
  return st.avatar(badge, isRoot) + ' ';
}

/** Only facts from events, never guesses from granted capabilities: ⚑ marks whoever actually called `org.complete`. */
export function renderFactMarks(m: Member, v: RunView, skin: UiSkin, st: Styler): string {
  return v.deliveryActorId === m.id ? ' ' + st.fg('done', skin.glyphs.seals.deliver) : '';
}

export function actorName(v: RunView, id: string | undefined, skin: UiSkin): string {
  return displayName(v, id, skin.behavior.labels.rootName, skin.behavior.labels.youName);
}

export function allTouchedFiles(v: RunView): Array<{ path: string; owners: string[] }> {
  const map = new Map<string, string[]>();
  for (const id of v.order) {
    const m = v.members[id];
    if (!m) continue;
    for (const f of m.touchedFiles) {
      const list = map.get(f) ?? [];
      if (!list.includes(m.id)) list.push(m.id);
      map.set(f, list);
    }
  }
  return [...map.entries()].map(([path, owners]) => ({ path, owners }));
}

/** One-line crew overview, shown when the chat sidebar is not on screen. */
export function renderSquadStrip(v: RunView, skin: UiSkin, st: Styler, frame: number, width: number): string {
  const rId = rootId(v);
  const rootLabel = skin.behavior.labels.rootName;
  if (!rId || v.order.length === 0) {
    return st.dim(` ${rootLabel} 准备中…`);
  }
  const root = v.members[rId]!;
  const children = v.order.filter(id => id !== rId).map(id => v.members[id]!).filter(Boolean);
  const g = skin.glyphs;
  const sep = st.dim(` ${g.arrowRight} `);

  const rootState = root.status === 'running'
    ? st.fg('working', `${statusMark(root, skin, frame)} ${rootLabel} ${root.activity ?? ''}`.trimEnd())
    : root.stepBack || (children.length > 0 && root.status === 'idle')
      ? st.muted(`${g.status.idle} ${rootLabel} ${g.seals.stepBack}`)
      : st.status(root.status, `${statusMark(root, skin, frame)} ${rootLabel}`);

  if (children.length === 0) {
    return truncateAnsi(` ${rootState} ${st.dim('· 独自出海')}`, width);
  }

  const active = children.filter(m => m.status !== 'retired');
  const retiredCount = children.length - active.length;

  const chips = active.slice(0, 7).map(m => `${st.status(m.status, statusMark(m, skin, frame))} ${m.name}${renderFactMarks(m, v, skin, st)}`);
  if (active.length > 7) chips.push(st.dim(`+${active.length - 7}`));
  if (retiredCount > 0) chips.push(st.dim(`落海 ${retiredCount}`));

  const gateSegment = v.gate?.command ? st.dim(`  · 验货 ${v.gate.command}`) : '';
  const line = ` ${rootState}${chips.length ? sep + chips.join('  ') : ''}${gateSegment}`;
  return truncateAnsi(line, width);
}
