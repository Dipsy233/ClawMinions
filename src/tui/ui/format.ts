import type { Member, MemberStatus, RunView } from '../model/view-model.js';
import { memberAuthorityFlags } from '../model/tree.js';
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
  running: '运行中',
  queued: '等并发槽',
  waiting: '等待中',
  idle: '待命',
  done: '已完工',
  retry: '自愈重试',
  failed: '异常挂起',
  retired: '已退役',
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

export function renderAuthoritySeals(m: Member, isRoot: boolean, skin: UiSkin, st: Styler): string {
  if (isRoot) return '';
  const flags = memberAuthorityFlags(m);
  const parts: string[] = [];
  if (flags.canDelegate) {
    parts.push(st.fg('brand', skin.glyphs.seals.delegate + (flags.delegableSpawn ? skin.glyphs.seals.delegableMark : '')));
  }
  if (flags.canDeliver) {
    parts.push(st.fg('done', skin.glyphs.seals.deliver));
  }
  if (flags.canAskUser) {
    parts.push(st.fg('waiting', skin.glyphs.seals.askUser));
  }
  return parts.length ? ' ' + parts.join(' ') : '';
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

export function renderSquadStrip(v: RunView, skin: UiSkin, st: Styler, frame: number, width: number): string {
  const rId = rootId(v);
  if (!rId || v.order.length === 0) {
    return st.dim(' 班子脉搏  等待总包初始化…');
  }
  const root = v.members[rId]!;
  const children = v.order.filter(id => id !== rId).map(id => v.members[id]!).filter(Boolean);
  const g = skin.glyphs;
  const rootLabel = skin.behavior.labels.rootName;

  const rootState = root.status === 'running'
    ? st.fg('working', `${statusMark(root, skin, frame)} ${rootLabel}(规划中)`)
    : root.stepBack || (children.length > 0 && root.status === 'idle')
      ? st.muted(`${g.status.idle} ${rootLabel}(${g.seals.stepBack}·0tok)`)
      : st.status(root.status, `${statusMark(root, skin, frame)} ${rootLabel}`);

  if (children.length === 0) {
    return truncateAnsi(` ${st.dim('脉搏')}  ${rootState} ${st.dim('· 单兵直出模式')}`, width);
  }

  const deliverers = children.filter(m => m.status !== 'retired' && memberAuthorityFlags(m).canDeliver);
  const workers = children.filter(m => m.status !== 'retired' && !deliverers.includes(m));
  const retiredCount = children.filter(m => m.status === 'retired').length;

  const workerChips = workers.slice(0, 5).map(m => {
    const mark = st.status(m.status, statusMark(m, skin, frame));
    const flags = memberAuthorityFlags(m);
    const seal = flags.canDelegate ? st.fg('brand', g.seals.delegate) : '';
    return `[${mark} ${m.name}${seal ? ' ' + seal : ''}]`;
  });
  if (workers.length > 5) workerChips.push(st.dim(`+${workers.length - 5}`));
  if (retiredCount > 0) workerChips.push(st.dim(`退役${retiredCount}`));

  let gateSegment = '';
  if (deliverers.length > 0) {
    const d = deliverers[0]!;
    const mark = st.status(d.status, statusMark(d, skin, frame));
    const waitInfo = d.waitState?.waitingFor.length ? `·等${d.waitState.waitingFor.length}人` : '';
    const cmdInfo = v.gate?.command ? `·${v.gate.command}` : '';
    gateSegment = ` ${st.dim(g.arrowRight)} ${mark} ${st.bold(d.name)} ${st.fg('done', g.seals.deliver)}${st.dim(`(${cmdInfo ? cmdInfo.slice(1) : '终审'}${waitInfo})`)}`;
  }

  const line = ` ${st.dim('脉搏')}  ${rootState} ${st.dim(g.arrowRight)} ${workerChips.join(' ')}${gateSegment}`;
  return truncateAnsi(line, width);
}
