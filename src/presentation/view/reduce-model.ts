import { hasCachedPrice, hasModelPrice, type Prices, type RawUsage } from './raw-event.js';
import { phrase, type Member, type RunView } from './view-model.js';
import type { ReduceContext } from './reduce-context.js';
import { classifyError, str } from './reduce-utils.js';
import { recordOutputDelta } from './throughput.js';

export function syncPricingView(v: RunView, prices: Prices): void {
  const entries = Object.entries(prices);
  const aliases: Record<string, { cost: boolean; cache: boolean }> = {};
  for (const [alias, cfg] of entries) {
    aliases[alias] = { cost: hasModelPrice(cfg), cache: hasCachedPrice(cfg) };
  }
  v.pricing.aliases = aliases;
  v.pricing.anyModelPriced = entries.length > 0 && entries.every(([, cfg]) => hasModelPrice(cfg));
  v.pricing.anyCachePriced = entries.length > 0 && entries.every(([, cfg]) => hasCachedPrice(cfg));
}

function applyUsage(v: RunView, m: Member, u: RawUsage, prices: Prices, alias: string, failed = false): void {
  const cached = Math.min(Math.max(0, u.cachedInputTokens ?? 0), u.inputTokens);
  const cacheWrite = Math.min(Math.max(0, u.cacheWriteInputTokens ?? 0), Math.max(0, u.inputTokens - cached));
  const reasoning = Math.max(0, u.reasoningTokens ?? 0);
  if (u.cachedInputTokens !== undefined || u.cacheWriteInputTokens !== undefined) {
    m.usage.cacheReported = true;
  }
  if (!failed && u.inputTokens > 0) {
    m.usage.lastInput = u.inputTokens;
    m.usage.lastCached = cached;
    v.lastCacheHit = { input: u.inputTokens, cached };
  }
  m.usage.input += u.inputTokens;
  m.usage.output += u.outputTokens;
  m.usage.cached += cached;
  m.usage.cacheWrite += cacheWrite;
  m.usage.reasoning += reasoning;
  m.usage.total += u.totalTokens;

  const p = alias ? prices[alias] : undefined;
  if (hasModelPrice(p)) {
    m.pricedUsageCount++;
    v.pricing.pricedUsageCount++;
    const inPrice = p.inputCostPerMillion;
    const outPrice = p.outputCostPerMillion;
    const cachedPrice = hasCachedPrice(p) ? p.cachedInputCostPerMillion : inPrice;
    const cacheWritePrice = typeof p.cacheWriteCostPerMillion === 'number' && Number.isFinite(p.cacheWriteCostPerMillion) && p.cacheWriteCostPerMillion >= 0
      ? p.cacheWriteCostPerMillion
      : inPrice;
    const uncached = Math.max(0, u.inputTokens - cached - cacheWrite);
    const cost = (uncached * inPrice + cached * cachedPrice + cacheWrite * cacheWritePrice + u.outputTokens * outPrice) / 1_000_000;
    m.cost += cost;
    v.cost += cost;
    if (hasCachedPrice(p)) {
      const saved = cached > 0 && inPrice > p.cachedInputCostPerMillion
        ? (cached * (inPrice - p.cachedInputCostPerMillion)) / 1_000_000
        : 0;
      m.savedCacheCost += saved;
      v.savedCacheCost += saved;
    } else {
      m.unpricedCacheCount++;
      v.pricing.unpricedCacheCount++;
    }
  } else {
    m.unpricedUsageCount++;
    m.unpricedCacheCount++;
    v.pricing.unpricedUsageCount++;
    v.pricing.unpricedCacheCount++;
  }
  // Only old logs and mocks lack budget.tokens; the runtime already counted this request.
  if (!v.budget.reported) v.budget.used += Math.max(0, u.totalTokens - cached) + Math.ceil(cached * 0.2);
}

