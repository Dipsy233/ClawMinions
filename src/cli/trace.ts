import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import type { LedgerSummary } from '../adapters/telemetry/index.js';
import type { JsonObject, Minion, RuntimeEvent } from '../core/types/index.js';

export interface TraceSpan {
  kind: 'wake' | 'model' | 'tool';
  startMs: number;
  endMs: number;
  label: string;
  detail: string;
  failed?: boolean;
}

export interface MinionTrace {
  id: string;
  name: string;
  parentId?: string;
  model: string;
  firstMs: number;
  lastMs: number;
  modelMs: number;
  toolMs: number;
  requests: number;
  tools: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  lastInputTokens: number;
  lastCachedInputTokens: number;
  cacheReported: boolean;
  reasoningTokens: number;
  spans: TraceSpan[];
}

export interface BottleneckStep {
  minionId: string;
  minionName: string;
  step: number;
  durationMs: number;
  ttftMs?: number;
  sharePct: number;
  tokens: number;
  cachedInputTokens: number;
}

export interface CacheDrop {
  minionId: string;
  minionName: string;
  step: number;
  prevCached: number;
  currCached: number;
}

export interface TraceReport {
  runId: string;
  directory: string;
  status: string;
  wallMs: number;
  modelMs: number;
  toolMs: number;
  /** Historical name: summed model time divided by elapsed time, not a measured speedup. */
  speedup: number;
  maxConcurrent: number;
  team?: {
    rootTokenSharePct: number | null;
    readsBeforeFirstSpawn: number | null;
    workspaceCallsBeforeFirstSpawn: number | null;
    sharedReadTargets: number;
    peerMessages: number;
    waitsSettled: number;
    deliveredBy?: string;
  };
  totals: {
    estimatedCost?: number;
    savedCacheCost?: number;
    requests: number;
    failedRequests: number;
    retries: number;
    tools: number;
    errors: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cachedInputTokens: number;
    cacheWriteInputTokens: number;
    uncachedInputTokens: number;
    reasoningTokens: number;
    cacheReported: boolean;
    cacheHitRate: number | null;
    lastCacheHitRate: number | null;
    avgTtftMs: number | null;
  };
  minions: MinionTrace[];
  bottlenecks: BottleneckStep[];
  cacheDrops: CacheDrop[];
}

export async function resolveRunDirectory(target: string | undefined, workspace: string): Promise<string> {
  if (!target || target === 'latest') {
    const latestPath = join(resolve(workspace), '.claw', 'latest.json');
    const latest = JSON.parse(await readFile(latestPath, 'utf8')) as { directory?: string; runId?: string };
    if (latest.directory) return resolve(latest.directory);
    if (latest.runId) return join(resolve(workspace), '.claw', 'runs', latest.runId);
    throw new Error(`Invalid latest.json at ${latestPath}`);
  }
  const abs = resolve(target);
  const info = await stat(abs);
  return info.isFile() ? dirname(abs) : abs;
}

async function readOptionalJson<T>(filePath: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(filePath, 'utf8')) as T; }
  catch { return undefined; }
}

const tsMs = (value: string | undefined): number => {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
};

