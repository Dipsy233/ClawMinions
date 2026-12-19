import { phrase, type MemberStatus, type RunView } from './view-model.js';
import { ensureMember, parseAttachments, parseCapabilityGrants, strList } from './reduce.js';
import { updateThroughputClock } from './throughput.js';

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

const STATUS_MAP: Record<string, MemberStatus> = {
  running: 'running',
  active: 'running',
  queued: 'queued',
  waiting: 'waiting',
  idle: 'idle',
  sleeping: 'idle',
  standby: 'idle',
  failed: 'failed',
  retired: 'retired',
};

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
    if (typeof state.budget.budgetTokens === 'number') v.budget.used = state.budget.budgetTokens;
    if (typeof state.budget.tokenWarned === 'boolean') v.budget.warned = state.budget.tokenWarned;
    if (typeof state.budget.tokensExhausted === 'boolean') v.budget.exhausted = state.budget.tokensExhausted;
  }

  if (typeof state.deadlockWakeups === 'number') v.deadlockWakeups = state.deadlockWakeups;

  const waitStates = isObj(state.waitStates) ? state.waitStates : {};
  const touchedMap = isObj(state.touchedByMinion) ? state.touchedByMinion : {};
  const pendingMap = isObj(state.pendingMessages) ? state.pendingMessages : {};
  const usageMap = isObj(state.usageByMinion) ? state.usageByMinion : {};

  const rawMinions = state.minions ?? state.members;
  const list = Array.isArray(rawMinions) ? rawMinions : isObj(rawMinions) ? Object.values(rawMinions) : [];

  for (const item of list) {
    if (!isObj(item) || typeof item.id !== 'string') continue;
    const m = ensureMember(v, item.id, v.lastAt);
    if (typeof item.name === 'string' && item.name.trim()) m.name = item.name.trim();
    if (item.id === rootId) m.parentId = null;
    else if (typeof item.parentId === 'string') m.parentId = item.parentId;
    if (typeof item.model === 'string' && item.model.trim()) m.model = item.model.trim();
    if (typeof item.brief === 'string' && item.brief.trim()) m.brief = item.brief.trim();
    if (typeof item.instructions === 'string') m.instructions = item.instructions;
    if (typeof item.note === 'string') m.note = item.note;
    if (typeof item.lastError === 'string') m.lastError = item.lastError;
    if (typeof item.standby === 'boolean') m.standby = item.standby;

    const caps = parseCapabilityGrants(item.capabilities);
    if (caps.length) m.capabilities = caps;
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

    const rawWait = waitStates[item.id];
    if (isObj(rawWait)) {
      const wf = strList(rawWait.waitingFor);
      const wt = strList(rawWait.waitTargets).length ? strList(rawWait.waitTargets) : [...wf];
      const settledTargets = wt.filter(t => !wf.includes(t));
      const reported = [...new Set([...strList(rawWait.waitReported), ...settledTargets])];
      m.waitState = wf.length
        ? {
            waitingFor: wf,
            waitTargets: wt,
            waitReported: reported,
            mode: rawWait.waitMode === 'any' ? 'any' : 'all',
          }
        : undefined;
    } else {
      m.waitState = undefined;
    }

    const mapped = typeof item.status === 'string' ? STATUS_MAP[item.status] : undefined;
    if (mapped && m.status !== 'retry') {
      if (mapped !== 'idle') m.standby = false;
      else if (item.status === 'standby' && m.requests === 0) m.standby = true;
      if (mapped === 'idle' && m.requests > 0 && item.id !== rootId && !m.stepBack) {
        m.status = 'done';
      } else {
        m.status = mapped;
      }
      if (mapped === 'queued') {
        m.activity = phrase('act.queued');
      }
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

  if (state.status === 'waiting' && typeof state.question === 'string') {
    v.status = 'waiting';
    const asker = typeof state.askingActor === 'string' ? state.askingActor : v.question?.actorId;
    v.question = {
      actorId: asker,
      text: state.question,
      at: v.question?.at ?? v.lastAt,
      interrupted: strList(state.interrupted),
    };
    if (!v.items.some(it => it.kind === 'ask' && it.text === state.question)) {
      v.items.push({ seq: v.seq++, at: v.lastAt, kind: 'ask', text: state.question, from: asker });
    }
  } else if (state.status === 'completed') {
    v.status = 'completed';
    const rawUserMsgs = Array.isArray(state.userMessages) ? state.userMessages : [];
    const lastUserMsg = rawUserMsgs.length ? rawUserMsgs[rawUserMsgs.length - 1] : undefined;
    const deliveryAttachments = isObj(lastUserMsg) ? parseAttachments(lastUserMsg.attachments) : [];
    if (typeof state.output === 'string' || deliveryAttachments.length) {
      const outputText = typeof state.output === 'string' ? state.output : '';
      if (outputText) v.deliveryOutput = outputText;
      const existingDeliver = [...v.items].reverse().find(it => it.kind === 'deliver' && it.text === outputText);
      if (!existingDeliver) {
        v.items.push({
          seq: v.seq++,
          at: v.lastAt,
          kind: 'deliver',
          text: outputText,
          from: isObj(lastUserMsg) && typeof lastUserMsg.from === 'string' ? lastUserMsg.from : rootId,
          ...(deliveryAttachments.length ? { attachments: deliveryAttachments } : {}),
        });
      } else if (deliveryAttachments.length && !existingDeliver.attachments?.length) {
        existingDeliver.attachments = deliveryAttachments;
      }
    }
  } else if (state.status === 'stopped') {
    v.status = 'stopped';
    if (typeof state.reason === 'string') v.stopReason = state.reason;
  }
  updateThroughputClock(v, 'state', v.lastAt, previousStatus, v.lastAt);
}