export function handleModelQueued(ctx: ReduceContext): void {
  const { v, m, d } = ctx;
  if (!m) return;
  const reqKey = typeof d.requestId === 'string' && d.requestId ? d.requestId : m.id;
  delete v.activeRequests[reqKey];
  const pos = typeof d.position === 'number' && Number.isFinite(d.position) && d.position >= 1
    ? Math.floor(d.position)
    : undefined;
  m.queuePosition = pos;
  m.status = 'queued';
  m.activity = phrase('act.queued');
}

export function handleModelAcquired(ctx: ReduceContext): void {
  const { v, at, d, m } = ctx;
  if (!m) return;
  const reqKey = typeof d.requestId === 'string' && d.requestId ? d.requestId : m.id;
  v.activeRequests[reqKey] = m.id;
  const inflight = Object.keys(v.activeRequests).length;
  v.peakInflightRequests = Math.max(v.peakInflightRequests, inflight);
  v.peakConcurrent = v.peakInflightRequests;
  m.queuePosition = undefined;
  if (m.status === 'queued') {
    m.status = 'running';
    if (m.activity?.k === 'act.queued') m.activity = phrase('act.think');
  }
}

export function handleModelStart(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  if (!m) return;
  const reqId = typeof d.requestId === 'string' && d.requestId ? d.requestId : undefined;
  const reqKey = reqId ?? m.id;
  v.activeRequests[reqKey] = m.id;
  const inflight = Object.keys(v.activeRequests).length;
  v.peakInflightRequests = Math.max(v.peakInflightRequests, inflight);
  v.peakConcurrent = v.peakInflightRequests;
  m.queuePosition = undefined;
  m.liveThink = undefined;
  m.liveText = undefined;
  m.liveDraft = undefined;
  m.liveTool = undefined;
  m.status = 'running';
  m.activeTools = undefined;
  m.activity = phrase(d.purpose === 'compact' ? 'act.model.compact' : 'act.model.request');
  if (reqId && !findCallItem('think', reqId)) {
    push('think', '', { from: id, callId: reqId, status: 'running', startedAt: at });
  }
}

export function handleModelDelta(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  if (!m) return;
  m.queuePosition = undefined;
  if (m.status === 'queued' || m.status === 'retry') m.status = 'running';
  const reqId = typeof d.requestId === 'string' && d.requestId ? d.requestId : `${m.id}:live`;
  const deltaText = typeof d.delta === 'string' ? d.delta : '';
  if (!deltaText) return;
  recordOutputDelta(v, at, deltaText);
  if (m.status === 'running' && (d.kind === 'text' || d.kind === 'thinking' || d.kind === 'tool')) {
    const key = d.purpose === 'compact' ? 'act.model.compact' : `act.model.${d.kind}`;
    if (m.activity?.k !== key) m.activity = phrase(key);
  }
  if (d.kind === 'thinking') {
    let item = findCallItem('think', reqId);
    if (!item) {
      item = push('think', '', { from: id, callId: reqId, status: 'running', startedAt: at });
    }
    if (item.text.length < 12_000) {
      item.text += deltaText.slice(0, 12_000 - item.text.length);
    }
    item.at = at;
    const line = latestNonEmptyLine(item.text);
    if (line) m.liveThink = line;
  } else if (d.kind === 'text') {
    m.liveDraft = `${m.liveDraft ?? ''}${deltaText}`;
    const line = latestNonEmptyLine(m.liveDraft.slice(-600));
    if (line) m.liveText = line;
  } else if (d.kind === 'tool') {
    const combined = `${m.liveTool ?? ''}${deltaText}`.replace(/\s+/g, ' ').trim();
    if (combined) m.liveTool = combined.slice(0, 120);
  }
}

