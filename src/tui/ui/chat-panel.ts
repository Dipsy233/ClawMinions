import type { ConvItem, Member, RunView } from '../model/view-model.js';
import { buildForest, flattenForest } from '../model/tree.js';
import { rootId } from '../adapter/reduce.js';
import type { UiSkin } from '../skin/types.js';
import type { Styler } from '../term/ansi.js';
import { joinColumns, padLeft, padRight, truncateAnsi, visWidth, wrapAnsi } from '../term/width.js';
import {
  actorName, renderAuthoritySeals, renderAvatar, STATUS_TEXT, statusMark,
} from './format.js';

export type MemberSortMode = 'tree' | 'activity';

/** Below this width the chat sidebar is hidden and the squad strip takes over. */
export const SIDEBAR_MIN_WIDTH = 82;

export function buildConvListIds(v: RunView, sortMode: MemberSortMode, glyphs: UiSkin['glyphs']): string[] {
  const rId = rootId(v);
  let others: string[];
  if (sortMode === 'tree') {
    const flat = flattenForest(buildForest(v), new Set(), glyphs, 'all');
    others = flat.map(r => r.node.m.id).filter(id => id !== rId);
  } else {
    others = v.order
      .filter(id => id !== rId)
      .sort((a, b) => {
        const ma = v.members[a]!;
        const mb = v.members[b]!;
        const ra = ma.status === 'retired' ? 1 : 0;
        const rb = mb.status === 'retired' ? 1 : 0;
        if (ra !== rb) return ra - rb;
        return mb.lastAt - ma.lastAt;
      });
  }
  return ['root', 'group', ...others];
}

function formatSysText(it: ConvItem, v: RunView, skin: UiSkin): string {
  if (it.text === 'spawn_root') {
    return `${skin.behavior.labels.rootName} 上岗`;
  }
  if (it.text === 'spawn_child') {
    const parent = actorName(v, it.from, skin);
    const child = actorName(v, it.subjectId, skin);
    const m = it.subjectId ? v.members[it.subjectId] : undefined;
    const mod = m?.model ? ` (${m.model})` : '';
    return `${parent} 拉来了 ${child}${mod}`;
  }
  if (it.text === 'retired') {
    const actor = it.from ? `${actorName(v, it.from, skin)} 让 ` : '';
    return `${actor}${actorName(v, it.subjectId, skin)} 下班了`;
  }
  return it.text;
}

export function filterConvItems(v: RunView, conv: string): ConvItem[] {
  const rId = rootId(v);
  if (conv === 'root') {
    return v.items.filter(i =>
      (i.kind === 'user' && (!i.to || i.to === rId || i.to === v.question?.actorId)) ||
      i.kind === 'notify' ||
      i.kind === 'ask' ||
      i.kind === 'deliver' ||
      (i.kind === 'sys' && (
        i.text === 'spawn_root' ||
        i.from === rId ||
        i.text.includes('验收') ||
        i.text.includes('快照')
      )) ||
      ((i.kind === 'warn' || i.kind === 'err') && (!i.from || i.from === rId || i.text.includes('验收') || i.text.includes('死锁') || i.text.includes('停止') || i.text.includes('额度') || i.text.includes('密钥'))) ||
      (i.from === rId && (i.kind === 'act' || i.kind === 'msg')),
    );
  }
  if (conv === 'group') {
    return v.items.filter(i => i.kind === 'msg' || i.kind === 'notify' || i.kind === 'sys' || i.kind === 'warn' || i.kind === 'err' || i.kind === 'deliver');
  }
  return v.items.filter(i => i.from === conv || i.to === conv || i.subjectId === conv);
}

interface DisplayEntry {
  kind: ConvItem['kind'] | 'folded_acts';
  at: number;
  text: string;
  from?: string;
  to?: string;
  count?: number;
}

