import { hasCachedPrice, hasModelPrice, type Prices, type RawEvent, type RawUsage } from './raw-event.js';
import {
  emptyUsage, phrase, type CapabilityGrantView, type ConvItem, type ItemKind, type Member, type Phrase, type RunView,
} from '../model/view-model.js';

export const str = (v: unknown): string =>
  typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v);

export const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())) : [];

export function parseCapabilityGrants(raw: unknown): CapabilityGrantView[] {
  if (!Array.isArray(raw)) return [];
  const out: CapabilityGrantView[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ name: item.trim(), delegable: false, deferred: false });
    } else if (item && typeof item === 'object' && !Array.isArray(item) && typeof (item as { name?: unknown }).name === 'string') {
      const obj = item as { name: string; delegable?: unknown; deferred?: unknown };
      out.push({
        name: obj.name,
        delegable: obj.delegable === true,
        deferred: obj.deferred === true,
      });
    }
  }
  return out;
}

export function summarizeToolArgs(toolName: string, data: Record<string, unknown>): string {
  if (typeof data.argsPreview === 'string' && data.argsPreview.trim() && !data.argsPreview.trim().startsWith('{')) {
    return data.argsPreview.trim();
  }
  const raw = typeof data.arguments === 'string'
    ? data.arguments
    : typeof data.argsPreview === 'string'
      ? data.argsPreview
      : '';
  if (!raw.trim()) return '';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return trimmed.slice(0, 80);

  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof obj.path === 'string') {
      const range = obj.startLine ? `:${String(obj.startLine)}${obj.endLine ? '-' + String(obj.endLine) : ''}` : '';
      return `${obj.path}${range}`;
    }
    if (typeof obj.command === 'string') return obj.command.replace(/\s+/g, ' ').slice(0, 72);
    if (typeof obj.pattern === 'string') return `/${obj.pattern}/${typeof obj.path === 'string' ? ' ' + obj.path : ''}`;
    if (Array.isArray(obj.members)) {
      return `${obj.members.length} members${obj.stepBack === true ? ' · stepBack' : ''}`;
    }
    if (typeof obj.name === 'string') return obj.name;
    if (typeof obj.bundle === 'string') return `bundle:${obj.bundle}`;
    if (typeof obj.to === 'string') return `→ ${obj.to}`;
    if (Array.isArray(obj.toIds)) return `→ [${obj.toIds.join(', ')}]`;
    if (typeof obj.targetId === 'string') return obj.targetId;
  } catch {
    const m = trimmed.match(/"(?:path|command|pattern|name|bundle)"\s*:\s*"([^"\\]{1,72})/);
    if (m?.[1]) return m[1];
  }
  return trimmed.replace(/\s+/g, ' ').slice(0, 64);
}

const raw = (text: string): Phrase => phrase('act.raw', { text });

export function friendlyActivity(toolName: string, summary: string): Phrase {
  if (toolName === 'write' || toolName === 'edit' || toolName === 'workspace.write' || toolName === 'workspace.edit') {
    return summary ? phrase('act.edit', { s: summary }) : phrase('act.editFile');
  }
  if (toolName === 'read' || toolName === 'ls' || toolName === 'search' || toolName === 'workspace.read' || toolName === 'workspace.list' || toolName === 'workspace.search') {
    return raw(`⌕ ${summary || toolName.replace('workspace.', '')}`);
  }
  if (toolName === 'shell' || toolName === 'workspace.shell') return raw(`⚙ ${summary || 'shell'}`);
  if (toolName === 'spawn_team' || toolName === 'spawn' || toolName === 'org.spawn_team' || toolName === 'org.spawn') return phrase('act.spawn', { s: summary });
  return raw(summary ? `${toolName} ${summary}` : toolName);
}