export function handleModelCompleteModelError(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  if (!m) return;
  const dur = e.durationMs ?? 0;
  const startMs = Math.max(0, relEnd - dur);
  const failed = e.type === 'model.error';
  const reqId = typeof d.requestId === 'string' && d.requestId ? d.requestId : undefined;
  delete v.activeRequests[reqId ?? m.id];
  if (v.peakInflightRequests === 0) {
    v.peakInflightRequests = 1;
    v.peakConcurrent = Math.max(v.peakConcurrent, 1);
  }
  const finalReasoning = typeof d.reasoning === 'string' ? d.reasoning.trim() : '';
  m.queuePosition = undefined;
  m.liveThink = undefined;
  m.liveText = undefined;
  m.liveDraft = undefined;
  m.liveTool = undefined;
  const existingThink = findCallItem('think', reqId);
  if (existingThink) {
    if (finalReasoning) {
      existingThink.text = finalReasoning;
      existingThink.status = failed ? 'error' : 'done';
      existingThink.durationMs = dur;
      existingThink.at = at;
    } else if (existingThink.text.trim()) {
      existingThink.status = failed ? 'error' : 'done';
      existingThink.durationMs = dur;
      existingThink.at = at;
    } else {
      removeItem(existingThink);
    }
  } else if (finalReasoning) {
    push('think', finalReasoning, {
      from: id,
      callId: reqId,
      status: failed ? 'error' : 'done',
      startedAt: Math.max(v.startedAt, at - dur),
      durationMs: dur,
    });
  }
  m.requests++;
  m.modelMs += dur;
  v.modelMs += dur;
  if (failed) {
    m.failedRequests++;
    m.lastError = str(d.error);
    if (d.kind === 'quota' || d.kind === 'auth') {
      say('err', phrase('evt.fatal', { label: classifyError(d), msg: str(d.error).slice(0, 180) }), { from: id });
    }
  } else if (m.status === 'retry' || m.status === 'queued') {
    m.status = 'running';
  }
  if (m.status === 'running') m.activity = undefined;
  if (e.usage) {
    applyUsage(v, m, e.usage, prices, e.model ?? m.model, failed);
    const step = Number(d.step ?? m.requests);
    const cloudCached = e.usage.cachedInputTokens;
    if (!failed && cloudCached !== undefined) {
      if (m.prevCached >= 1000 && cloudCached < m.prevCached * 0.8) {
        v.cacheDrops.push({ minionId: m.id, step, prevCached: m.prevCached, currCached: cloudCached });
      }
      m.prevCached = cloudCached;
    }
    v.bottlenecks.push({
      minionId: m.id,
      step,
      durationMs: dur,
      tokens: e.usage.totalTokens,
      cached: cloudCached ?? 0,
    });
    v.bottlenecks.sort((a, b) => b.durationMs - a.durationMs);
    if (v.bottlenecks.length > 8) v.bottlenecks.length = 8;
  }
  m.spans.push({
    kind: 'model',
    startMs,
    endMs: relEnd,
    label: `step ${String(d.step ?? m.requests)}`,
    failed,
  });
}

export function handleModelRetry(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  const info = phrase('evt.retry', {
    label: classifyError(d),
    attempt: str(d.attempt),
    max: str(d.maxRetries),
    wait: d.delayMs ? phrase('evt.retryWait', { sec: Math.round(Number(d.delayMs) / 1000) }) : '',
  });
  if (m) {
    m.liveThink = undefined;
    m.liveText = undefined;
    m.liveDraft = undefined;
    m.liveTool = undefined;
    const reqId = typeof d.requestId === 'string' && d.requestId ? d.requestId : undefined;
    const abandonedThink = findCallItem('think', reqId);
    if (abandonedThink?.status === 'running') removeItem(abandonedThink);
    m.queuePosition = undefined;
    m.retries++;
    m.status = 'retry';
    m.activity = info;
  }
  say('warn', info, { from: id, detail: str(d.error) });
}

/** Member-private model transcript, never mailbox communication or completion evidence. */
export function handleModelMessage({ d, id, push }: ReduceContext): void {
  if (typeof d.content === 'string' && d.content.trim()) {
    push('private', d.content, { from: id });
  }
}

export const modelHandlers: Record<string, (ctx: ReduceContext) => void> = {
  'model.message': handleModelMessage,
  'model.queued': handleModelQueued,
  'model.acquired': handleModelAcquired,
  'model.start': handleModelStart,
  'model.delta': handleModelDelta,
  'model.complete': handleModelCompleteModelError,
  'model.error': handleModelCompleteModelError,
  'model.retry': handleModelRetry,
};
