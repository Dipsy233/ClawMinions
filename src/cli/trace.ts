import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import type { LedgerSummary } from '../adapters/telemetry/index.js';
import type { JsonObject, Minion, RuntimeEvent } from '../core/types/index.js';

import type { BottleneckStep, CacheDrop, MinionTrace, TraceReport, TraceSpan } from './trace-types.js';

export type { BottleneckStep, CacheDrop, MinionTrace, TraceReport, TraceSpan } from './trace-types.js';
import { fmtSec } from './trace-render.js';
export { renderTraceHtml, renderTraceText } from './trace-render.js';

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