/** Display label for a model error; the original kind / HTTP status always goes into `{raw}` untranslated. */
export function classifyError(d: Record<string, unknown>): Phrase {
  const kind = typeof d.kind === 'string' ? d.kind : '';
  const status = typeof d.status === 'number' ? d.status : Number(d.status) || 0;
  const original = [status ? `HTTP ${status}` : '', kind && kind !== 'upstream' ? kind : ''].filter(Boolean).join(' ') || 'upstream';
  const a = { raw: original };
  if (kind === 'rate_limit' || status === 429) return phrase('err.rateLimit', a);
  if (kind === 'stream_idle') return phrase('err.streamIdle', a);
  if (kind === 'timeout' || status === 408 || status === 504 || status === 524) return phrase('err.timeout', a);
  if (kind === 'connection') return phrase('err.connection', a);
  if (kind === 'length') return phrase('err.length', a);
  if (kind === 'quota') return phrase('err.quota', a);
  if (kind === 'auth') return phrase('err.auth', a);
  if (status >= 500) return phrase('err.server', a);
  if (status >= 400) return phrase('err.client', a);
  return phrase('err.other', a);
}

export function ensureMember(v: RunView, id: string, at: number): Member {
  let m = v.members[id];
  if (!m) {
    m = {
      id,
      name: id,
      parentId: null,
      model: '',
      status: 'idle',
      stepBack: false,
      capabilities: [],
      writablePaths: [],
      contacts: [],
      touchedFiles: [],
      pendingMail: 0,
      usage: emptyUsage(),
      cost: 0,
      savedCacheCost: 0,
      pricedUsageCount: 0,
      unpricedUsageCount: 0,
      unpricedCacheCount: 0,
      requests: 0,
      failedRequests: 0,
      retries: 0,
      tools: 0,
      toolErrors: 0,
      denials: 0,
      conflicts: 0,
      modelMs: 0,
      toolMs: 0,
      prevCached: 0,
      createdAt: at,
      lastAt: at,
      spans: [],
    };
    v.members[id] = m;
    v.order.push(id);
  }
  return m;
}

export const rootId = (v: RunView): string | undefined =>
  v.order.find(id => v.members[id]?.parentId === null) ?? v.order[0];

export interface ActorLabels {
  root: string;
  you: string;
  system: string;
}

export function displayName(
  v: RunView,
  id: string | undefined,
  labels: ActorLabels = { root: 'Lead', you: 'You', system: 'System' },
): string {
  if (!id) return '?';
  if (id === 'user' || id === 'you') return labels.you;
  if (id === 'system') return labels.system;
  if (id === rootId(v)) return labels.root;
  const m = v.members[id];
  return m ? m.name : id;
}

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
  v.budget.used += Math.max(0, u.totalTokens - cached) + Math.ceil(cached * 0.2);
}

