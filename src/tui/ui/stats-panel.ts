import type { Member, RunView, SpanView } from '../model/view-model.js';
import type { UiSkin } from '../skin/types.js';
import type { Styler } from '../term/ansi.js';
import { padLeft, padRight, truncateAnsi } from '../term/width.js';
import {
  actorName, allTouchedFiles, fmtCost, fmtDur, fmtSec, fmtTok, renderAvatar,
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
  const hitRate = totalIn > 0 ? Math.round((totalCached / totalIn) * 100) + '%' : '—';
  const touchedCount = allTouchedFiles(v).length;
  const activeCount = members.filter(m => m.status === 'running').length;
  const maxConc = v.limits.maxConcurrent ? `${v.peakConcurrent}/${v.limits.maxConcurrent}` : String(v.peakConcurrent);
  const budgetPct = v.budget.max ? `${Math.round((v.budget.used / v.budget.max) * 100)}%` : '—';

  const gateStr = !v.gate
    ? st.dim('未设门禁')
    : v.gate.status === 'passed'
      ? st.fg('done', `✓ 通过${v.gate.reworkCount ? `(返工${v.gate.reworkCount})` : ''}`)
      : v.gate.status === 'rejected'
        ? st.fg('error', `✗ 拦截(${v.gate.reworkCount})`)
        : st.fg('waiting', `守门中(${v.gate.command ?? 'files'})`);

  const lines: string[] = [
    renderMetricGroup('快', [
      ['墙钟', st.bold(fmtDur(wallMs))],
      ['模型累计', fmtSec(v.modelMs)],
      ['并行加速', st.bold(speedup, 'working')],
      ['峰值并发', maxConc],
      ['成员', `${members.length} (运行 ${activeCount})`],
    ], st, width),
    renderMetricGroup('准', [
      ['验收契约', gateStr],
      ['模型请求', String(sum(m => m.requests))],
      ['工具调用', String(sum(m => m.tools))],
      ['改动文件', String(touchedCount)],
      ['自愈重试', String(sum(m => m.retries))],
      ['越界/冲突', `${sum(m => m.denials)}/${sum(m => m.conflicts)}`],
    ], st, width),
    renderMetricGroup('省', [
      ['总 Token', st.bold(totalTok.toLocaleString('en-US'))],
      ['KV 缓存命中', st.bold(hitRate, 'done')],
      ['实付估算', st.bold(fmtCost(v.cost))],
      ['缓存省下', v.savedCacheCost > 0 ? st.fg('done', fmtCost(v.savedCacheCost)) : st.dim('—')],
      ['0.2x折算预算', budgetPct],
    ], st, width),
    st.fg('border', '─'.repeat(width)),
  ];

  const g = skin.glyphs.lane;
  lines.push(truncateAnsi(
    ` ${st.bold('实时并发泳道')} ${st.dim(`(00:00 → ${fmtDur(wallMs)})`)}   ${st.fg('working', g.model)}${st.dim('思考')} ${st.fg('done', g.tool)}${st.dim('工具')} ${st.dim(g.wait + '待命')} ${st.fg('error', g.error)}${st.dim('异常')}`,
    width,
  ));

  const nameColW = Math.min(24, Math.max(16, Math.floor(width * 0.22)));
  const statsColW = 30;
  const laneW = Math.max(14, width - nameColW - statsColW - 5);

  const maxMemberRows = Math.max(2, height - lines.length - 6);
  for (const m of members.slice(0, maxMemberRows)) {
    const liveSpans: SpanView[] = v.activeWakes[m.id] !== undefined
      ? [...m.spans, { kind: 'model', startMs: v.activeWakes[m.id]!, endMs: wallMs, label: 'live' }]
      : m.spans;
    const av = renderAvatar(m, v, skin, st);
    const label = padRight(` ${av}${actorName(v, m.id, skin)}`, nameColW);
    const lane = renderSwimlane(liveSpans, wallMs, laneW, skin, st);
    const mHit = m.usage.input > 0 ? `${Math.round((m.usage.cached / m.usage.input) * 100)}%` : '—';
    const tail = ` ${padLeft(fmtTok(m.usage.total), 6)}  ${padLeft('c:' + mHit, 6)}  ${padLeft(fmtCost(m.cost, 3), 9)}`;
    const row = `${label} ${st.dim('│')}${lane}${st.dim('│')}${st.muted(tail)}`;
    lines.push(m.status === 'retired' ? st.dim(truncateAnsi(row, width)) : truncateAnsi(row, width));
  }
  if (members.length > maxMemberRows) {
    lines.push(st.dim(`   … 其余 ${members.length - maxMemberRows} 名成员请切至 [2沙盘] 查看`));
  }

  lines.push(st.fg('border', '─'.repeat(width)));

  const byModel = new Map<string, { reqs: number; tok: number; cost: number }>();
  for (const m of members) {
    const k = m.model || 'unknown';
    const rec = byModel.get(k) ?? { reqs: 0, tok: 0, cost: 0 };
    rec.reqs += m.requests;
    rec.tok += m.usage.total;
    rec.cost += m.cost;
    byModel.set(k, rec);
  }
  const modelChips = [...byModel.entries()]
    .map(([alias, r]) => `${st.bold(alias)} ${st.dim(`${r.reqs}req/${fmtTok(r.tok)}/${fmtCost(r.cost, 3)}`)}`)
    .join('   ');
  lines.push(truncateAnsi(` ${st.dim('按模型档位:')} ${modelChips || '—'}`, width));

  const topB = v.bottlenecks[0];
  const bottleText = topB
    ? `最慢单步: ${actorName(v, topB.minionId, skin)} step ${topB.step} (${fmtSec(topB.durationMs)}, ${fmtTok(topB.tokens)} tok)`
    : '最慢单步: —';
  const cacheHealth = v.cacheDrops.length > 0
    ? st.fg('retry', `! 检测到 ${v.cacheDrops.length} 次 KV 缓存骤降 (${actorName(v, v.cacheDrops[0]!.minionId, skin)} step ${v.cacheDrops[0]!.step})`)
    : st.fg('done', '✓ KV 前缀缓存稳态，零击穿告警');

  lines.push(truncateAnsi(` ${cacheHealth}   ${st.dim('│')}   ${st.muted(bottleText)}`, width));
  lines.push(truncateAnsi(st.dim(` 离线甘特报告: clawminions trace ${v.runId ?? 'latest'} --html report.html`), width));

  return lines.slice(0, height);
}
