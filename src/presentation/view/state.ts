import { phrase, type ConvItem, type RunView } from './view-model.js';
import { applyBudgetTotal, applyMemberState, attachmentBody, ensureMember, parseAttachments, parseCapabilityGrants, sameAttachments, strList, waitProgress } from './reduce.js';
import { appendItem, backfillAttachments, CONVERSATION_WINDOW } from './reduce-context.js';
import { updateThroughputClock } from './throughput.js';

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

export function hydrateFromState(v: RunView, state: unknown): void {
  if (!isObj(state)) return;
  const previousStatus = v.status;

  if (v.lastAt === 0) {
    const now = Date.now();
    v.startedAt = now;
    v.lastAt = now;
  }

  if (typeof state.runId === 'string' && !v.runId) v.runId = state.runId;
  const rootId = typeof state.rootId === 'string' ? state.rootId : undefined;

  if (isObj(state.limits)) {
    const lim = state.limits;
    v.limits = {
      ...(typeof lim.maxMinions === 'number' ? { maxMinions: lim.maxMinions } : {}),
      ...(typeof lim.maxConcurrent === 'number' ? { maxConcurrent: lim.maxConcurrent } : {}),
      ...(typeof lim.maxTurns === 'number' ? { maxTurns: lim.maxTurns } : {}),
      ...(typeof lim.maxTokens === 'number' ? { maxTokens: lim.maxTokens } : {}),
      ...(typeof lim.warnTokens === 'number' ? { warnTokens: lim.warnTokens } : {}),
      ...(typeof lim.maxDeadlockWakeups === 'number' ? { maxDeadlockWakeups: lim.maxDeadlockWakeups } : {}),
    };
    if (typeof lim.maxTokens === 'number') v.budget.max = lim.maxTokens;
    if (typeof lim.warnTokens === 'number') v.budget.warn = lim.warnTokens;
  }

  if (isObj(state.budget)) {
    applyBudgetTotal(v, state.budget.budgetTokens);
    if (typeof state.budget.tokenWarned === 'boolean') v.budget.warned = state.budget.tokenWarned;
    if (typeof state.budget.tokensExhausted === 'boolean') v.budget.exhausted = state.budget.tokensExhausted;
  }

  if (typeof state.deadlockWakeups === 'number') v.deadlockWakeups = state.deadlockWakeups;

  const waitStates = isObj(state.waitStates) ? state.waitStates : undefined;
  const touchedMap = isObj(state.touchedByMinion) ? state.touchedByMinion : {};
  const pendingMap = isObj(state.pendingMessages) ? state.pendingMessages : {};
  const usageMap = isObj(state.usageByMinion) ? state.usageByMinion : {};

  const rawMinions = state.minions ?? state.members;
  const list = Array.isArray(rawMinions) ? rawMinions : isObj(rawMinions) ? Object.values(rawMinions) : [];

  for (const item of list) {
    if (!isObj(item) || typeof item.id !== 'string') continue;
    const m = ensureMember(v, item.id, v.lastAt);
    if (typeof item.name === 'string' && item.name.trim()) m.name = item.name.trim();
    if (item.id === rootId) {
      v.rootId = item.id;
      m.parentId = null;
    } else if (typeof item.parentId === 'string') m.parentId = item.parentId;
    if (typeof item.model === 'string' && item.model.trim()) m.model = item.model.trim();
    if (typeof item.brief === 'string' && item.brief.trim()) m.brief = item.brief.trim();
    if (typeof item.instructions === 'string') m.instructions = item.instructions;
    if (typeof item.note === 'string') m.note = item.note;
    if (typeof item.lastError === 'string') m.lastError = item.lastError;
    if (typeof item.standby === 'boolean') m.standby = item.standby;

    if (Array.isArray(item.capabilities)) m.capabilities = parseCapabilityGrants(item.capabilities);
    if (item.writablePaths !== undefined) m.writablePaths = strList(item.writablePaths);
    if (item.contacts !== undefined) m.contacts = strList(item.contacts);

    const touched = strList(touchedMap[item.id]);
    if (touched.length) {
      for (const f of touched) if (!m.touchedFiles.includes(f)) m.touchedFiles.push(f);
    }

    if (typeof pendingMap[item.id] === 'number') {
      m.pendingMail = pendingMap[item.id] as number;
    }

    const u = usageMap[item.id];
    if (isObj(u) && m.usage.total === 0 && typeof u.totalTokens === 'number' && u.totalTokens > 0) {
      m.usage = {
        input: Number(u.inputTokens ?? 0),
        output: Number(u.outputTokens ?? 0),
        cached: Number(u.cachedInputTokens ?? 0),
        cacheWrite: Number(u.cacheWriteInputTokens ?? 0),
        reasoning: Number(u.reasoningTokens ?? 0),
        total: Number(u.totalTokens ?? 0),
        lastInput: 0,
        lastCached: 0,
        cacheReported: u.cachedInputTokens !== undefined || u.cacheWriteInputTokens !== undefined,
      };
    }

    // Mail can remain queued on a paused actor. Only the runtime decides status.
    applyMemberState(m, item);
    const rawWait = waitStates?.[item.id];
    if (isObj(rawWait)) {
      const pending = strList(rawWait.waitingFor);
      m.waitState = pending.length
        ? waitProgress(pending, strList(rawWait.waitTargets), rawWait.waitMode)
        : undefined;
      if (m.status === 'waiting' && pending.length) m.activity = phrase('act.waitN', { n: pending.length });
    } else if (waitStates) {
      m.waitState = undefined;
    }

    if (item.id === rootId && !v.goal && typeof item.initialMessage === 'string') {
      v.goal = item.initialMessage;
    }
  }

  if (!v.goal && typeof state.goal === 'string' && state.goal.trim()) {
    v.goal = state.goal.trim();
  }

  if (isObj(state.acceptanceGate)) {
    const g = state.acceptanceGate;
    v.gate = {
      requiredFiles: strList(g.requiredFiles),
      forbiddenPatterns: strList(g.forbiddenPatterns),
      protectedPaths: strList(g.protectedPaths),
      command: typeof g.command === 'string' ? g.command : undefined,
      status: v.gate?.status ?? 'armed',
      failures: v.gate?.failures ?? [],
      reworkCount: v.gate?.reworkCount ?? 0,
    };
  }

  if (Array.isArray(state.userMessages) && state.userMessages.length) {
    // Snapshots cover the current round only, while the event history spans rounds.
    const byId = new Map<string, ConvItem>();
    const filled = new Map<number, ConvItem>();
    const legacy = new Map<string, ConvItem[]>();
    for (const item of v.items) {
      if (item.kind !== 'msg' || item.to !== 'user') continue;
      if (item.messageId) byId.set(item.messageId, item);
      else {
        const key = JSON.stringify([item.from, item.text]);
        const matches = legacy.get(key) ?? [];
        matches.push(item);
        legacy.set(key, matches);
      }
    }
    // Either the event log or the view may start mid-round. Only missing replies
    // after the last overlap are new; earlier matches can still gain attachments.
    const messages: unknown[] = state.userMessages.slice(-CONVERSATION_WINDOW);
    const lastKnown = messages.findLastIndex(msg => isObj(msg) && typeof msg.id === 'string' && byId.has(msg.id));
    for (const [index, message] of messages.entries()) {
      if (!isObj(message)) continue;
      const from = typeof message.from === 'string' ? message.from : undefined;
      const attachments = parseAttachments(message.attachments);
      const text = attachmentBody(typeof message.content === 'string' ? message.content : '', attachments);
      if (!text && !attachments.length) continue;
      const messageId = typeof message.id === 'string' ? message.id : undefined;
      let item = messageId ? byId.get(messageId) : undefined;
      if (!item) {
        const candidates = legacy.get(JSON.stringify([from, text]));
        const match = candidates?.findIndex(it => !attachments.length || !it.attachments?.length || sameAttachments(it.attachments, attachments));
        if (candidates && match !== undefined && match >= 0) item = candidates.splice(match, 1)[0];
      }
      if (!item) {
        if (index <= lastKnown) continue;
        const time = typeof message.timestamp === 'string' ? Date.parse(message.timestamp) : NaN;
        item = { seq: v.seq++, at: Number.isFinite(time) ? time : v.lastAt, kind: 'msg', to: 'user', from, text };
        if (attachments.length) item.attachments = attachments;
        appendItem(v, item);
      } else {
        item = backfillAttachments(v, item, attachments, filled);
      }
      if (messageId) {
        item.messageId = messageId;
        byId.set(messageId, item);
      }
    }
    if (filled.size) v.items = v.items.map(item => filled.get(item.seq) ?? item);
  }
  if (state.status === 'waiting' && typeof state.question === 'string') {
    v.status = 'waiting';
    const sameQuestion = v.question?.text === state.question;
    const actorIds = strList(state.askingActors ?? (sameQuestion ? v.question?.actorIds : undefined));
    const asker = typeof state.askingActor === 'string' ? state.askingActor : actorIds[0] ?? (sameQuestion ? v.question?.actorId : undefined);
    if (asker && !actorIds.includes(asker)) actorIds.unshift(asker);
    v.question = {
      actorId: asker,
      actorIds,
      text: state.question,
      at: sameQuestion && v.question ? v.question.at : v.lastAt,
      interrupted: strList(state.interrupted ?? (sameQuestion ? v.question?.interrupted : undefined)),
    };
    // A multi-asker snapshot merges questions already shown as separate chat items.
    if (!sameQuestion && !v.items.some(it => it.kind === 'ask' && it.text === state.question)) {
      appendItem(v, { seq: v.seq++, at: v.lastAt, kind: 'ask', text: state.question, from: asker });
    }
  } else if (state.status === 'waiting') {
    // LAN snapshots omit the text. Block normal sends even before the question event arrives.
    v.status = 'waiting';
    if (v.question && Array.isArray(state.askingActors)) {
      v.question.actorIds = strList(state.askingActors);
      v.question.actorId = v.question.actorIds[0] ?? v.question.actorId;
    }
  } else if (state.status === 'running' || state.status === 'completed' || state.status === 'stopped') {
    v.status = state.status;
    v.question = undefined;
    if (state.status !== 'stopped') v.stopReason = undefined;
    else if (typeof state.reason === 'string') v.stopReason = state.reason;
  }
  updateThroughputClock(v, 'state', v.lastAt, previousStatus, v.lastAt);
}