export async function analyzeRun(runDir: string): Promise<TraceReport> {
  const file = join(runDir, 'events.jsonl');
  let firstEvent: (RuntimeEvent & { runId?: string }) | undefined;
  let t0 = Infinity;
  let tEnd = 0;

  const state = await readOptionalJson<{ status?: string; minions?: Minion[]; runId?: string; rootId?: string }>(join(runDir, 'state.json'));
  const stateMinions = new Map<string, Minion>();
  for (const m of state?.minions ?? []) stateMinions.set(m.id, m);

  const byId = new Map<string, MinionTrace>();
  const ensure = (id: string, event: RuntimeEvent, now: number): MinionTrace => {
    let entry = byId.get(id);
    if (!entry) {
      const meta = stateMinions.get(id);
      entry = {
        id,
        name: meta?.name ?? id,
        parentId: meta?.parentId,
        model: meta?.model ?? event.model ?? '',
        firstMs: now,
        lastMs: now,
        modelMs: 0,
        toolMs: 0,
        requests: 0,
        tools: 0,
        errors: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        lastInputTokens: 0,
        lastCachedInputTokens: 0,
        cacheReported: false,
        reasoningTokens: 0,
        spans: [],
      };
      byId.set(id, entry);
    } else {
      entry.firstMs = Math.min(entry.firstMs, now);
      entry.lastMs = Math.max(entry.lastMs, now);
      if (!entry.model && event.model) entry.model = event.model;
    }
    return entry;
  };

  let status = state?.status ?? 'unknown';
  let rootId = state?.rootId;
  let deliveredBy: string | undefined;
  let rootReads = 0;
  let rootWorkspaceCalls = 0;
  let readsBeforeFirstSpawn: number | null = null;
  let workspaceCallsBeforeFirstSpawn: number | null = null;
  let peerMessages = 0;
  let waitsSettled = 0;
  const firstReader = new Map<string, string>();
  const sharedReadTargets = new Set<string>();
  let maxConcurrent = 0;
  const active = new Set<string>();
  const wakeStarts = new Map<string, number>();
  const prevCachedByMinion = new Map<string, number>();
  const bottlenecks: BottleneckStep[] = [];
  const cacheDrops: CacheDrop[] = [];
  let modelMs = 0;
  let toolMs = 0;
  let requests = 0;
  let failedRequests = 0;
  let retries = 0;
  let tools = 0;
  let errors = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteInputTokens = 0;
  let lastInputTokens = 0;
  let lastCachedInputTokens = 0;
  let cacheReported = false;
  let reasoningTokens = 0;
  let ttftSumMs = 0;
  let ttftCount = 0;
  let lineNumber = 0;
  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      lineNumber++;
      if (!line.trim()) continue;
      let event: RuntimeEvent & { runId?: string };
      try { event = JSON.parse(line); }
      catch { throw new Error(`Invalid JSON at ${file}:${lineNumber}`); }
      firstEvent ??= event;
      observe(event);
    }
  } finally {
    input.destroy();
  }
  if (!firstEvent) throw new Error(`No events found in ${file}`);

  function observe(event: RuntimeEvent): void {
    const endMs = Math.max(0, tsMs(event.timestamp));
    if (endMs) {
      t0 = Math.min(t0, endMs);
      tEnd = Math.max(tEnd, endMs);
    }
    const id = event.minionId;
    const type = event.type;
    if (type === 'runtime.complete') { status = 'completed'; deliveredBy = id; }
    else if (type === 'runtime.stop') status = 'stopped';
    else if (type === 'user.question') status = 'waiting';
    if (type.includes('error') || type.includes('failed')) errors++;
    if (type === 'model.retry') retries++;

    if (!id || id === 'user' || id === 'system') return;
    const m = ensure(id, event, endMs);
    if (type === 'minion.spawn' && !stateMinions.has(id)) {
      if (typeof event.data?.name === 'string') m.name = event.data.name;
      if (typeof event.data?.model === 'string') m.model = event.data.model;
    }
    if (type === 'minion.spawn' && event.data?.parentId === null) rootId = id;
    if (type === 'minion.spawn' && typeof event.data?.parentId === 'string') {
      m.parentId = event.data.parentId;
      if (rootId && readsBeforeFirstSpawn === null) {
        readsBeforeFirstSpawn = rootReads;
        workspaceCallsBeforeFirstSpawn = rootWorkspaceCalls;
      }
    }
    if (type === 'wait.settled') waitsSettled++;
    if (type === 'mailbox.send' && typeof event.data?.to === 'string') {
      const to = event.data.to;
      const parent = byId.get(to)?.parentId ?? stateMinions.get(to)?.parentId;
      // Exclude startup instructions and direct reporting along management links.
      if (m.parentId && parent && id !== to && id !== parent && to !== m.parentId) peerMessages++;
    }
    if (type === 'minion.wake') {
      active.add(id);
      maxConcurrent = Math.max(maxConcurrent, active.size);
      wakeStarts.set(id, endMs);
    }
    if (type === 'minion.sleep') {
      active.delete(id);
      const startMs = wakeStarts.get(id) ?? Math.max(0, endMs - (event.durationMs ?? 0));
      wakeStarts.delete(id);
      m.spans.push({ kind: 'wake', startMs, endMs, label: 'wake', detail: '' });
    }
    if (type === 'model.complete' || type === 'model.error') {
      const dur = event.durationMs ?? 0;
      const startMs = Math.max(0, endMs - dur);
      modelMs += dur;
      m.modelMs += dur;
      requests++;
      m.requests++;
      const failed = type === 'model.error';
      if (failed) { failedRequests++; m.errors++; }
      const u = event.usage;
      const inTok = u?.inputTokens ?? 0;
      const outTok = u?.outputTokens ?? 0;
      const totTok = u?.totalTokens ?? 0;
      const cachedTok = u?.cachedInputTokens ?? 0;
      const cacheWriteTok = u?.cacheWriteInputTokens ?? 0;
      const reasonTok = u?.reasoningTokens ?? 0;
      const hasCloudCache = u?.cachedInputTokens !== undefined || u?.cacheWriteInputTokens !== undefined;
      if (hasCloudCache) {
        cacheReported = true;
        m.cacheReported = true;
      }
      inputTokens += inTok;
      outputTokens += outTok;
      totalTokens += totTok;
      cachedInputTokens += cachedTok;
      cacheWriteInputTokens += cacheWriteTok;
      reasoningTokens += reasonTok;
      m.inputTokens += inTok;
      m.outputTokens += outTok;
      m.cachedInputTokens += cachedTok;
      m.cacheWriteInputTokens += cacheWriteTok;
      m.reasoningTokens += reasonTok;
      if (!failed && inTok > 0) {
        const clampedCached = Math.min(Math.max(0, cachedTok), inTok);
        m.lastInputTokens = inTok;
        m.lastCachedInputTokens = clampedCached;
        lastInputTokens = inTok;
        lastCachedInputTokens = clampedCached;
      }
      const step = Number(event.data?.step ?? m.requests);
      const rawTtft = event.data?.ttftMs;
      const ttftMs = !failed && typeof rawTtft === 'number' && Number.isFinite(rawTtft) && rawTtft >= 0 ? rawTtft : undefined;
      if (ttftMs !== undefined) {
        ttftSumMs += ttftMs;
        ttftCount++;
      }
      if (!failed && u && u.cachedInputTokens !== undefined) {
        const prev = prevCachedByMinion.get(id);
        if (prev !== undefined && prev >= 1000 && cachedTok < prev * 0.8) {
          cacheDrops.push({ minionId: id, minionName: m.name, step, prevCached: prev, currCached: cachedTok });
        }
        prevCachedByMinion.set(id, cachedTok);
      }
      if (bottlenecks.length < 5 || dur > bottlenecks[4]!.durationMs) {
        bottlenecks.push({
          minionId: id,
          minionName: m.name,
          step,
          durationMs: dur,
          ...(ttftMs === undefined ? {} : { ttftMs }),
          sharePct: 0,
          tokens: totTok,
          cachedInputTokens: cachedTok,
        });
        bottlenecks.sort((a, b) => b.durationMs - a.durationMs);
        if (bottlenecks.length > 5) bottlenecks.pop();
      }
      m.spans.push({
        kind: 'model',
        startMs,
        endMs,
        label: `step ${step}`,
        detail: `${(dur / 1000).toFixed(1)}s${ttftMs !== undefined ? ` (ttft ${fmtSec(ttftMs)})` : ''} | tok=${totTok}${cachedTok ? ` cached=${cachedTok}` : ''}`,
        failed,
      });
    }
    if (type === 'tool.complete' || type === 'tool.error') {
      const dur = event.durationMs ?? 0;
      const startMs = Math.max(0, endMs - dur);
      toolMs += dur;
      m.toolMs += dur;
      tools++;
      m.tools++;
      const failed = type === 'tool.error';
      if (failed) m.errors++;
      const toolName = String(event.data?.name ?? 'tool');
      const isWsTool = toolName === 'read' || toolName === 'write' || toolName === 'edit' || toolName === 'ls' || toolName === 'search' || toolName === 'shell' || toolName.startsWith('workspace.');
      if (!failed && id === rootId && isWsTool) rootWorkspaceCalls++;
      if (!failed && (toolName === 'read' || toolName === 'workspace.read')) {
        if (id === rootId) rootReads++;
        const target = event.data?.target;
        // At the preview limit two unrelated paths could have the same prefix.
        if (typeof target === 'string' && target.length && target.length < 120) {
          const first = firstReader.get(target);
          if (!first) firstReader.set(target, id);
          else if (first !== id) sharedReadTargets.add(target);
        }
      }
      m.spans.push({
        kind: 'tool',
        startMs,
        endMs,
        label: toolName,
        detail: `${toolName} (${dur < 1000 ? `${Math.round(dur)}ms` : `${(dur / 1000).toFixed(1)}s`})`,
        failed,
      });
    }
  }

  // Normalize once after EOF: timestamps need not be monotonically increasing.
  const wallMs = Math.max(1, tEnd - t0);
  const relative = (ms: number) => Math.max(0, ms - t0);
  for (const m of byId.values()) {
    m.firstMs = relative(m.firstMs);
    m.lastMs = relative(m.lastMs);
    for (const span of m.spans) {
      span.startMs = relative(span.startMs);
      span.endMs = relative(span.endMs);
      if (span.kind === 'wake') span.detail = `${((span.endMs - span.startMs) / 1000).toFixed(1)}s`;
    }
  }
  for (const b of bottlenecks) b.sharePct = Number(((b.durationMs / wallMs) * 100).toFixed(1));

  const runId = state?.runId ?? firstEvent.runId;
  // Use the original per-request pricing, never today's profile prices.
  const ledger = await readOptionalJson<LedgerSummary>(join(runDir, 'summary.json'));
  const matches = ledger && ledger.runId === runId && (!firstEvent.runId || firstEvent.runId === runId)
    && ledger.modelRequests === requests && ledger.usage?.totalTokens === totalTokens;
  const minions = [...byId.values()].sort((a, b) => a.firstMs - b.firstMs || a.id.localeCompare(b.id));
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens - cacheWriteInputTokens);
  const cacheHitRate = cacheReported && inputTokens > 0
    ? Number(((cachedInputTokens / inputTokens) * 100).toFixed(1))
    : null;
  const lastCacheHitRate = cacheReported && lastInputTokens > 0
    ? Number(((lastCachedInputTokens / lastInputTokens) * 100).toFixed(1))
    : null;
  const avgTtftMs = ttftCount > 0 ? Math.round(ttftSumMs / ttftCount) : null;
  const root = rootId ? byId.get(rootId) : undefined;
  const rootTokenSharePct = root && inputTokens + outputTokens > 0
    ? Number((100 * (root.inputTokens + root.outputTokens) / (inputTokens + outputTokens)).toFixed(1)) : null;
  return {
    runId: runId ?? 'unknown',
    directory: runDir,
    status,
    wallMs,
    modelMs,
    toolMs,
    speedup: wallMs > 0 ? Number((modelMs / wallMs).toFixed(2)) : 0,
    maxConcurrent: Math.max(1, maxConcurrent),
    ...(minions.length > 1 ? { team: {
      rootTokenSharePct, readsBeforeFirstSpawn, workspaceCallsBeforeFirstSpawn, sharedReadTargets: sharedReadTargets.size,
      peerMessages, waitsSettled, deliveredBy,
    } } : {}),
    totals: {
      ...(matches && typeof ledger.estimatedCost === 'number' && Number.isFinite(ledger.estimatedCost) ? { estimatedCost: ledger.estimatedCost } : {}),
      ...(matches && typeof ledger.savedCacheCost === 'number' && Number.isFinite(ledger.savedCacheCost) ? { savedCacheCost: ledger.savedCacheCost } : {}),
      requests, failedRequests, retries, tools, errors,
      inputTokens, outputTokens, totalTokens, cachedInputTokens, cacheWriteInputTokens,
      uncachedInputTokens, reasoningTokens, cacheReported, cacheHitRate, lastCacheHitRate, avgTtftMs,
    },
    minions,
    bottlenecks,
    cacheDrops,
  };
}

function fmtSec(ms: number): string {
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
