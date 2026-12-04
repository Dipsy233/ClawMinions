import { homedir } from 'node:os';
import type { RunView } from '../model/view-model.js';
import type { UiSkin } from '../skin/types.js';
import type { Styler } from '../term/ansi.js';
import { truncateAnsi, visWidth } from '../term/width.js';
import { allTouchedFiles, fmtCost, fmtDur } from './format.js';

export type PanelId = 'chat' | 'tree' | 'stats' | 'diff';

export const PANEL_LABELS: Record<PanelId, string> = {
  chat: '甲板',
  tree: '名单',
  stats: '统计',
  diff: '船舱',
};

/** `C:\Users\me\code\app` → `~\code\app`; long paths keep their tail: `…\code\app`. */
export function shortenPath(path: string, maxWidth: number): string {
  if (!path || maxWidth <= 0) return '';
  const home = homedir();
  let p = path;
  if (home && p.toLowerCase().startsWith(home.toLowerCase())) p = '~' + p.slice(home.length);
  if (visWidth(p) <= maxWidth) return p;
  const sep = p.includes('\\') ? '\\' : '/';
  const parts = p.split(/[\\/]/).filter(Boolean);
  let tail = '';
  for (let i = parts.length - 1; i >= 0; i--) {
    const next = tail ? `${parts[i]}${sep}${tail}` : parts[i]!;
    if (visWidth(`…${sep}${next}`) > maxWidth) break;
    tail = next;
  }
  return tail ? `…${sep}${tail}` : truncateAnsi(parts[parts.length - 1] ?? p, maxWidth);
}

export function brandGlyph(v: RunView, skin: UiSkin, frame: number): string {
  const g = skin.glyphs;
  if (v.status !== 'running' || !g.brandFrames.length) return g.brandIcon;
  // One boat step every two spinner ticks (~360ms) keeps the drift gentle.
  return g.brandFrames[Math.floor(frame / 2) % g.brandFrames.length]!;
}

export function renderTopBar(
  v: RunView,
  panel: PanelId,
  skin: UiSkin,
  st: Styler,
  frame: number,
  width: number,
  workspace = '',
): string {
  const g = skin.glyphs;
  const live = v.status === 'running' || v.status === 'waiting';
  const elapsed = v.lastAt === 0 ? 0 : (live ? Math.max(Date.now(), v.lastAt) : v.lastAt) - v.startedAt;

  const statusBadge = (() => {
    if (v.status === 'running') return st.fg('working', g.runStatus.running);
    if (v.status === 'waiting') return st.bold(g.runStatus.waiting, 'waiting');
    if (v.status === 'completed') return st.bold(g.runStatus.completed, 'done');
    if (v.status === 'stopped') return st.bold(g.runStatus.stopped, 'error');
    return st.dim('准备中');
  })();

  let budgetSeg = '';
  if (v.budget.max && v.budget.max > 0) {
    const pct = Math.min(1, v.budget.used / v.budget.max);
    const role = v.budget.used >= v.budget.max
      ? 'error'
      : v.budget.warn && v.budget.used >= v.budget.warn
        ? 'retry'
        : 'muted';
    budgetSeg = `  ${st.dim('预算')} ${st.fg(role, Math.round(pct * 100) + '%')}`;
  }

  const touchedCount = allTouchedFiles(v).length;
  const tabsText = (Object.keys(PANEL_LABELS) as PanelId[])
    .map(id => {
      const label = id === 'diff' && touchedCount > 0 ? `${PANEL_LABELS[id]} ${touchedCount}` : PANEL_LABELS[id];
      if (id !== panel) return st.dim(label);
      return st.enabled ? st.bold(label, 'brand') : `[${label}]`;
    })
    .join('  ');

  const icon = st.bold(brandGlyph(v, skin, frame), 'brand');
  const roundTag = v.round > 1 ? `  ${st.fg('brand', `R${v.round}`)}` : '';
  const rightCluster = `${statusBadge}  ${st.muted(fmtDur(elapsed))}  ${st.muted(fmtCost(v.cost))}${budgetSeg}    ${tabsText} `;

  const fixed = 1 + visWidth(icon) + 1 + visWidth(roundTag) + 2 + visWidth(rightCluster);
  const pathText = shortenPath(workspace, Math.max(0, width - fixed));
  const left = ` ${icon} ${st.muted(pathText)}${roundTag}`;
  const gap = Math.max(2, width - visWidth(left) - visWidth(rightCluster));
  return truncateAnsi(`${left}${' '.repeat(gap)}${rightCluster}`, width);
}
