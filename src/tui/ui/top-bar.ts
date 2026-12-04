import type { RunView } from '../model/view-model.js';
import type { UiSkin } from '../skin/types.js';
import type { Styler } from '../term/ansi.js';
import { padRight, truncateAnsi, visWidth } from '../term/width.js';
import { allTouchedFiles, fmtCost, fmtDur } from './format.js';

export type PanelId = 'chat' | 'tree' | 'stats' | 'diff';

export function renderTopBar(
  v: RunView,
  panel: PanelId,
  skin: UiSkin,
  st: Styler,
  frame: number,
  width: number,
): string {
  const g = skin.glyphs;
  const live = v.status === 'running' || v.status === 'waiting';
  const elapsed = v.lastAt === 0 ? 0 : (live ? Math.max(Date.now(), v.lastAt) : v.lastAt) - v.startedAt;

  const statusBadge = (() => {
    if (v.status === 'running') {
      const spin = g.spin[frame % g.spin.length]!;
      return st.fg('working', `${spin} ${g.runStatus.running}`);
    }
    if (v.status === 'waiting') return st.bold(g.runStatus.waiting, 'waiting');
    if (v.status === 'completed') return st.bold(g.runStatus.completed, 'done');
    if (v.status === 'stopped') return st.bold(g.runStatus.stopped, 'error');
    return st.dim('准备中');
  })();

  let budgetSeg = '';
  if (v.budget.max && v.budget.max > 0) {
    const pct = Math.min(1, v.budget.used / v.budget.max);
    const cells = 8;
    const fill = Math.round(pct * cells);
    const role = v.budget.used >= v.budget.max
      ? 'error'
      : v.budget.warn && v.budget.used >= v.budget.warn
        ? 'retry'
        : 'brand';
    budgetSeg = `  ${st.fg(role, g.barFull.repeat(fill))}${st.dim(g.barEmpty.repeat(cells - fill))} ${st.dim(Math.round(pct * 100) + '%')}`;
  }

  const touchedCount = allTouchedFiles(v).length;
  const tabs: Array<[PanelId, string]> = [
    ['chat', '1甲方台'],
    ['tree', '2沙盘'],
    ['stats', '3效能'],
    ['diff', touchedCount > 0 ? `4验货(${touchedCount})` : '4验货'],
  ];
  const tabsText = tabs
    .map(([id, label]) => (id === panel ? st.bold(`[${label}]`, 'brand') : st.dim(` ${label} `)))
    .join('');

  const roundTag = v.round > 1 ? st.fg('brand', ` R${v.round}`) : '';
  const leftBrand = ` ${st.bold(`${g.brandIcon} ClawMinions`, 'brand')}${roundTag} `;
  const rightCluster = `  ${statusBadge}  ${st.muted(fmtDur(elapsed))}  ${st.bold(fmtCost(v.cost))}${budgetSeg}  ${tabsText} `;

  const goalAvail = Math.max(0, width - visWidth(leftBrand) - visWidth(rightCluster));
  const goalText = goalAvail >= 8
    ? padRight(st.muted(truncateAnsi(v.goal || '等待目标…', goalAvail)), goalAvail)
    : '';

  return truncateAnsi(`${leftBrand}${goalText}${rightCluster}`, width);
}
