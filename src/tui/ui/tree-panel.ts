import type { Member, RunView } from '../model/view-model.js';
import {
  subtreeCost, subtreeTokens, traceWaitChain, type FlatTreeRow, type TreeFilter,
} from '../model/tree.js';
import { rootId } from '../adapter/reduce.js';
import type { UiSkin } from '../skin/types.js';
import type { Styler } from '../term/ansi.js';
import { joinColumns, padLeft, padRight, truncateAnsi, visWidth, wrapAnsi } from '../term/width.js';
import {
  actorName, fmtCost, fmtDur, fmtTok, renderAuthoritySeals, renderAvatar, STATUS_TEXT, statusMark,
} from './format.js';

const FILTER_LABELS: Record<TreeFilter, string> = {
  all: '全部',
  active: '活跃中',
  attention: '需关注',
  retired: '已退役',
};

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

  const pushKv = (k: string, val: string) => {
    lines.push(truncateAnsi(` ${st.dim(padRight(k, 6))} ${val}`, width));
  };

  lines.push(truncateAnsi(` ${renderAvatar(m, v, skin, st)}${st.bold(isRoot ? `${skin.behavior.labels.rootName} (${m.name})` : m.name)}${renderAuthoritySeals(m, isRoot, skin, st)} ${st.dim(`#${m.id}`)}`, width));
  lines.push(st.fg('border', '─'.repeat(width)));

  const kids = v.order.filter(id => v.members[id]?.parentId === m.id);
  const parentStr = m.parentId ? actorName(v, m.parentId, skin) : '（顶层甲方入口）';
  const spawnedNote = m.spawnedBy && m.spawnedBy !== m.parentId ? ` · 由 ${actorName(v, m.spawnedBy, skin)} 招募移交` : '';
  pushKv('汇报线', `${parentStr}${spawnedNote} · 直属下级 ${kids.length}`);
  pushKv('模型档', `${st.bold(m.model || '—')} · 创建于 +${fmtDur(m.createdAt - v.startedAt)}`);

  const stText = st.status(m.status, STATUS_TEXT[m.status]);
  const actText = m.activity ? ` · ${st.muted(m.activity)}` : '';
  const mailBadge = m.pendingMail > 0 ? ` · ${st.fg('waiting', `${g.mail} 待读 ${m.pendingMail}`)}` : '';
  pushKv('状态', `${stText}${actText}${mailBadge}`);

  if (m.status === 'queued') {
    const maxC = v.limits.maxConcurrent ? ` (${v.limits.maxConcurrent} 槽满载)` : '';
    pushKv('阻塞因', st.fg('queued', `${g.status.queued} 等待并发执行槽位${maxC}`));
  } else if (m.waitState?.waitingFor.length) {
    const wc = traceWaitChain(v, m.id);
    const chainStr = wc.chain
      .map(tid => {
        const tm = v.members[tid];
        return tm ? `${actorName(v, tid, skin)}(${st.status(tm.status, g.status[tm.status])})` : tid;
      })
      .join(` ${g.arrowLeft} `);
    const modeTag = st.dim(`[${m.waitState.mode}]`);
    const cycleAlert = wc.hasCycle ? ` ${st.bold('! 检测到循环等待死锁', 'error')}` : '';
    pushKv('等待链', `${chainStr} ${modeTag}${cycleAlert}`);
  }

  lines.push(` ${st.dim('── 领地与契约边界 ──')}`);
  const hasWriteCap = m.capabilities.some(
    c => !c.deferred && (c.name === 'workspace.write' || c.name === 'workspace.edit' || c.name === 'workspace.shell'),
  );
  if (m.writablePaths.length) {
    const scopes = m.writablePaths.map(p =>
      p.startsWith('!')
        ? st.fg('retry', `${g.seals.protected} ${p}`)
        : st.fg('done', `${g.seals.writable} ${p}`),
    ).join('  ');
    lines.push(truncateAnsi(` ${scopes}`, width));
  } else if (hasWriteCap) {
    lines.push(` ${st.muted(`${g.seals.writable} 全工作区可写（未设路径围栏）`)}`);
  } else {
    lines.push(` ${st.dim('只读 / 纯调度角色（未授予写工具）')}`);
  }
  if (m.denials > 0 || m.conflicts > 0) {
    lines.push(` ${m.denials ? st.fg('error', `越界拦截 ${m.denials} 次  `) : ''}${m.conflicts ? st.fg('retry', `CAS 冲突 ${m.conflicts} 次`) : ''}`);
  }
  if (m.touchedFiles.length) {
    lines.push(truncateAnsi(` ${st.dim('已改:')} ${m.touchedFiles.join(', ')}`, width));
  }

  lines.push(` ${st.dim(`── 授权能力 (${g.seals.delegableMark} 可继续下放) ──`)}`);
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
    lines.push(truncateAnsi(` ${st.fg('waiting', `${g.seals.deferred} ${deferredCaps.length} 个未激活 (0 Schema Token)`)}`, width));
  }
  if (m.contacts.length) {
    const peers = m.contacts.map(cid => actorName(v, cid, skin)).join(' · ');
    lines.push(truncateAnsi(` ${st.dim(`${g.mail} 连通圈:`)} ${peers}`, width));
  }

  const u = m.usage;
  const hitPct = u.input > 0 ? Math.round((u.cached / u.input) * 100) : 0;
  const subTok = subtreeTokens(row.node);
  const subUsd = subtreeCost(row.node);
  lines.push(` ${st.dim('── 算力与缓存账本 ──')}`);
  lines.push(truncateAnsi(` 输入 ${fmtTok(u.input)} · 缓存 ${fmtTok(u.cached)} (${hitPct}%) · 输出 ${fmtTok(u.output)}`, width));
  lines.push(truncateAnsi(` 自身 ${st.bold(fmtTok(u.total))} (${fmtCost(m.cost, 3)}) │ 子树 ${st.bold(fmtTok(subTok))} (${fmtCost(subUsd, 3)})`, width));
  lines.push(truncateAnsi(` 请求 ${m.requests} · 工具 ${m.tools} · 重试 ${m.retries}${m.savedCacheCost > 0 ? ` · ${st.fg('done', '缓存省 ' + fmtCost(m.savedCacheCost, 3))}` : ''}`, width));

  if (m.lastError) {
    lines.push(truncateAnsi(` ${st.fg('error', `最近异常: ${m.lastError}`)}`, width));
  }

  lines.push(` ${st.dim('── 岗位指令 (instructions 原文) ──')}`);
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
    return [` ${st.dim(`当前筛选 [${FILTER_LABELS[filter]}] 下无成员 · 按 f 切换筛选`)}`];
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
    ` ${st.bold('分权与契约沙盘')} ${st.dim('· 口径(t):')} ${st.fg('brand', subtreeMode ? '子树累计' : '成员自身')} ${st.dim('· 筛选(f):')} ${st.muted(FILTER_LABELS[filter])}`,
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
    const seals = renderAuthoritySeals(m, isRoot, skin, st);
    const peerMark = !on && connectedSet.has(m.id) ? ` ${st.fg('waiting', g.mail)}` : '';
    const foldCnt = collapsed.has(m.id) && r.node.children.length ? st.dim(` (+${r.node.children.length})`) : '';
    const nameDisplay = isRoot ? `${skin.behavior.labels.rootName} (${m.name})` : m.name;
    const styledName = m.status === 'retired' ? st.dim(nameDisplay) : nameDisplay;

    const tokVal = subtreeMode ? subtreeTokens(r.node) : m.usage.total;
    const rightCol = `${st.dim((m.model || '—').slice(0, 8).padEnd(8))} ${st.muted(padLeft(fmtTok(tokVal), 6))} `;
    const leftAvail = Math.max(10, treeW - visWidth(rightCol));
    const leftPart = padRight(` ${st.dim(r.prefix)}${st.muted(foldGlyph)} ${av}${mark} ${styledName}${seals}${peerMark}${foldCnt}`, leftAvail);
    const fullRow = `${leftPart}${rightCol}`;
    treeLines.push(on ? st.selected(fullRow) : fullRow);
  }

  const legend = truncateAnsi(
    ` ${st.fg('working', g.status.running)}运行 ${st.fg('queued', g.status.queued)}排队 ${st.fg('waiting', g.status.waiting)}等待 ${st.fg('done', g.status.done)}完工 ${st.fg('retry', g.status.retry)}重试 ${st.fg('waiting', g.mail)}与选中者互通`,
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