function collapseItems(items: ConvItem[], foldActions: boolean, v: RunView, skin: UiSkin): DisplayEntry[] {
  const out: DisplayEntry[] = [];
  for (const it of items) {
    const text = it.kind === 'sys' ? formatSysText(it, v, skin) : it.text;
    if (foldActions && it.kind === 'act') {
      const prev = out[out.length - 1];
      if (prev && prev.kind === 'folded_acts' && prev.from === it.from) {
        prev.count = (prev.count ?? 1) + 1;
        prev.text = text;
        prev.at = it.at;
        continue;
      }
      out.push({ kind: 'folded_acts', at: it.at, from: it.from, text, count: 1 });
      continue;
    }
    out.push({ kind: it.kind, at: it.at, text, from: it.from, to: it.to });
  }
  return out;
}

function renderEntryLines(
  entry: DisplayEntry,
  v: RunView,
  skin: UiSkin,
  st: Styler,
  width: number,
): string[] {
  const relSec = Math.max(0, Math.floor((entry.at - v.startedAt) / 1000));
  const time = `${String(Math.floor(relSec / 60)).padStart(2, '0')}:${String(relSec % 60).padStart(2, '0')}`;
  const g = skin.glyphs;
  const rId = rootId(v);
  const senderMember: Member | undefined = entry.from ? v.members[entry.from] : undefined;
  const av = renderAvatar(senderMember, v, skin, st);
  const who = actorName(v, entry.from, skin);

  switch (entry.kind) {
    case 'user': {
      const toNote = entry.to && entry.to !== rId ? ` ${g.arrowRight} ${actorName(v, entry.to, skin)}` : '';
      const hdr = padLeft(`${st.dim(time)} ${st.bold(skin.behavior.labels.youName + toNote, 'userText')}`, width);
      const wrapped = wrapAnsi(entry.text, Math.max(12, width - 6));
      return [
        hdr,
        ...wrapped.map(line => padLeft(`${st.fg('userText', line)} ${st.fg('brand', '┃')}`, width)),
        '',
      ];
    }
    case 'notify': {
      const hdr = `${av}${st.bold(who, 'brand')} ${st.dim(`${time} · 进展 · 原文`)}`;
      const bar = st.fg('brand', '┃ ');
      const body = wrapAnsi(entry.text, Math.max(10, width - 3)).map(l => `${bar}${l}`);
      return [truncateAnsi(hdr, width), ...body, ''];
    }
    case 'ask': {
      const pausedCount = v.question?.interrupted.length ?? 0;
      const pauseNote = pausedCount > 0 ? ` · 其余 ${pausedCount} 人已暂停` : '';
      const hdr = `${av}${st.bold(who, 'waiting')} ${st.dim(`${time} · 问你 · 原文`)}${st.muted(pauseNote)}`;
      const bar = st.fg('waiting', '┃ ');
      const body = wrapAnsi(entry.text, Math.max(10, width - 3)).map(l => `${bar}${st.fg('waiting', l)}`);
      return [truncateAnsi(hdr, width), ...body, ''];
    }
    case 'deliver': {
      const hdr = `${av}${st.bold(who, 'done')} ${st.dim(`${time} · 交付 · 原文`)}`;
      const bar = st.fg('done', '┃ ');
      const body = wrapAnsi(entry.text, Math.max(10, width - 3)).map(l => `${bar}${st.fg('done', l)}`);
      return [truncateAnsi(hdr, width), ...body, ''];
    }
    case 'msg': {
      const target = actorName(v, entry.to, skin);
      const hdr = `${av}${st.bold(who)} ${st.dim(`${g.arrowRight} ${target} · ${time} · 原文`)}`;
      const bar = st.dim('│ ');
      const body = wrapAnsi(entry.text, Math.max(10, width - 3)).map(l => `${bar}${l}`);
      return [truncateAnsi(hdr, width), ...body, ''];
    }
    case 'sys':
      return [truncateAnsi(st.dim(`── ${time}  ${entry.text} ──`), width)];
    case 'act':
      return [truncateAnsi(st.dim(`  ${g.prompt} ${who}  ${entry.text}  (${time})`), width)];
    case 'folded_acts':
      if ((entry.count ?? 1) === 1) {
        return [truncateAnsi(st.dim(`  ${g.prompt} ${who}  ${entry.text}  (${time})`), width)];
      }
      return [
        truncateAnsi(
          st.dim(`  ${g.foldClosed} ${who} ${entry.count} 个动作 · 最近 ${entry.text}  (f 展开)`),
          width,
        ),
      ];
    case 'warn':
      return wrapAnsi(`! ${who !== '?' ? who + ': ' : ''}${entry.text} (${time})`, width, '  ').map(l => st.fg('retry', l));
    case 'err':
      return wrapAnsi(`✗ ${who !== '?' ? who + ': ' : ''}${entry.text} (${time})`, width, '  ').map(l => st.fg('error', l));
  }
}

