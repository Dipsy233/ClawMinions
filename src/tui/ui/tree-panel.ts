import { isMemberCacheSavedKnown, isMemberCostKnown, type Member, type RunView } from '../../shared/view/view-model.js';
import {
  subtreeCost, subtreeCostKnown, subtreeTokens, traceWaitChain, type FlatTreeRow, type TreeFilter,
} from '../model/tree.js';
import { rootId } from '../../shared/view/reduce.js';
import type { UiSkin } from '../skin/types.js';
import type { Styler } from '../term/ansi.js';
import { joinColumns, padLeft, padRight, truncateAnsi, visWidth, wrapAnsi } from '../term/width.js';
import {
  actorName, fmtCacheHitPair, fmtCost, fmtDur, fmtTok, renderAvatar, renderFactMarks, renderPhrase, statusMark, statusText, t,
} from './format.js';
import type { WordKey } from '../i18n/words.js';

const filterLabel = (skin: UiSkin, f: TreeFilter): string => t(skin, `filter.${f}` as WordKey);

function renderMemberDetail(
  v: RunView,
  row: FlatTreeRow,
  skin: UiSkin,
  st: Styler,
  width: number,
  height: number,
): string[] {
  const m: Member = row.node.m;
  const g = skin.glyphs;
  const rId = rootId(v);
  const isRoot = m.id === rId;
  const lines: string[] = [];
  const innerW = Math.max(16, width - 2);
  const keyW = Math.max(6, ...(['kv.parent', 'kv.model', 'kv.status', 'kv.blocked', 'kv.waiting'] as const).map(k => visWidth(t(skin, k))));

  const pushKv = (k: string, val: string) => {
    lines.push(truncateAnsi(` ${st.dim(padRight(k, keyW))} ${val}`, width));
  };

  const title = isRoot ? `${t(skin, 'role.root')} (${m.name})` : m.name;
  lines.push(truncateAnsi(` ${renderAvatar(m, v, skin, st)}${st.bold(title)}${renderFactMarks(m, v, skin, st)} ${st.dim(`#${m.id}`)}`, width));
  lines.push(st.fg('border', '─'.repeat(width)));

  const kids = v.order.filter(id => v.members[id]?.parentId === m.id);
  const parentStr = m.parentId ? actorName(v, m.parentId, skin) : t(skin, 'role.you');
  const spawned = m.spawnedBy && m.spawnedBy !== m.parentId ? t(skin, 'tree.spawnedBy', { by: actorName(v, m.spawnedBy, skin) }) : '';
  pushKv(t(skin, 'kv.parent'), t(skin, 'tree.parentLine', { parent: parentStr, spawned, n: kids.length }));
  pushKv(t(skin, 'kv.model'), `${st.bold(m.model || '—')} · ${t(skin, 'tree.joinedAt', { t: fmtDur(m.createdAt - v.startedAt) })}`);

  const stText = st.status(m.status, statusText(skin, m.status));
  const act = renderPhrase(v, skin, m.activity);
  const actText = act ? ` · ${st.muted(act)}` : '';
  const mailBadge = m.pendingMail > 0 ? ` · ${st.fg('waiting', `${g.mail} ${t(skin, 'tree.unread', { n: m.pendingMail })}`)}` : '';
  pushKv(t(skin, 'kv.status'), `${stText}${actText}${mailBadge}`);

  if (m.status === 'queued') {
    const max = v.limits.maxConcurrent ? t(skin, 'tree.queuedMax', { n: v.limits.maxConcurrent }) : '';
    pushKv(t(skin, 'kv.blocked'), st.fg('queued', `${g.status.queued} ${t(skin, 'tree.queued', { max })}`));
  } else if (m.waitState?.waitingFor.length) {
    const wc = traceWaitChain(v, m.id);
    const chainStr = wc.chain
      .map(tid => {
        const tm = v.members[tid];
        return tm ? `${actorName(v, tid, skin)}(${st.status(tm.status, g.status[tm.status])})` : tid;
      })
      .join(` ${g.arrowLeft} `);
    const modeTag = st.dim(`[${m.waitState.mode}]`);
    const cycleAlert = wc.hasCycle ? ` ${st.bold(t(skin, 'tree.cycle'), 'error')}` : '';
    pushKv(t(skin, 'kv.waiting'), `${chainStr} ${modeTag}${cycleAlert}`);
  }

  lines.push(` ${st.dim(t(skin, 'sec.scope'))}`);
  const hasWriteCap = m.capabilities.some(
    c => !c.deferred && (
      c.name === 'write' || c.name === 'edit' || c.name === 'shell'
      || c.name === 'workspace.write' || c.name === 'workspace.edit' || c.name === 'workspace.shell'
    ),
  );
  if (m.writablePaths.length) {
    const scopes = m.writablePaths.map(p =>
      p.startsWith('!')
        ? st.fg('retry', `${g.seals.protected} ${p}`)
        : st.fg('done', `${g.seals.writable} ${p}`),
    ).join('  ');
    lines.push(truncateAnsi(` ${scopes}`, width));
  } else if (hasWriteCap) {
    lines.push(` ${st.muted(`${g.seals.writable} ${t(skin, 'tree.allWritable')}`)}`);
  } else {
    lines.push(` ${st.dim(t(skin, 'tree.readOnly'))}`);
  }
  if (m.denials > 0 || m.conflicts > 0) {
    const denials = m.denials ? st.fg('error', t(skin, 'tree.denials', { n: m.denials }) + '  ') : '';
    const conflicts = m.conflicts ? st.fg('retry', t(skin, 'tree.conflicts', { n: m.conflicts })) : '';
    lines.push(` ${denials}${conflicts}`);
  }
  if (m.touchedFiles.length) {
    lines.push(truncateAnsi(` ${st.dim(t(skin, 'tree.touched'))} ${m.touchedFiles.join(', ')}`, width));
  }

  lines.push(` ${st.dim(t(skin, 'sec.caps', { mark: g.seals.delegableMark }))}`);
  const activeCaps = m.capabilities.filter(c => !c.deferred);
  const deferredCaps = m.capabilities.filter(c => c.deferred);
  if (activeCaps.length) {
    const capText = activeCaps
      .map(c => (c.delegable ? `${c.name}${g.seals.delegableMark}` : c.name))
      .join('  ');
    for (const l of wrapAnsi(capText, innerW).slice(0, 3)) {
      lines.push(` ${activeCaps.some(x => x.delegable) ? st.muted(l) : st.dim(l)}`);
    }
  }
  if (deferredCaps.length) {
    lines.push(truncateAnsi(` ${st.fg('waiting', `${g.seals.deferred} ${t(skin, 'tree.deferred', { n: deferredCaps.length })}`)}`, width));
  }
  if (m.contacts.length) {
    const peers = m.contacts.map(cid => actorName(v, cid, skin)).join(' · ');
    lines.push(truncateAnsi(` ${st.dim(`${g.mail} ${t(skin, 'tree.contacts')}`)} ${peers}`, width));
  }

  const u = m.usage;
  const hitPct = fmtCacheHitPair(u.cacheReported, u.input, u.cached, u.lastInput, u.lastCached);
  lines.push(` ${st.dim(t(skin, 'sec.usage'))}`);
  lines.push(truncateAnsi(` ${hitPct !== '-'
    ? t(skin, 'tree.usageIO', { in: fmtTok(u.input), c: fmtTok(u.cached), p: hitPct, out: fmtTok(u.output) })
    : t(skin, 'tree.usageIONoCache', { in: fmtTok(u.input), out: fmtTok(u.output) })}`, width));
  const selfCostStr = isMemberCostKnown(v, m) ? fmtCost(m.cost, 3) : '-';
  const subCostStr = subtreeCostKnown(v, row.node) ? fmtCost(subtreeCost(row.node), 3) : '-';
  lines.push(truncateAnsi(` ${t(skin, 'tree.usageSelf', {
    a: st.bold(fmtTok(u.total)), ac: selfCostStr, b: st.bold(fmtTok(subtreeTokens(row.node))), bc: subCostStr,
  })}`, width));
  const saved = isMemberCacheSavedKnown(v, m) && m.savedCacheCost > 0
    ? ` · ${st.fg('done', t(skin, 'tree.saved', { c: fmtCost(m.savedCacheCost, 3) }))}`
    : '';
  lines.push(truncateAnsi(` ${t(skin, 'tree.usageReq', { r: m.requests, t: m.tools, x: m.retries })}${saved}`, width));

  if (m.lastError) {
    lines.push(truncateAnsi(` ${st.fg('error', t(skin, 'tree.lastErr', { e: m.lastError }))}`, width));
  }

  lines.push(` ${st.dim(t(skin, 'sec.task'))}`);
  const remain = Math.max(1, height - lines.length);
  if (m.instructions) {
    for (const l of wrapAnsi(m.instructions, innerW).slice(0, remain)) {
      lines.push(` ${st.muted(l)}`);
    }
  } else {
    lines.push(` ${st.dim('—')}`);
  }

  return lines.slice(0, height);
}

export function renderTreePanel(
  v: RunView,
  rows: FlatTreeRow[],
  selIndex: number,
  collapsed: ReadonlySet<string>,
  subtreeMode: boolean,
  filter: TreeFilter,
  skin: UiSkin,
  st: Styler,
  frame: number,
  width: number,
  height: number,
): string[] {
  if (!rows.length) {
    return [` ${st.dim(t(skin, 'tree.empty', { f: filterLabel(skin, filter) }))}`];
  }

  const s = Math.max(0, Math.min(selIndex, rows.length - 1));
  const selectedRow = rows[s]!;
  const selectedMember = selectedRow.node.m;
  const connectedSet = new Set(selectedMember.contacts);

  const splitSide = width >= 84;
  const treeW = splitSide ? Math.max(40, Math.floor(width * 0.50)) : width;
  const detailW = splitSide ? width - treeW - 1 : width;
  const treeH = splitSide ? height : Math.max(6, Math.floor(height * 0.48));
  const g = skin.glyphs;

  const header = truncateAnsi(
    ` ${st.bold(t(skin, 'tab.tree'))} ${st.dim('· t:')} ${st.fg('brand', t(skin, subtreeMode ? 'tree.tokenSub' : 'tree.tokenSelf'))} ${st.dim('· f:')} ${st.muted(filterLabel(skin, filter))}`,
    treeW,
  );

  const listCap = Math.max(1, treeH - 3);
  const start = Math.max(0, Math.min(s - Math.floor(listCap / 2), rows.length - listCap));
  const treeLines: string[] = [header, st.fg('border', '─'.repeat(treeW))];

  const rId = rootId(v);
  for (let i = 0; i < listCap; i++) {
    const idx = start + i;
    const r = rows[idx];
    if (!r) {
      treeLines.push('');
      continue;
    }
    const m = r.node.m;
    const isRoot = m.id === rId;
    const on = idx === s;
    const foldGlyph = r.node.children.length
      ? (collapsed.has(m.id) ? g.foldClosed : g.foldOpen)
      : ' ';
    const av = renderAvatar(m, v, skin, st);
    const mark = st.status(m.status, statusMark(m, skin, frame));
    const facts = renderFactMarks(m, v, skin, st);
    const peerMark = !on && connectedSet.has(m.id) ? ` ${st.fg('waiting', g.mail)}` : '';
    const foldCnt = collapsed.has(m.id) && r.node.children.length ? st.dim(` (+${r.node.children.length})`) : '';
    const nameDisplay = isRoot ? `${t(skin, 'role.root')} (${m.name})` : m.name;
    const styledName = m.status === 'retired' ? st.dim(nameDisplay) : nameDisplay;

    const tokVal = subtreeMode ? subtreeTokens(r.node) : m.usage.total;
    const rightCol = `${st.dim((m.model || '—').slice(0, 8).padEnd(8))} ${st.muted(padLeft(fmtTok(tokVal), 6))} `;
    const leftAvail = Math.max(10, treeW - visWidth(rightCol));
    const leftPart = padRight(` ${st.dim(r.prefix)}${st.muted(foldGlyph)} ${av}${mark} ${styledName}${facts}${peerMark}${foldCnt}`, leftAvail);
    const fullRow = `${leftPart}${rightCol}`;
    treeLines.push(on ? st.selected(fullRow) : fullRow);
  }

  const legend = truncateAnsi(
    ` ${st.fg('working', g.status.running)}${t(skin, 'lg.running')} ${st.fg('queued', g.status.queued)}${t(skin, 'lg.queued')} ${st.fg('waiting', g.status.waiting)}${t(skin, 'lg.waiting')} ${st.fg('done', g.status.done)}${t(skin, 'lg.done')} ${st.fg('retry', g.status.retry)}${t(skin, 'lg.retry')} ${st.fg('waiting', g.mail)}${t(skin, 'lg.contact')}`,
    treeW,
  );
  treeLines.push(legend);

  if (splitSide) {
    const detailLines = renderMemberDetail(v, selectedRow, skin, st, detailW, height);
    return joinColumns(treeLines, treeW, st.fg('border', '│'), detailLines, detailW, height);
  }

  const detailH = Math.max(4, height - treeH - 1);
  return [
    ...treeLines.slice(0, treeH),
    st.fg('border', '─'.repeat(width)),
    ...renderMemberDetail(v, selectedRow, skin, st, width, detailH),
  ];
}
