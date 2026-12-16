import type { ConvItem, Member, MemberStatus, Phrase, RunView } from '../../shared/view/view-model.js';
import { displayName, rootId } from '../../shared/view/reduce.js';
import type { UiSkin } from '../skin/types.js';
import type { Styler } from '../term/ansi.js';
import { truncateAnsi } from '../term/width.js';
import { tr, type PhraseArgs, type WordKey } from '../i18n/words.js';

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

/** Format output token generation speed (e.g. `48.2 t/s` or `128 t/s`), or `-` when unavailable. */
export const fmtTps = (tps: number | undefined): string => {
  if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return '-';
  return tps >= 100 ? `${Math.round(tps)} t/s` : `${tps.toFixed(1)} t/s`;
};

/** Format dual cloud KV cache hit rate `latest%/total%` (e.g. `98%/88%`), or `-` when unreported. */
export function fmtCacheHitPair(
  cacheReported: boolean,
  totalInput: number,
  totalCached: number,
  lastInput: number,
  lastCached: number,
): string {
  if (!cacheReported || totalInput <= 0) return '-';
  const totalPct = `${Math.round((Math.min(totalCached, totalInput) / totalInput) * 100)}%`;
  const lastPct = lastInput > 0 ? `${Math.round((Math.min(lastCached, lastInput) / lastInput) * 100)}%` : '-';
  return `${lastPct}/${totalPct}`;
}

/** Translate a static UI string with the active wording pack. */
export const t = (skin: UiSkin, key: WordKey, args?: PhraseArgs): string => tr(skin.words, key, args);

export function actorName(v: RunView, id: string | undefined, skin: UiSkin): string {
  return displayName(v, id, { root: t(skin, 'role.root'), you: t(skin, 'role.you'), system: t(skin, 'role.system') });
}

/** Render a reducer `Phrase`, resolving `@actor` args to display names. */
export function renderPhrase(v: RunView, skin: UiSkin, p: Phrase | undefined): string {
  if (!p) return '';
  return tr(skin.words, p.k, p.a, id => actorName(v, id, skin));
}

export const itemText = (v: RunView, skin: UiSkin, it: Pick<ConvItem, 'text' | 'phrase'>): string =>
  it.phrase ? renderPhrase(v, skin, it.phrase) : it.text;

export const statusText = (skin: UiSkin, status: MemberStatus): string => t(skin, `st.${status}` as WordKey);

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

/** Root label plus what it is doing right now ("大副 钓鱼中", "大副 掌舵"). */
export function rootStateText(v: RunView, skin: UiSkin, st: Styler, frame: number): string {
  const rId = rootId(v);
  const label = t(skin, 'role.root');
  const root = rId ? v.members[rId] : undefined;
  if (!root) return st.dim(t(skin, 'strip.preparing', { root: label }));
  const hasCrew = v.order.length > 1;
  if (root.status === 'running') {
    const act = renderPhrase(v, skin, root.activity);
    return st.fg('working', `${statusMark(root, skin, frame)} ${label}${act ? ' ' + act : ''}`);
  }
  if (root.stepBack || (hasCrew && (root.status === 'idle' || root.status === 'waiting'))) {
    return st.muted(`${skin.glyphs.status.idle} ${label} ${t(skin, 'act.helm')}`);
  }
  return st.status(root.status, `${statusMark(root, skin, frame)} ${label}`);
}

/** One-line crew overview: root state → member chips. */
export function renderSquadStrip(v: RunView, skin: UiSkin, st: Styler, frame: number, width: number): string {
  const rId = rootId(v);
  const rootState = rootStateText(v, skin, st, frame);
  if (!rId || v.order.length === 0) return truncateAnsi(` ${rootState}`, width);
  const children = v.order.filter(id => id !== rId).map(id => v.members[id]!).filter(Boolean);
  if (children.length === 0) {
    return truncateAnsi(` ${rootState} ${st.dim(t(skin, 'strip.solo'))}`, width);
  }
  const sep = st.dim(` ${skin.glyphs.arrowRight} `);
  const active = children.filter(m => m.status !== 'retired');
  const retiredCount = children.length - active.length;

  const chips = active.slice(0, 7).map(m => `${st.status(m.status, statusMark(m, skin, frame))} ${m.name}${renderFactMarks(m, v, skin, st)}`);
  if (active.length > 7) chips.push(st.dim(`+${active.length - 7}`));
  if (retiredCount > 0) chips.push(st.dim(t(skin, 'strip.retired', { n: retiredCount })));

  const gateSegment = v.gate?.command ? st.dim(`  ${t(skin, 'strip.gate', { cmd: v.gate.command })}`) : '';
  return truncateAnsi(` ${rootState}${chips.length ? sep + chips.join('  ') : ''}${gateSegment}`, width);
}
