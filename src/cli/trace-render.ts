import type { TraceReport, TraceSpan } from './trace-types.js';

export function fmtSec(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function asciiLane(spans: TraceSpan[], wallMs: number, width = 56): string {
  const cells = Array.from({ length: width }, () => '·');
  const mark = (startMs: number, endMs: number, ch: string, overwrite: Set<string>): void => {
    const a = Math.max(0, Math.min(width - 1, Math.floor((startMs / wallMs) * width)));
    const b = Math.max(a, Math.min(width - 1, Math.floor((endMs / wallMs) * width)));
    for (let i = a; i <= b; i++) if (overwrite.has(cells[i]!)) cells[i] = ch;
  };
  for (const s of spans) if (s.kind === 'wake') mark(s.startMs, s.endMs, '░', new Set(['·']));
  for (const s of spans) if (s.kind === 'tool') mark(s.startMs, s.endMs, s.failed ? '!' : '▓', new Set(['·', '░']));
  for (const s of spans) if (s.kind === 'model') mark(s.startMs, s.endMs, s.failed ? 'X' : '█', new Set(['·', '░', '▓']));
  return cells.join('');
}

const usd = (amount?: number): string => amount === undefined ? '-' : `$${amount.toFixed(6)}`;

function teamLine(t: NonNullable<TraceReport['team']>): string {
  const share = t.rootTokenSharePct === null ? '-' : `${t.rootTokenSharePct}%`;
  return `Team : rootTokens=${share} | workspaceCallsBeforeSpawn=${t.workspaceCallsBeforeFirstSpawn ?? '-'} | readsBeforeSpawn=${t.readsBeforeFirstSpawn ?? '-'} | sharedReadTargets=${t.sharedReadTargets} | peerMessages=${t.peerMessages} | waitsSettled=${t.waitsSettled} | delivery=${t.deliveredBy ?? '-'}`;
}

export function renderTraceText(report: TraceReport): string {
  const t = report.totals;
  const hitPair = t.cacheHitRate !== null
    ? `${t.lastCacheHitRate !== null ? `${t.lastCacheHitRate}%` : '-'}/${t.cacheHitRate}%`
    : null;
  const cachedSummary = t.cacheReported && hitPair !== null
    ? `${t.cachedInputTokens.toLocaleString()} (${hitPair})${t.cacheWriteInputTokens ? ` | cacheWrite=${t.cacheWriteInputTokens.toLocaleString()}` : ''}`
    : '-';
  const lines: string[] = [
    `=== ClawMinions Trace: ${report.runId} (${report.status}) ===`,
    `Fast : wall=${fmtSec(report.wallMs)} | model=${fmtSec(report.modelMs)} | tool=${fmtSec(report.toolMs)} | model/wall=${report.speedup}x | maxConcurrent=${report.maxConcurrent}${t.avgTtftMs !== null ? ` | avgTtft=${fmtSec(t.avgTtftMs)}` : ''}`,
    `Acc  : reqs=${t.requests} (failed=${t.failedRequests}, retries=${t.retries}) | tools=${t.tools} | errors=${t.errors}`,
    `Cheap: total=${t.totalTokens.toLocaleString()} (in=${t.inputTokens.toLocaleString()}, out=${t.outputTokens.toLocaleString()}) | cached=${cachedSummary} | uncachedIn=${t.uncachedInputTokens.toLocaleString()}${t.reasoningTokens ? ` | reasoning=${t.reasoningTokens.toLocaleString()}` : ''}`,
    '',
    ...(report.team ? [teamLine(report.team)] : []),
    `Estimated cost: ${usd(t.estimatedCost)} | cache savings: ${usd(t.savedCacheCost)}`,
    'Swimlanes (█ model, ▓ tool, ░ active/wait, · idle, X/! error):',
  ];
  for (const m of report.minions) {
    const hit = m.cacheReported && m.inputTokens > 0
      ? `${m.lastInputTokens > 0 ? `${((m.lastCachedInputTokens / m.lastInputTokens) * 100).toFixed(0)}%` : '-'}/${((m.cachedInputTokens / m.inputTokens) * 100).toFixed(0)}%`
      : '-';
    const label = `${m.id} (${m.name})`.slice(0, 22).padEnd(22);
    lines.push(`  ${label} |${asciiLane(m.spans, report.wallMs)}| ${fmtSec(m.modelMs)} reqs=${m.requests} cache=${hit} tok=${(m.inputTokens + m.outputTokens).toLocaleString()}`);
  }
  if (report.bottlenecks.length) {
    lines.push('', 'Top Bottleneck Model Steps:');
    for (const b of report.bottlenecks) {
      lines.push(`  - ${b.minionId} (${b.minionName}) step ${b.step}: ${fmtSec(b.durationMs)}${b.ttftMs !== undefined ? ` (ttft ${fmtSec(b.ttftMs)})` : ''} (${b.sharePct}% of wall) | tok=${b.tokens}${b.cachedInputTokens ? `, cached=${b.cachedInputTokens}` : ''}`);
    }
  }
  lines.push(
    '',
    report.cacheDrops.length
      ? `KV Cache Drops (${report.cacheDrops.length}):\n` + report.cacheDrops.map(d => `  - ${d.minionId} (${d.minionName}) step ${d.step}: cached dropped ${d.prevCached} -> ${d.currCached}`).join('\n')
      : t.cacheReported
        ? 'KV Cache Health: no prefix cache drops detected.'
        : 'KV Cache Health: cloud provider did not report cache usage.',
  );
  return `${lines.join('\n')}\n`;
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderTraceHtml(report: TraceReport): string {
  const t = report.totals;
  const rows = report.minions.map(m => {
    const hit = m.cacheReported && m.inputTokens > 0
      ? `${m.lastInputTokens > 0 ? `${((m.lastCachedInputTokens / m.lastInputTokens) * 100).toFixed(1)}%` : '-'}/${((m.cachedInputTokens / m.inputTokens) * 100).toFixed(1)}%`
      : '-';
    const bars = m.spans.map(s => {
      const left = ((s.startMs / report.wallMs) * 100).toFixed(3);
      const width = Math.max(0.4, ((s.endMs - s.startMs) / report.wallMs) * 100).toFixed(3);
      const cls = `bar bar-${s.kind}${s.failed ? ' bar-err' : ''}`;
      return `<div class="${cls}" style="left:${left}%;width:${width}%" title="${esc(`${m.id} ${s.label}: ${s.detail}`)}"></div>`;
    }).join('');
    return `<tr>
      <td class="m-name"><strong>${esc(m.id)}</strong> <span class="muted">${esc(m.name)}</span>${m.parentId ? `<div class="sub">↳ ${esc(m.parentId)}</div>` : ''}</td>
      <td class="lane-cell"><div class="lane">${bars}</div></td>
      <td class="num">${fmtSec(m.modelMs)}</td>
      <td class="num">${m.requests} / ${m.tools}</td>
      <td class="num">${(m.inputTokens + m.outputTokens).toLocaleString()}</td>
      <td class="num">${hit}</td>
    </tr>`;
  }).join('\n');

  const bottleneckRows = report.bottlenecks.map(b =>
    `<tr><td>${esc(b.minionId)} (${esc(b.minionName)})</td><td class="num">step ${b.step}</td><td class="num">${fmtSec(b.durationMs)}${b.ttftMs !== undefined ? ` <span class="muted">(${fmtSec(b.ttftMs)})</span>` : ''}</td><td class="num">${b.sharePct}%</td><td class="num">${b.tokens.toLocaleString()}</td><td class="num">${b.cachedInputTokens.toLocaleString()}</td></tr>`,
  ).join('\n');

  const cacheSection = report.cacheDrops.length
    ? `<ul>${report.cacheDrops.map(d => `<li><code>${esc(d.minionId)}</code> (${esc(d.minionName)}) step ${d.step}: ${d.prevCached.toLocaleString()} → ${d.currCached.toLocaleString()}</li>`).join('')}</ul>`
    : t.cacheReported
      ? `<p class="ok">No KV prefix cache drops detected across consecutive steps.</p>`
      : `<p class="muted">Cloud provider did not report KV cache usage in responses.</p>`;
  const hitCardValue = t.cacheReported && t.cacheHitRate !== null
    ? `${t.lastCacheHitRate !== null ? `${t.lastCacheHitRate}%` : '-'}/${t.cacheHitRate}%`
    : '-';
  const hitCardSub = t.cacheReported
    ? `${t.cachedInputTokens.toLocaleString()} / ${t.inputTokens.toLocaleString()} in`
    : 'cloud cache not reported';

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ClawMinions Trace — ${esc(report.runId)}</title>
<style>
  :root{--bg:#0f172a;--card:#1e293b;--text:#e2e8f0;--muted:#94a3b8;--border:#334155;--model:#38bdf8;--tool:#34d399;--wake:#475569;--err:#f87171}
  body{margin:0;padding:24px;font-family:system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--text);line-height:1.45}
  h1{margin:0 0 6px;font-size:20px} h2{margin:24px 0 10px;font-size:15px;color:#cbd5e1}
  .muted{color:var(--muted)} .sub{font-size:11px;color:var(--muted)} .ok{color:#34d399}
  .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin:16px 0}
  .card{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:12px 14px}
  .card .k{font-size:11px;color:var(--muted);text-transform:uppercase} .card .v{font-size:20px;font-weight:700;margin-top:4px}
  table{width:100%;border-collapse:collapse;background:var(--card);border-radius:10px;overflow:hidden;border:1px solid var(--border)}
  th,td{padding:8px 10px;border-bottom:1px solid var(--border);font-size:13px;text-align:left}
  th{color:var(--muted);font-weight:600;background:#0b1220} td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
  .m-name{min-width:160px} .lane-cell{width:52%}
  .lane{position:relative;height:20px;background:#0b1220;border-radius:4px;overflow:hidden}
  .bar{position:absolute;top:2px;height:16px;border-radius:3px}
  .bar-wake{background:var(--wake);opacity:.45;top:5px;height:10px}
  .bar-tool{background:var(--tool);opacity:.9;top:4px;height:12px;z-index:1}
  .bar-model{background:var(--model);opacity:.95;z-index:2}
  .bar-err{background:var(--err)!important;z-index:3}
  .legend{display:flex;gap:14px;font-size:12px;color:var(--muted);margin-bottom:8px}
  .swatch{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px;vertical-align:middle}
</style></head><body>
  <h1>ClawMinions Trace — ${esc(report.runId)} <span class="muted">(${esc(report.status)})</span></h1>
  <div class="muted">${esc(report.directory)}</div>
  ${report.team ? `<p>${esc(teamLine(report.team))}</p>` : ''}
  <div class="cards">
    <div class="card"><div class="k">Wall / Model-to-wall ratio</div><div class="v">${fmtSec(report.wallMs)} · ${report.speedup}x</div><div class="sub">model ${fmtSec(report.modelMs)} · tool ${fmtSec(report.toolMs)}</div></div>
    <div class="card"><div class="k">Concurrency</div><div class="v">${report.minions.length} / ${report.maxConcurrent}</div><div class="sub">minions / peak active</div></div>
    <div class="card"><div class="k">Requests / Tools</div><div class="v">${t.requests} / ${t.tools}</div><div class="sub">errors ${t.errors} · retries ${t.retries}</div></div>
    <div class="card"><div class="k">Estimated Cost</div><div class="v">${usd(t.estimatedCost)}</div><div class="sub">cache savings ${usd(t.savedCacheCost)}</div></div>
    <div class="card"><div class="k">KV Cache Hit</div><div class="v">${hitCardValue}</div><div class="sub">${hitCardSub}</div></div>
    <div class="card"><div class="k">Total Tokens</div><div class="v">${t.totalTokens.toLocaleString()}</div><div class="sub">uncached in ${t.uncachedInputTokens.toLocaleString()} · out ${t.outputTokens.toLocaleString()}</div></div>
  </div>
  <h2>Concurrent Swimlanes (0s → ${fmtSec(report.wallMs)})</h2>
  <div class="legend">
    <span><i class="swatch" style="background:var(--model)"></i>Model</span>
    <span><i class="swatch" style="background:var(--tool)"></i>Tool</span>
    <span><i class="swatch" style="background:var(--wake)"></i>Active/Wait</span>
    <span><i class="swatch" style="background:var(--err)"></i>Error</span>
  </div>
  <table><thead><tr><th>Minion</th><th>Timeline</th><th class="num">Model</th><th class="num">Req/Tool</th><th class="num">Tokens</th><th class="num">Cache</th></tr></thead><tbody>${rows}</tbody></table>
  <h2>Top Bottleneck Model Steps</h2>
  <table><thead><tr><th>Minion</th><th class="num">Step</th><th class="num">Duration</th><th class="num">Wall %</th><th class="num">Tokens</th><th class="num">Cached</th></tr></thead><tbody>${bottleneckRows}</tbody></table>
  <h2>KV Cache Health</h2>
  ${cacheSection}
</body></html>\n`;
}