function renderSidebar(
  v: RunView,
  conv: string,
  sortMode: MemberSortMode,
  skin: UiSkin,
  st: Styler,
  frame: number,
  width: number,
  height: number,
): string[] {
  const ids = buildConvListIds(v, sortMode, skin.glyphs);
  const rId = rootId(v);
  const g = skin.glyphs;
  const rows: Array<{ id: string; lines: string[] }> = [];

  for (const id of ids) {
    const selected = id === conv;
    if (id === 'root') {
      const r = rId ? v.members[rId] : undefined;
      const av = renderAvatar(r, v, skin, st);
      const mark = r ? st.status(r.status, statusMark(r, skin, frame)) : ' ';
      const askBang = v.status === 'waiting' && v.question?.actorId === rId ? ` ${st.bold('!', 'waiting')}` : '';
      const line1 = ` ${av}${mark} ${st.bold(skin.behavior.labels.rootName, 'brand')}${askBang}`;
      const sub = r?.stepBack ? `   ${st.dim(`${g.seals.stepBack} · 0 tok`)}` : r?.activity ? `   ${st.dim(r.activity)}` : '';
      const rawLines = sub ? [line1, sub] : [line1];
      rows.push({
        id,
        lines: rawLines.map(l => (selected ? st.selected(padRight(l, width)) : padRight(l, width))),
      });
      continue;
    }
    if (id === 'group') {
      const msgCount = v.items.filter(i => i.kind === 'msg').length;
      const line = ` ${st.muted('#')} ${skin.behavior.labels.groupName} ${st.dim(`(${msgCount})`)}`;
      rows.push({
        id,
        lines: [selected ? st.selected(padRight(line, width)) : padRight(line, width)],
      });
      rows.push({
        id: '__hdr__',
        lines: [padRight(st.dim(` ── ${skin.behavior.labels.crewName} (${Math.max(0, v.order.length - 1)}) ──`), width)],
      });
      continue;
    }

    const m = v.members[id];
    if (!m) continue;
    const av = renderAvatar(m, v, skin, st);
    const mark = st.status(m.status, statusMark(m, skin, frame));
    const parentNote = m.parentId && m.parentId !== rId
      ? st.dim(` ${g.arrowLeft}${actorName(v, m.parentId, skin)}`)
      : '';
    const seals = renderAuthoritySeals(m, false, skin, st);
    const askBang = v.status === 'waiting' && v.question?.actorId === id ? ` ${st.bold('!', 'waiting')}` : '';
    const nameStr = m.status === 'retired' ? st.dim(m.name) : m.name;
    const line1 = ` ${av}${mark} ${nameStr}${seals}${parentNote}${askBang}`;
    const showSub = Boolean(m.activity) && m.status !== 'done' && m.status !== 'retired';
    const rawLines = showSub
      ? [line1, `   ${st.dim(m.activity!)}`]
      : [line1];
    rows.push({
      id,
      lines: rawLines.map(l => (selected ? st.selected(padRight(l, width)) : padRight(l, width))),
    });
  }

  const allLines: string[] = [];
  let selStart = 0;
  let selEnd = 0;
  for (const r of rows) {
    if (r.id === conv) selStart = allLines.length;
    allLines.push(...r.lines);
    if (r.id === conv) selEnd = allLines.length;
  }

  let offset = 0;
  if (selEnd > height) offset = Math.min(selStart, Math.max(0, allLines.length - height));
  return allLines.slice(offset, offset + height);
}

