import {
  getTeamThroughput, isMemberCostKnown, isRunCacheSavedKnown, isRunCostKnown,
  type Member, type RunView, type SpanView,
} from '../../presentation/view/index.js';
import type { UiSkin } from '../skin/types.js';
import type { Styler } from '../term/ansi.js';
import { padLeft, padRight, truncateAnsi } from '../term/width.js';
import {
  actorName, allTouchedFiles, fmtCacheHitPair, fmtCost, fmtDur, fmtSec, fmtTok, fmtTps, renderAvatar, t,
} from './format.js';

function renderSwimlane(
  spans: SpanView[],
  wallMs: number,
  width: number,
  skin: UiSkin,
  st: Styler,
): string {
  const safeW = Math.max(12, width);
  const safeWall = Math.max(1, wallMs);
  const g = skin.glyphs.lane;
  const prio = new Uint8Array(safeW);

  const paint = (startMs: number, endMs: number, code: number) => {
    const a = Math.max(0, Math.min(safeW - 1, Math.floor((startMs / safeWall) * safeW)));
    const b = Math.max(a, Math.min(safeW - 1, Math.floor((endMs / safeWall) * safeW)));
    for (let i = a; i <= b; i++) {
      if (code > prio[i]!) prio[i] = code;
    }
  };

  for (const s of spans) {
    if (s.kind === 'wake') paint(s.startMs, s.endMs, 1);
    else if (s.kind === 'tool') paint(s.startMs, s.endMs, s.failed ? 4 : 2);
    else if (s.kind === 'model') paint(s.startMs, s.endMs, s.failed ? 4 : 3);
  }

  let out = '';
  for (let i = 0; i < safeW; i++) {
    const code = prio[i]!;
    if (code === 4) out += st.fg('error', g.error);
    else if (code === 3) out += st.fg('working', g.model);
    else if (code === 2) out += st.fg('done', g.tool);
    else if (code === 1) out += st.dim(g.wait);
    else out += st.dim(g.idle);
  }
  return out;
}

function renderMetricGroup(
  tag: string,
  metrics: Array<[string, string]>,
  st: Styler,
  width: number,
): string {
  const badge = st.bold(` ${tag} `, 'brand');
  const body = metrics
    .map(([k, val]) => `${st.dim(k)} ${val}`)
    .join(st.dim('  ·  '));
  return truncateAnsi(`${badge} ${body}`, width);
}

