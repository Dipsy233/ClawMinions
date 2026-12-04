import type { Prices, RawEvent, RawUsage } from './raw-event.js';
import {
  emptyUsage, type CapabilityGrantView, type ItemKind, type Member, type RunView,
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

export function friendlyActivity(toolName: string, summary: string): string {
  if (toolName === 'workspace.write' || toolName === 'workspace.edit') {
    return `✎ ${summary || '编辑文件'}`;
  }
  if (toolName === 'workspace.read' || toolName === 'workspace.list' || toolName === 'workspace.search') {
    return `⌕ ${summary || toolName.replace('workspace.', '')}`;
  }
  if (toolName === 'workspace.shell') {
    return `⚙ ${summary || 'shell'}`;
  }
  if (toolName === 'org.spawn_team' || toolName === 'org.spawn') {
    return `撒网 ${summary}`;
  }
  return summary ? `${toolName} ${summary}` : toolName;
}

function classifyErrorLabel(d: Record<string, unknown>): string {
  const kind = typeof d.kind === 'string' ? d.kind : '';
  const status = typeof d.status === 'number' ? d.status : Number(d.status) || 0;
  if (kind === 'rate_limit' || status === 429) return '风浪太大 (429 限流)';
  if (kind === 'stream_idle') return '信号断了 (流中断)';
  if (kind === 'timeout' || status === 408 || status === 524) return '等太久了 (超时)';
  if (kind === 'connection') return '失联了 (连接错误)';
  if (kind === 'length') return '话太长了 (分段重试)';
  if (kind === 'quota') return '钱袋空了 (额度不足，不重试)';
  if (kind === 'auth') return '船票不对 (密钥无效，不重试)';
  if (status >= 500) return `模型逃跑了 (HTTP ${status})`;
  if (status >= 400) return `漏水了 (HTTP ${status})`;
  return '浪有点大 (上游错误)';
}

/** Frontend-only flavour text for the first mate while it thinks; never sent to any model. */
const MATE_BUSY = ['钓鱼中', '捞蟹中', '给鱼缸换水', '撒网中', '补渔网', '看海图', '擦甲板', '数海星'];

export function ensureMember(v: RunView, id: string, at: number): Member {
  let m = v.members[id];
  if (!m) {
    m = {
      id,
      name: id,
      parentId: v.order.length === 0 ? null : null,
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

export function displayName(v: RunView, id: string | undefined, rootLabel = '大副', youLabel = '船长'): string {
  if (!id) return '?';
  if (id === 'user' || id === 'you') return youLabel;
  if (id === 'system') return '系统';
  const r = rootId(v);
  if (id === r) return rootLabel;
  const m = v.members[id];
  return m ? m.name : id;
}

function applyUsage(v: RunView, m: Member, u: RawUsage, prices: Prices, alias: string): void {
  const cached = Math.min(Math.max(0, u.cachedInputTokens ?? 0), u.inputTokens);
  const reasoning = Math.max(0, u.reasoningTokens ?? 0);
  m.usage.input += u.inputTokens;
  m.usage.output += u.outputTokens;
  m.usage.cached += cached;
  m.usage.reasoning += reasoning;
  m.usage.total += u.totalTokens;

  const p = prices[alias];
  if (p) {
    const inPrice = p.inputCostPerMillion ?? 0;
    const cachedPrice = p.cachedInputCostPerMillion ?? inPrice;
    const outPrice = p.outputCostPerMillion ?? 0;
    const cost = ((u.inputTokens - cached) * inPrice + cached * cachedPrice + u.outputTokens * outPrice) / 1_000_000;
    const saved = cached > 0 && inPrice > cachedPrice
      ? (cached * (inPrice - cachedPrice)) / 1_000_000
      : 0;
    m.cost += cost;
    m.savedCacheCost += saved;
    v.cost += cost;
    v.savedCacheCost += saved;
  }
  v.budget.used += Math.max(0, u.totalTokens - cached) + Math.ceil(cached * 0.2);
}

export function reduce(v: RunView, e: RawEvent, prices: Prices = {}): void {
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
    extra: { from?: string; to?: string; subjectId?: string; detail?: string } = {},
  ) => {
    v.items.push({ seq: v.seq++, at, kind, text, ...extra });
    if (v.items.length > 4000) v.items.splice(0, v.items.length - 4000);
  };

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
        m.activity = `等 ${waitFor.length} 人`;
      } else if (d.start === 'standby') {
        m.status = 'idle';
        m.activity = '休息中';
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
      push('sys', parentId ? 'spawn_child' : 'spawn_root', {
        from: typeof d.spawnedBy === 'string' ? d.spawnedBy : (parentId ?? id),
        subjectId: id,
      });
      break;
    }

    case 'minion.configure':
      push('sys', `调整设置 (${strList(d.fields).join(', ') || 'spec'})`, {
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
      m.activity = m.id === rootId(v) ? `掌舵 · 等 ${pending.length} 人` : `等 ${pending.length} 人`;
      break;
    }

    case 'wait.settled':
      if (m) {
        m.waitState = undefined;
        if (m.status === 'waiting') m.status = 'queued';
      }
      break;

    case 'minion.retire':
      if (m) {
        m.status = 'retired';
        m.activity = undefined;
        m.waitState = undefined;
        delete v.activeWakes[m.id];
      }
      push('sys', 'retired', {
        from: typeof d.actorId === 'string' ? d.actorId : undefined,
        subjectId: id,
      });
      break;

    case 'minion.wake':
      if (m) {
        m.status = 'running';
        m.stepBack = false;
        m.waitState = undefined;
        m.activity = m.id === rootId(v) ? MATE_BUSY[v.seq % MATE_BUSY.length] : '思考中…';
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
        m.spans.push({ kind: 'wake', startMs, endMs: relEnd, label: 'wake' });
        if (m.status !== 'failed' && m.status !== 'waiting' && m.status !== 'retired') {
          m.status = m.requests > 0 && m.id !== rootId(v) && !m.stepBack ? 'done' : 'idle';
          m.activity = m.stepBack ? '掌舵 · 0 tok' : undefined;
        }
      }
      break;

    case 'minion.error':
      if (m) {
        m.status = 'failed';
        m.lastError = str(d.error);
        m.activity = '搁浅了';
        delete v.activeWakes[m.id];
      }
      push('err', str(d.error), { from: id });
      break;

    case 'model.complete':
    case 'model.error': {
      if (!m) break;
      const dur = e.durationMs ?? 0;
      const startMs = Math.max(0, relEnd - dur);
      const failed = e.type === 'model.error';
      m.requests++;
      m.modelMs += dur;
      v.modelMs += dur;
      if (failed) {
        m.failedRequests++;
        const kindTag = d.kind ? `[${classifyErrorLabel(d)}] ` : '';
        m.lastError = `${kindTag}${str(d.error)}`;
        if (d.kind === 'quota' || d.kind === 'auth') {
          push('err', `${classifyErrorLabel(d)}：${str(d.error).slice(0, 180)}`, { from: id });
        }
      } else if (m.status === 'retry') {
        m.status = 'running';
      }
      if (e.usage) {
        applyUsage(v, m, e.usage, prices, e.model ?? m.model);
        const cached = e.usage.cachedInputTokens ?? 0;
        const step = Number(d.step ?? m.requests);
        if (!failed && m.prevCached >= 1000 && cached < m.prevCached * 0.8) {
          v.cacheDrops.push({ minionId: m.id, step, prevCached: m.prevCached, currCached: cached });
        }
        if (!failed && cached > 0) m.prevCached = cached;
        v.bottlenecks.push({
          minionId: m.id,
          step,
          durationMs: dur,
          tokens: e.usage.totalTokens,
          cached,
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
      const kindLabel = classifyErrorLabel(d);
      const waitSec = d.delayMs ? ` · ${Math.round(Number(d.delayMs) / 1000)}s 后重试` : '';
      const info = `${kindLabel} (${str(d.attempt)}/${str(d.maxRetries)})${waitSec}`;
      if (m) {
        m.retries++;
        m.status = 'retry';
        m.activity = info;
      }
      push('warn', info, { from: id, detail: str(d.error) });
      break;
    }

    case 'tool.start': {
      if (!m) break;
      const toolName = str(d.name);
      const summary = summarizeToolArgs(toolName, d);
      m.activity = friendlyActivity(toolName, summary);
      if (m.status !== 'running') m.status = 'running';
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
      m.tools++;
      m.toolMs += dur;
      v.toolMs += dur;
      m.spans.push({ kind: 'tool', startMs, endMs: relEnd, label: toolName, failed });

      if (failed) {
        m.toolErrors++;
        const errMsg = str(d.error);
        if (/writablePaths|outside writable|not permitted to write/i.test(errMsg)) {
          // If backend already emitted explicit workspace.denied, avoid double-counting
          if (!v.items.slice(-2).some(x => x.kind === 'err' && x.from === id && x.text.startsWith('写入越界'))) {
            m.denials++;
            push('err', `写入越界 (${toolName}${summary ? ' ' + summary : ''})：${errMsg}`, { from: id });
          }
        } else if (/conflict|modified by|stale|re-read/i.test(errMsg)) {
          if (!v.items.slice(-2).some(x => x.kind === 'warn' && x.from === id && x.text.startsWith('并发写冲突'))) {
            m.conflicts++;
            push('warn', `并发写冲突 (${summary || toolName})：${errMsg}`, { from: id });
          }
        } else {
          push('warn', `${toolName}${summary ? ' ' + summary : ''} 失败：${errMsg.slice(0, 180)}`, { from: id });
        }
      } else {
        m.activity = friendlyActivity(toolName, summary);
        if ((toolName === 'workspace.write' || toolName === 'workspace.edit') && summary && !summary.includes(' ')) {
          const cleanPath = summary.split(':')[0]!;
          if (cleanPath && !m.touchedFiles.includes(cleanPath)) m.touchedFiles.push(cleanPath);
        }
        if (toolName === 'org.spawn_team' && /stepBack/.test(summary)) {
          m.stepBack = true;
        }
        push('act', `${toolName}${summary ? ' ' + summary : ''}`, {
          from: id,
          detail: typeof d.arguments === 'string' ? d.arguments : undefined,
        });
      }
      break;
    }

    case 'workspace.denied':
      if (m) m.denials++;
      push('err', `写入越界：${str(d.path)} 不在可写范围 [${strList(d.writablePaths).join(', ')}] 内`, { from: id });
      break;

    case 'workspace.conflict':
      if (m) m.conflicts++;
      push('warn', `并发写冲突：${str(d.path)} 已被 ${displayName(v, str(d.lastWriter))} 改过，重新读取`, { from: id });
      break;

    case 'capability.activated':
      if (m) {
        const names = new Set(strList(d.activated));
        for (const c of m.capabilities) {
          if (names.has(c.name)) c.deferred = false;
        }
      }
      push('sys', `启用能力包：${strList(d.activated).join(', ')}`, { from: id, subjectId: id });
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
      push('warn', `消息退回 (${str(d.reason)})`, {
        from: typeof d.from === 'string' ? d.from : id,
        to: id,
      });
      break;

    case 'gate.set':
      if (d.cleared === true) {
        v.gate = undefined;
        push('sys', '验货标准已撤销', { from: id });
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
        const parts: string[] = [];
        if (v.gate.command) parts.push(`cmd: ${v.gate.command}`);
        if (v.gate.requiredFiles.length) parts.push(`必须有 ${v.gate.requiredFiles.length} 个文件`);
        if (v.gate.protectedPaths.length) parts.push(`不许动: ${v.gate.protectedPaths.join(', ')}`);
        push('sys', `验货标准 · ${parts.join(' · ')}`, { from: id });
      }
      break;

    case 'gate.passed':
      if (v.gate) {
        v.gate.status = 'passed';
        v.gate.failures = [];
      }
      push('sys', '✓ 验货通过', { from: id });
      break;

    case 'gate.rejected': {
      const failures = strList(d.failures);
      if (v.gate) {
        v.gate.status = 'rejected';
        v.gate.failures = failures;
        v.gate.reworkCount++;
      }
      push('err', `验货没过，返工 (${str(d.count || failures.length)} 项)${failures[0] ? '：' + failures[0] : ''}`, {
        from: id,
        detail: failures.join('\n'),
      });
      break;
    }

    case 'user.question': {
      v.status = 'waiting';
      const interrupted = strList(d.interrupted);
      if (m) {
        m.status = 'waiting';
        m.activity = '请示船长';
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
      push('deliver', v.deliveryOutput, { from: id });
      break;

    case 'runtime.stop':
      v.status = 'stopped';
      v.stopReason = str(d.reason);
      push('err', `搁浅了：${v.stopReason}`);
      break;

    case 'runtime.deadlock':
      v.deadlockWakeups = Number(d.wakeup ?? v.deadlockWakeups + 1);
      push('warn', `没风了，大家都停下，叫醒大副划桨 #${String(v.deadlockWakeups)}`);
      break;

    case 'budget.warning':
      v.budget.warned = true;
      v.budget.warn = Number(d.warnTokens) || v.budget.warn;
      v.budget.max = Number(d.maxTokens) || v.budget.max;
      if (Number(d.used)) v.budget.used = Number(d.used);
      push('warn', `预算快用完了 (${str(d.used)}/${str(d.maxTokens)})，已提醒收尾`);
      break;

    case 'budget.tokens':
      v.budget.max = Number(d.maxTokens) || v.budget.max;
      if (typeof d.warnTokens === 'number') v.budget.warn = d.warnTokens;
      if (typeof d.used === 'number') v.budget.used = d.used;
      if (d.exhausted === true || (v.budget.max && v.budget.used >= v.budget.max)) {
        v.budget.exhausted = true;
      }
      break;

    case 'snapshot.created':
      if (typeof d.snapshotId === 'string' && !v.snapshots.includes(d.snapshotId)) {
        v.snapshots.push(d.snapshotId);
      }
      push('sys', `抛锚点 ${str(d.snapshotId)}`, { from: id });
      break;

    case 'snapshot.restored':
      push('warn', `退回抛锚点 ${str(d.snapshotId)}`, { from: id });
      break;
  }
}