export interface ChatRenderResult {
  lines: string[];
  maxScroll: number;
}

export function renderChatPanel(
  v: RunView,
  conv: string,
  scrollLines: number,
  sortMode: MemberSortMode,
  foldActions: boolean,
  skin: UiSkin,
  st: Styler,
  frame: number,
  width: number,
  height: number,
): ChatRenderResult {
  const showSidebar = width >= SIDEBAR_MIN_WIDTH;
  const sideW = showSidebar ? Math.min(32, Math.max(26, Math.floor(width * 0.27))) : 0;
  const divider = showSidebar ? st.fg('border', '│') : '';
  const mainW = Math.max(20, showSidebar ? width - sideW - 1 : width);

  const m = conv !== 'root' && conv !== 'group' ? v.members[conv] : undefined;
  const header = (() => {
    if (conv === 'root') {
      return ` ${st.bold(skin.behavior.labels.rootName, 'brand')} ${st.dim(`· 动作${foldActions ? '已折叠' : '已展开'} (f)`)}`;
    }
    if (conv === 'group') {
      return ` ${st.bold('# ' + skin.behavior.labels.groupName)} ${st.dim('· 成员之间的消息（只读）')}`;
    }
    if (m) {
      const seals = renderAuthoritySeals(m, false, skin, st);
      const scope = m.writablePaths.length ? ` · ${skin.glyphs.seals.writable} ${m.writablePaths.join(', ')}` : '';
      return ` ${renderAvatar(m, v, skin, st)}${st.bold(m.name)}${seals} ${st.dim(`· ${m.model || '—'} · 上级 ${actorName(v, m.parentId ?? undefined, skin)} · ${STATUS_TEXT[m.status]}${scope}`)}`;
    }
    return ` ${conv}`;
  })();

  const entries = collapseItems(filterConvItems(v, conv), foldActions && conv === 'root', v, skin);
  const contentLines: string[] = [];
  if (m?.instructions) {
    contentLines.push(st.dim('── 任务 (原文) ──'));
    for (const l of wrapAnsi(m.instructions, Math.max(12, mainW - 4))) {
      contentLines.push(`  ${st.muted(l)}`);
    }
    contentLines.push('');
  }
  for (const entry of entries) {
    for (const l of renderEntryLines(entry, v, skin, st, Math.max(12, mainW - 2))) {
      contentLines.push(' ' + l);
    }
  }

  const bodyCap = Math.max(1, height - 2);
  const maxScroll = Math.max(0, contentLines.length - bodyCap);
  const clampedScroll = Math.max(0, Math.min(scrollLines, maxScroll));
  const end = contentLines.length - clampedScroll;
  const visible = contentLines.slice(Math.max(0, end - bodyCap), end);
  const padTop = Math.max(0, bodyCap - visible.length);
  const rightLines: string[] = [
    truncateAnsi(header, mainW),
    st.fg('border', '─'.repeat(Math.max(1, mainW))),
    ...Array.from({ length: padTop }, () => ''),
    ...visible,
  ];

  if (clampedScroll > 0 && rightLines.length >= 3) {
    const notice = ` ↓ 还有 ${clampedScroll} 行 · G 回到底部 `;
    const pad = Math.max(0, mainW - visWidth(notice));
    rightLines[rightLines.length - 1] = ' '.repeat(Math.floor(pad / 2)) + st.bold(notice, 'brand');
  }

  if (!showSidebar) {
    return { lines: rightLines.slice(0, height), maxScroll };
  }

  const leftLines = renderSidebar(v, conv, sortMode, skin, st, frame, sideW, height);
  return {
    lines: joinColumns(leftLines, sideW, divider, rightLines, mainW, height),
    maxScroll,
  };
}