export function renderStatsPanel(
  v: RunView,
  skin: UiSkin,
  st: Styler,
  width: number,
  height: number,
): string[] {
  const members: Member[] = v.order.map(id => v.members[id]!).filter(Boolean);
  const sum = (fn: (m: Member) => number) => members.reduce((s, m) => s + fn(m), 0);

  const live = v.status === 'running' || v.status === 'waiting';
  const wallMs = v.lastAt === 0 ? 1 : Math.max(1, (live ? Math.max(Date.now(), v.lastAt) : v.lastAt) - v.startedAt);
  const speedup = v.modelMs > 0 ? (v.modelMs / wallMs).toFixed(2) + 'x' : '1.00x';
  const totalIn = sum(m => m.usage.input);
  const totalCached = sum(m => m.usage.cached);
  const totalTok = sum(m => m.usage.total);
  const anyCacheReported = members.some(m => m.usage.cacheReported);
  const hitRate = fmtCacheHitPair(
    anyCacheReported,
    totalIn,
    totalCached,
    v.lastCacheHit?.input ?? 0,
    v.lastCacheHit?.cached ?? 0,
  );
  const costKnown = isRunCostKnown(v);
  const cacheSavedKnown = isRunCacheSavedKnown(v);
  const touchedCount = allTouchedFiles(v).length;
  const activeCount = members.filter(m => m.status === 'running').length;
  const maxConc = v.limits.maxConcurrent ? `${v.peakConcurrent}/${v.limits.maxConcurrent}` : String(v.peakConcurrent);
  const budgetPct = v.budget.max ? `${Math.round((v.budget.used / v.budget.max) * 100)}%` : '-';

  const gateStr = !v.gate
    ? st.dim(t(skin, 'gate.none'))
    : v.gate.status === 'passed'
      ? st.fg('done', t(skin, 'gate.pass', { rework: v.gate.reworkCount ? t(skin, 'gate.rework', { n: v.gate.reworkCount }) : '' }))
      : v.gate.status === 'rejected'
        ? st.fg('error', t(skin, 'gate.fail', { n: v.gate.reworkCount }))
        : st.fg('waiting', t(skin, 'gate.armed', { c: v.gate.command ?? t(skin, 'gate.filesWord') }));

  const costDisplay = costKnown ? st.bold(fmtCost(v.cost)) : st.dim(t(skin, 'cost.unset'));
  const savedDisplay = !cacheSavedKnown
    ? st.dim(t(skin, 'cost.unset'))
    : v.savedCacheCost > 0
      ? st.fg('done', fmtCost(v.savedCacheCost))
      : st.dim('-');

  const rates = getTeamThroughput(v);
  const speedText = fmtTps(rates.realtimeTps);
  const averageText = fmtTps(rates.averageTps);
  const lines: string[] = [
    renderMetricGroup(t(skin, 'grp.time'), [
      [t(skin, 'm.total'), st.bold(fmtDur(wallMs))],
      [t(skin, 'm.model'), fmtSec(v.modelMs)],
      [t(skin, 'm.realtimeSpeed'), speedText !== '-' ? st.bold(`≈${speedText}`, 'working') : st.dim('-')],
      [t(skin, 'm.averageSpeed'), averageText !== '-' ? st.bold(averageText) : st.dim('-')],
      [t(skin, 'm.parallel'), st.bold(speedup, 'working')],
      [t(skin, 'm.peak'), maxConc],
      [t(skin, 'm.crew'), t(skin, 'm.crewVal', { n: members.length, a: activeCount })],
    ], st, width),
    renderMetricGroup(t(skin, 'grp.output'), [
      [t(skin, 'm.gate'), gateStr],
      [t(skin, 'm.req'), String(sum(m => m.requests))],
      [t(skin, 'm.tools'), String(sum(m => m.tools))],
      [t(skin, 'm.files'), String(touchedCount)],
      [t(skin, 'm.retries'), String(sum(m => m.retries))],
      [t(skin, 'm.denyConf'), `${sum(m => m.denials)}/${sum(m => m.conflicts)}`],
    ], st, width),
    renderMetricGroup(t(skin, 'grp.cost'), [
      [t(skin, 'm.tokens'), st.bold(totalTok.toLocaleString('en-US'))],
      [t(skin, 'm.hit'), hitRate !== '-' ? st.bold(hitRate, 'done') : st.dim('-')],
      [t(skin, 'm.cost'), costDisplay],
      [t(skin, 'm.saved'), savedDisplay],
      [t(skin, 'm.budget'), budgetPct],
    ], st, width),
    st.fg('border', '─'.repeat(width)),
  ];

  const g = skin.glyphs.lane;
  lines.push(truncateAnsi(
    ` ${st.bold(t(skin, 'lane.title'))} ${st.dim(`(00:00 → ${fmtDur(wallMs)})`)}   ${st.fg('working', g.model)}${st.dim(t(skin, 'lane.think'))} ${st.fg('done', g.tool)}${st.dim(t(skin, 'lane.tool'))} ${st.dim(g.wait + t(skin, 'lane.idle'))} ${st.fg('error', g.error)}${st.dim(t(skin, 'lane.err'))}`,
    width,
  ));

  const nameColW = Math.min(24, Math.max(16, Math.floor(width * 0.22)));
  const statsColW = 35;
  const laneW = Math.max(14, width - nameColW - statsColW - 5);

  const maxMemberRows = Math.max(2, height - lines.length - 6);
  for (const m of members.slice(0, maxMemberRows)) {
    const liveSpans: SpanView[] = v.activeWakes[m.id] !== undefined
      ? [...m.spans, { kind: 'model', startMs: v.activeWakes[m.id]!, endMs: wallMs, label: 'live' }]
      : m.spans;
    const av = renderAvatar(m, v, skin, st);
    const label = padRight(` ${av}${actorName(v, m.id, skin)}`, nameColW);
    const lane = renderSwimlane(liveSpans, wallMs, laneW, skin, st);
    const mHit = fmtCacheHitPair(m.usage.cacheReported, m.usage.input, m.usage.cached, m.usage.lastInput, m.usage.lastCached);
    const mCost = isMemberCostKnown(v, m) ? fmtCost(m.cost, 3) : '-';
    const tail = ` ${padLeft(fmtTok(m.usage.total), 6)}  ${padLeft('c:' + mHit, 11)}  ${padLeft(mCost, 9)}`;
    const row = `${label} ${st.dim('│')}${lane}${st.dim('│')}${st.muted(tail)}`;
    lines.push(m.status === 'retired' ? st.dim(truncateAnsi(row, width)) : truncateAnsi(row, width));
  }
  if (members.length > maxMemberRows) {
    lines.push(st.dim(`   ${t(skin, 'stats.more', { n: members.length - maxMemberRows, tab: t(skin, 'tab.tree') })}`));
  }

  lines.push(st.fg('border', '─'.repeat(width)));

  const byModel = new Map<string, { reqs: number; tok: number; cost: number; priced: boolean }>();
  for (const m of members) {
    const k = m.model || 'unknown';
    const mKnown = isMemberCostKnown(v, m);
    const rec = byModel.get(k) ?? { reqs: 0, tok: 0, cost: 0, priced: true };
    rec.reqs += m.requests;
    rec.tok += m.usage.total;
    rec.cost += m.cost;
    rec.priced = rec.priced && mKnown;
    byModel.set(k, rec);
  }
  const modelChips = [...byModel.entries()]
    .map(([alias, r]) => `${st.bold(alias)} ${st.dim(`${r.reqs}req/${fmtTok(r.tok)}/${r.priced ? fmtCost(r.cost, 3) : '-'}`)}`)
    .join('   ');
  lines.push(truncateAnsi(` ${st.dim(t(skin, 'stats.byModel'))} ${modelChips || '-'}`, width));

  const topB = v.bottlenecks[0];
  const bottleText = topB
    ? t(skin, 'stats.slowest', { who: actorName(v, topB.minionId, skin), s: topB.step, d: fmtSec(topB.durationMs), t: fmtTok(topB.tokens) })
    : t(skin, 'stats.slowestNone');
  const cacheHealth = v.cacheDrops.length > 0
    ? st.fg('retry', t(skin, 'stats.cacheDrop', { n: v.cacheDrops.length, who: actorName(v, v.cacheDrops[0]!.minionId, skin), s: v.cacheDrops[0]!.step }))
    : anyCacheReported
      ? st.fg('done', t(skin, 'stats.cacheOk'))
      : st.dim(t(skin, 'stats.cacheUnreported'));

  lines.push(truncateAnsi(` ${cacheHealth}   ${st.dim('│')}   ${st.muted(bottleText)}`, width));
  lines.push(truncateAnsi(st.dim(` ${t(skin, 'stats.report', { cmd: `clawminions trace ${v.runId ?? 'latest'} --html report.html` })}`), width));

  return lines.slice(0, height);
}