export function reduce(v: RunView, e: RawEvent, prices: Prices = {}): void {
  syncPricingView(v, prices);
  const at = (e.timestamp && Date.parse(e.timestamp)) || Date.now();
  if (v.lastAt === 0) {
    v.startedAt = at;
    v.lastAt = at;
  } else {
    v.lastAt = Math.max(v.lastAt, at);
  }
  const relEnd = Math.max(0, at - v.startedAt);
  if (e.runId) v.runId = e.runId;

  const d = e.data ?? {};
  const id = e.minionId && e.minionId !== 'user' && e.minionId !== 'system' ? e.minionId : undefined;
  const m = id ? ensureMember(v, id, at) : undefined;
  if (m) {
    m.lastAt = at;
    if (e.model && !m.model) m.model = e.model;
  }

  const push = (
    kind: ItemKind,
    text: string,
    extra: Partial<Omit<ConvItem, 'seq' | 'at' | 'kind' | 'text'>> = {},
  ): ConvItem => {
    const item: ConvItem = { seq: v.seq++, at, kind, text, ...extra };
    v.items.push(item);
    if (v.items.length > 4000) v.items.splice(0, v.items.length - 4000);
    return item;
  };
  const findCallItem = (kind: ItemKind, callId: string | undefined): ConvItem | undefined => {
    if (!callId) return undefined;
    for (let i = v.items.length - 1; i >= 0; i--) {
      const it = v.items[i]!;
      if (it.kind === kind && it.callId === callId) return it;
    }
    return undefined;
  };
  const removeItem = (target: ConvItem): void => {
    const idx = v.items.lastIndexOf(target);
    if (idx >= 0) v.items.splice(idx, 1);
  };
  const latestNonEmptyLine = (text: string): string => {
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const t = lines[i]!.trim();
      if (t) return t.slice(0, 140);
    }
    return '';
  };
  const say = (kind: ItemKind, p: Phrase, extra: { from?: string; to?: string; subjectId?: string; detail?: string } = {}) =>
    push(kind, '', { ...extra, phrase: p });
  const recent = (k: string) => v.items.slice(-2).some(x => x.from === id && x.phrase?.k === k);

  switch (e.type) {
    case 'runtime.start': {
      const wasCompleted = v.status === 'completed' || d.continuedFromPhase === 'completed';
      if (wasCompleted) {
        v.round++;
        v.budget.used = 0;
        v.budget.warned = false;
        v.budget.exhausted = false;
        v.gate = undefined;
      } else if (v.items.length === 0) {
        v.startedAt = at;
        v.lastAt = at;
      }
      v.status = 'running';
      if (typeof d.resumedFrom === 'string') v.resumedFrom = d.resumedFrom;
      if (d.limits && typeof d.limits === 'object' && !Array.isArray(d.limits)) {
        const lim = d.limits as Record<string, unknown>;
        if (typeof lim.maxTokens === 'number') v.budget.max = lim.maxTokens;
        if (typeof lim.warnTokens === 'number') v.budget.warn = lim.warnTokens;
        v.limits = { ...v.limits, ...(lim as RunView['limits']) };
      }
      if (typeof d.goal === 'string' && d.goal.trim()) {
        const goal = d.goal.trim();
        v.goal = goal;
        const lastUser = [...v.items].reverse().find(it => it.kind === 'user');
        if (!lastUser || lastUser.text !== goal) {
          push('user', goal, { from: 'user', to: id });
        }
      }
      if (m && v.order.length === 1) m.parentId = null;
      break;
    }

    case 'minion.spawn': {
      if (!m) break;
      const parentId = typeof d.parentId === 'string' ? d.parentId : null;
      m.parentId = parentId;
      if (typeof d.spawnedBy === 'string') m.spawnedBy = d.spawnedBy;
      m.createdAt = at;
      if (typeof d.name === 'string' && d.name.trim()) m.name = d.name.trim();
      if (typeof d.model === 'string' && d.model.trim()) m.model = d.model.trim();
      const caps = parseCapabilityGrants(d.capabilities);
      if (caps.length) m.capabilities = caps;
      const wp = strList(d.writablePaths);
      if (wp.length) m.writablePaths = wp;
      const contacts = strList(d.contacts);
      if (contacts.length) m.contacts = contacts;
      if (typeof d.instructions === 'string') m.instructions = d.instructions;
      else if (typeof d.instructionsPreview === 'string' && !m.instructions) m.instructions = d.instructionsPreview;

      const waitFor = strList(d.waitFor);
      if (waitFor.length) {
        m.status = 'waiting';
        m.waitState = {
          waitingFor: waitFor,
          waitTargets: [...waitFor],
          waitReported: [],
          mode: d.waitMode === 'any' ? 'any' : 'all',
        };
        m.activity = phrase('act.waitN', { n: waitFor.length });
      } else if (d.start === 'standby') {
        m.status = 'idle';
        m.activity = phrase('act.rest');
      }

      if (!parentId && typeof d.initialMessage === 'string' && d.initialMessage.trim()) {
        const goal = d.initialMessage.trim();
        if (!v.goal) v.goal = goal;
        const lastUser = [...v.items].reverse().find(it => it.kind === 'user');
        if (!lastUser || lastUser.text !== goal) {
          push('user', goal, { from: 'user', to: id });
        }
      }
      if (v.status === 'idle') v.status = 'running';
      const by = typeof d.spawnedBy === 'string' ? d.spawnedBy : (parentId ?? id);
      say('sys', parentId
        ? phrase('evt.join', { '@who': id!, '@by': by!, model: m.model ? ` (${m.model})` : '' })
        : phrase('evt.rootStart', { '@who': id! }), { from: by, subjectId: id });
      break;
    }

    case 'minion.configure':
      say('sys', phrase('evt.configure', { fields: strList(d.fields).join(', ') || 'spec' }), {
        from: typeof d.actorId === 'string' ? d.actorId : undefined,
        subjectId: id,
      });
      break;

    case 'minion.wait': {
      if (!m) break;
      const pending = strList(d.pending);
      m.status = 'waiting';
      m.waitState = {
        waitingFor: pending,
        waitTargets: [...pending],
        waitReported: [],
        mode: d.mode === 'any' ? 'any' : 'all',
      };
      m.activity = phrase(m.id === rootId(v) ? 'act.helmWait' : 'act.waitN', { n: pending.length });
      break;
    }

    case 'wait.settled':
      if (m) {
        m.waitState = undefined;
        if (m.status === 'waiting') m.status = 'queued';
      }
      break;

    case 'minion.retire': {
      if (m) {
        m.status = 'retired';
        m.activity = undefined;
        m.waitState = undefined;
        delete v.activeWakes[m.id];
      }
      const actor = typeof d.actorId === 'string' ? d.actorId : undefined;
      say('sys', actor ? phrase('evt.leave', { '@by': actor, '@who': id ?? '?' }) : phrase('evt.leaveSelf', { '@who': id ?? '?' }), {
        from: actor,
        subjectId: id,
      });
      break;
    }

    case 'minion.wake':
      if (m) {
        m.status = 'running';
        m.stepBack = false;
        m.waitState = undefined;
        // The first mate gets a playful variant; `seed` keeps it stable for the whole wake.
        m.activity = m.id === rootId(v) ? phrase('act.busy', { seed: v.seq }) : phrase('act.think');
        v.activeWakes[m.id] = relEnd;
        v.peakConcurrent = Math.max(v.peakConcurrent, Object.keys(v.activeWakes).length);
      }
      break;

    case 'runner.yield':
      if (m && d.reason === 'stepped_back') {
        m.stepBack = true;
      }
      break;

    case 'minion.sleep':
      if (m) {
        const startMs = v.activeWakes[m.id] ?? Math.max(0, relEnd - (e.durationMs ?? 0));
        delete v.activeWakes[m.id];
        m.liveThink = undefined;
        m.spans.push({ kind: 'wake', startMs, endMs: relEnd, label: 'wake' });
        if (m.status !== 'failed' && m.status !== 'waiting' && m.status !== 'retired') {
          m.status = m.requests > 0 && m.id !== rootId(v) && !m.stepBack ? 'done' : 'idle';
          m.activity = m.stepBack ? phrase('act.helmIdle') : undefined;
        }
      }
      break;

    case 'minion.error':
      if (m) {
        m.status = 'failed';
        m.liveThink = undefined;
        m.lastError = str(d.error);
        m.activity = phrase('act.failed');
        delete v.activeWakes[m.id];
      }
      push('err', str(d.error), { from: id });
      break;

    case 'model.start': {
      if (!m) break;
      const reqId = typeof d.requestId === 'string' && d.requestId ? d.requestId : undefined;
      m.liveThink = undefined;
      if (m.status !== 'running') m.status = 'running';
      if (reqId && !findCallItem('think', reqId)) {
        push('think', '', { from: id, callId: reqId, status: 'running', startedAt: at });
      }
      break;
    }

    case 'model.delta': {
      if (!m) break;
      const reqId = typeof d.requestId === 'string' && d.requestId ? d.requestId : `${m.id}:live`;
      const deltaText = typeof d.delta === 'string' ? d.delta : '';
      if (!deltaText) break;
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
      }
      break;
    }

    case 'model.complete':
    case 'model.error': {
      if (!m) break;
      const dur = e.durationMs ?? 0;
      const startMs = Math.max(0, relEnd - dur);
      const failed = e.type === 'model.error';
      const reqId = typeof d.requestId === 'string' && d.requestId ? d.requestId : undefined;
      const finalReasoning = typeof d.reasoning === 'string' ? d.reasoning.trim() : '';
      m.liveThink = undefined;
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
      } else if (m.status === 'retry') {
        m.status = 'running';
      }
      if (e.usage) {
        applyUsage(v, m, e.usage, prices, e.model ?? m.model, failed);
        if (!failed && e.usage.outputTokens > 0 && dur > 0) {
          v.lastOutputRate = {
            output: e.usage.outputTokens,
            durationMs: dur,
            tps: e.usage.outputTokens / (dur / 1000),
          };
        }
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
      break;
    }

    case 'model.retry': {
      const info = phrase('evt.retry', {
        label: classifyError(d),
        attempt: str(d.attempt),
        max: str(d.maxRetries),
        wait: d.delayMs ? phrase('evt.retryWait', { sec: Math.round(Number(d.delayMs) / 1000) }) : '',
      });
      if (m) {
        m.retries++;
        m.status = 'retry';
        m.activity = info;
      }
      say('warn', info, { from: id, detail: str(d.error) });
      break;
    }

    case 'tool.start': {
      if (!m) break;
      const toolName = str(d.name);
      const summary = summarizeToolArgs(toolName, d);
      const callId = typeof d.toolCallId === 'string' && d.toolCallId ? d.toolCallId : undefined;
      m.liveThink = undefined;
      m.activity = friendlyActivity(toolName, summary);
      if (m.status !== 'running') m.status = 'running';
      if (callId && !findCallItem('act', callId)) {
        push('act', `${toolName}${summary ? ' ' + summary : ''}`, {
          from: id,
          callId,
          status: 'running',
          startedAt: at,
          toolName,
          toolTarget: summary || undefined,
          toolArgs: typeof d.arguments === 'string' ? d.arguments : undefined,
          detail: typeof d.arguments === 'string' ? d.arguments : undefined,
        });
      }
      break;
    }

    case 'tool.complete':
    case 'tool.error': {
      if (!m) break;
      const dur = e.durationMs ?? 0;
      const startMs = Math.max(0, relEnd - dur);
      const toolName = str(d.name);
      const summary = summarizeToolArgs(toolName, d);
      const failed = e.type === 'tool.error';
      const callId = typeof d.toolCallId === 'string' && d.toolCallId ? d.toolCallId : undefined;
      const argsText = typeof d.arguments === 'string' ? d.arguments : undefined;
      const resultPreview = typeof d.resultPreview === 'string' ? d.resultPreview : undefined;
      const exitCode = typeof d.exitCode === 'number' ? d.exitCode : undefined;
      m.tools++;
      m.toolMs += dur;
      v.toolMs += dur;
      m.spans.push({ kind: 'tool', startMs, endMs: relEnd, label: toolName, failed });

      const existingAct = findCallItem('act', callId);
      if (failed) {
        m.toolErrors++;
        const errMsg = str(d.error);
        if (existingAct) {
          existingAct.status = 'error';
          existingAct.durationMs = dur;
          existingAct.toolResult = errMsg;
          existingAct.at = at;
          if (argsText) { existingAct.toolArgs = argsText; existingAct.detail = argsText; }
        }
        const toolLabel = `${toolName}${summary ? ' ' + summary : ''}`;
        if (/writablePaths|outside writable|not permitted to write/i.test(errMsg)) {
          // An explicit workspace.denied event may already have been counted.
          if (!recent('evt.deniedTool') && !recent('evt.denied')) {
            m.denials++;
            say('err', phrase('evt.deniedTool', { tool: toolLabel, msg: errMsg }), { from: id });
          }
        } else if (/conflict|modified by|stale|re-read/i.test(errMsg)) {
          if (!recent('evt.conflictTool') && !recent('evt.conflict')) {
            m.conflicts++;
            say('warn', phrase('evt.conflictTool', { s: summary || toolName, msg: errMsg }), { from: id });
          }
        } else {
          say('warn', phrase('evt.toolFail', { tool: toolLabel, msg: errMsg.slice(0, 180) }), { from: id });
        }
      } else {
        m.activity = friendlyActivity(toolName, summary);
        if ((toolName === 'write' || toolName === 'edit' || toolName === 'workspace.write' || toolName === 'workspace.edit') && summary && !summary.includes(' ')) {
          const cleanPath = summary.split(':')[0]!;
          if (cleanPath && !m.touchedFiles.includes(cleanPath)) m.touchedFiles.push(cleanPath);
        }
        if ((toolName === 'spawn_team' || toolName === 'org.spawn_team') && /stepBack/.test(summary)) {
          m.stepBack = true;
        }
        if (existingAct) {
          existingAct.text = `${toolName}${summary ? ' ' + summary : ''}`;
          existingAct.status = 'done';
          existingAct.durationMs = dur;
          existingAct.toolName = toolName;
          existingAct.toolTarget = summary || existingAct.toolTarget;
          if (argsText) { existingAct.toolArgs = argsText; existingAct.detail = argsText; }
          if (resultPreview !== undefined) existingAct.toolResult = resultPreview;
          if (exitCode !== undefined) existingAct.exitCode = exitCode;
          existingAct.at = at;
        } else {
          push('act', `${toolName}${summary ? ' ' + summary : ''}`, {
            from: id,
            callId,
            status: 'done',
            startedAt: Math.max(v.startedAt, at - dur),
            durationMs: dur,
            toolName,
            toolTarget: summary || undefined,
            toolArgs: argsText,
            toolResult: resultPreview,
            exitCode,
            detail: argsText,
          });
        }
      }
      break;
    }

    case 'workspace.denied':
      if (m) m.denials++;
      say('err', phrase('evt.denied', { path: str(d.path), scopes: strList(d.writablePaths).join(', ') }), { from: id });
      break;

    case 'workspace.conflict':
      if (m) m.conflicts++;
      say('warn', phrase('evt.conflict', { path: str(d.path), '@by': str(d.lastWriter) }), { from: id });
      break;

    case 'capability.activated':
      if (m) {
        const names = new Set(strList(d.activated));
        for (const c of m.capabilities) {
          if (names.has(c.name)) c.deferred = false;
        }
      }
      say('sys', phrase('evt.capActivated', { names: strList(d.activated).join(', ') }), { from: id, subjectId: id });
      break;

    case 'user.notify':
      push('notify', str(d.message), { from: id });
      break;

    case 'mailbox.send': {
      const sender = e.minionId;
      const to = str(d.to) || undefined;
      if (sender === 'user') {
        const content = str(d.content).trim();
        if (content) {
          if (!v.goal) v.goal = content;
          const lastUser = [...v.items].reverse().find(it => it.kind === 'user');
          if (!lastUser || lastUser.text !== content || lastUser.to !== to) {
            push('user', content, { from: 'user', to });
          }
        }
        break;
      }
      if (sender === 'system') break;
      push('msg', str(d.content), { from: id, to });
      break;
    }

    case 'mailbox.dead_letter':
      say('warn', phrase('evt.deadLetter', { reason: str(d.reason) }), {
        from: typeof d.from === 'string' ? d.from : id,
        to: id,
      });
      break;

    case 'gate.set':
      if (d.cleared === true) {
        v.gate = undefined;
        say('sys', phrase('evt.gateCleared'), { from: id });
      } else {
        v.gate = {
          requiredFiles: strList(d.requiredFiles),
          forbiddenPatterns: strList(d.forbiddenPatterns),
          protectedPaths: strList(d.protectedPaths),
          command: typeof d.command === 'string' ? d.command : undefined,
          status: 'armed',
          failures: [],
          reworkCount: v.gate?.reworkCount ?? 0,
        };
        // Each part is its own phrase so the ` · `-joined list still translates (see `tr` '__join').
        const parts: Record<string, Phrase> = {};
        if (v.gate.command) parts.cmd = phrase('gate.cmd', { cmd: v.gate.command });
        if (v.gate.requiredFiles.length) parts.files = phrase('gate.files', { n: v.gate.requiredFiles.length });
        if (v.gate.protectedPaths.length) parts.protect = phrase('gate.protect', { paths: v.gate.protectedPaths.join(', ') });
        say('sys', phrase('evt.gateSet', { parts: phrase('__join', parts) }), { from: id });
      }
      break;

    case 'gate.passed':
      if (v.gate) {
        v.gate.status = 'passed';
        v.gate.failures = [];
      }
      say('sys', phrase('evt.gatePassed'), { from: id });
      break;

    case 'gate.rejected': {
      const failures = strList(d.failures);
      if (v.gate) {
        v.gate.status = 'rejected';
        v.gate.failures = failures;
        v.gate.reworkCount++;
      }
      say('err', phrase('evt.gateRejected', {
        n: str(d.count || failures.length),
        first: failures[0] ? `: ${failures[0]}` : '',
      }), { from: id, detail: failures.join('\n') });
      break;
    }

    case 'user.question': {
      v.status = 'waiting';
      const interrupted = strList(d.interrupted);
      if (m) {
        m.status = 'waiting';
        m.activity = phrase('act.askUser');
      }
      const qText = str(d.question);
      v.question = { actorId: id, text: qText, at, interrupted };
      push('ask', qText, { from: id });
      break;
    }

    case 'user.resume': {
      v.status = 'running';
      const prevAsker = v.question?.actorId ?? id;
      v.question = undefined;
      if (prevAsker && v.members[prevAsker]?.status === 'waiting') {
        v.members[prevAsker]!.status = 'queued';
        v.members[prevAsker]!.activity = undefined;
      }
      if (typeof d.answer === 'string' && d.answer.trim()) {
        const ans = d.answer.trim();
        const lastUser = [...v.items].reverse().find(it => it.kind === 'user');
        if (!lastUser || lastUser.text !== ans) {
          push('user', ans, { from: 'user', to: prevAsker });
        }
      }
      break;
    }

    case 'user.message': {
      const content = str(d.content);
      if (content) {
        v.deliveryActorId = id;
        v.deliveryOutput = content;
        push('deliver', content, { from: id });
      }
      break;
    }

    case 'runtime.complete':
      v.status = 'completed';
      v.question = undefined;
      v.deliveryActorId = id;
      v.deliveryOutput = str(d.output);
      for (const mm of Object.values(v.members)) {
        if (mm.status === 'running' || mm.status === 'queued') {
          mm.status = mm.requests > 0 ? 'done' : 'idle';
          mm.activity = undefined;
        }
      }
      if (m) m.status = 'done';
      if (!v.items.some(it => it.kind === 'deliver' && it.from === id && it.text === v.deliveryOutput)) {
        push('deliver', v.deliveryOutput, { from: id });
      }
      break;

    case 'runtime.stop':
      v.status = 'stopped';
      v.stopReason = str(d.reason);
      say('err', phrase('evt.stop', { reason: v.stopReason }));
      break;

    case 'runtime.deadlock': {
      v.deadlockWakeups = Number(d.wakeup ?? v.deadlockWakeups + 1);
      say('warn', phrase('evt.deadlock', { '@who': rootId(v) ?? '?', n: v.deadlockWakeups }));
      break;
    }

    case 'budget.warning':
      v.budget.warned = true;
      if (typeof d.warnTokens === 'number') v.budget.warn = d.warnTokens;
      if (typeof d.maxTokens === 'number') v.budget.max = d.maxTokens;
      if (typeof d.used === 'number') v.budget.used = d.used;
      say('warn', phrase('evt.budgetWarn', { used: str(d.used), max: str(d.maxTokens) }));
      break;

    case 'budget.tokens':
      if (typeof d.maxTokens === 'number') v.budget.max = d.maxTokens;
      if (typeof d.warnTokens === 'number') v.budget.warn = d.warnTokens;
      if (typeof d.used === 'number') v.budget.used = d.used;
      v.budget.exhausted = d.exhausted === true || (Boolean(v.budget.max && v.budget.max > 0) && v.budget.used >= v.budget.max!);
      break;

    case 'snapshot.created':
      if (typeof d.snapshotId === 'string' && !v.snapshots.includes(d.snapshotId)) {
        v.snapshots.push(d.snapshotId);
      }
      say('sys', phrase('evt.snapshot', { id: str(d.snapshotId) }), { from: id });
      break;

    case 'snapshot.restored':
      say('warn', phrase('evt.restore', { id: str(d.snapshotId) }), { from: id });
      break;
  }
}
