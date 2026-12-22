import { phrase, type Phrase, type RunView } from './view-model.js';
import type { ReduceContext } from './reduce-context.js';
import { classifyError, friendlyActivity, parseAttachments, parseCapabilityGrants, rootId, sameAttachments, str, strList, summarizeToolArgs } from './reduce-utils.js';

export function handleRuntimeStart(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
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
  const startAttachments = parseAttachments(d.attachments);
  if ((typeof d.goal === 'string' && d.goal.trim()) || startAttachments.length) {
    const goal = typeof d.goal === 'string' ? d.goal.trim() : '';
    if (goal) v.goal = goal;
    const lastUser = [...v.items].reverse().find(it => it.kind === 'user');
    if (!lastUser || lastUser.text !== goal || !sameAttachments(lastUser.attachments, startAttachments)) {
      push('user', goal, {
        from: 'user',
        to: id,
        ...(startAttachments.length ? { attachments: startAttachments } : {}),
      });
    }
  }
  if (m && v.order.length === 1) m.parentId = null;
}

export function handleMinionSpawn(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
if (!m) return;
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
  else if (!parentId && !m.contacts.includes('user')) m.contacts = ['user'];
  if (typeof d.brief === 'string' && d.brief.trim()) m.brief = d.brief.trim();
  else if (typeof d.briefPreview === 'string' && d.briefPreview.trim() && !m.brief) m.brief = d.briefPreview.trim();
  const original = d.initialInstructions ?? d.instructions;
  if (typeof original === 'string') {
    m.initialInstructions ??= original;
    m.instructions = original;
  } else if (typeof d.instructionsPreview === 'string' && !m.instructions) m.instructions = d.instructionsPreview;

  const waitFor = strList(d.waitFor);
  if (waitFor.length) {
    m.standby = false;
    m.status = 'waiting';
    m.waitState = {
      waitingFor: waitFor,
      waitTargets: [...waitFor],
      waitReported: [],
      mode: d.waitMode === 'any' ? 'any' : 'all',
    };
    m.activity = phrase('act.waitN', { n: waitFor.length });
  } else if (d.start === 'standby') {
    m.standby = true;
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
}

export function handleMinionConfigure(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  if (m) {
    if (typeof d.name === 'string' && d.name.trim()) m.name = d.name.trim();
    if (typeof d.model === 'string' && d.model.trim()) m.model = d.model.trim();
    if (typeof d.brief === 'string') m.brief = d.brief.trim() || undefined;
    else if (typeof d.briefPreview === 'string') m.brief = d.briefPreview.trim() || undefined;
    if (typeof d.instructions === 'string') m.instructions = d.instructions;
    else if (typeof d.instructionsPreview === 'string') m.instructions = d.instructionsPreview;
    if (Array.isArray(d.capabilities)) m.capabilities = parseCapabilityGrants(d.capabilities);
    if (Array.isArray(d.writablePaths)) m.writablePaths = strList(d.writablePaths);
    if (Array.isArray(d.contacts)) m.contacts = strList(d.contacts);
    if (Array.isArray(d.waitFor)) {
      const waitFor = strList(d.waitFor);
      if (waitFor.length) {
        m.standby = false;
        m.status = 'waiting';
        m.waitState = {
          waitingFor: waitFor,
          waitTargets: [...waitFor],
          waitReported: [],
          mode: d.waitMode === 'any' ? 'any' : 'all',
        };
        m.activity = phrase(m.id === rootId(v) ? 'act.helmWait' : 'act.waitN', { n: waitFor.length });
      } else {
        m.waitState = undefined;
        if (m.status === 'waiting') m.status = m.pendingMail > 0 ? 'queued' : 'idle';
      }
    } else if ((d.waitMode === 'any' || d.waitMode === 'all') && m.waitState) {
      m.waitState.mode = d.waitMode;
    }
  }
  say('sys', phrase('evt.configure', { fields: strList(d.fields).join(', ') || 'spec' }), {
    from: typeof d.actorId === 'string' ? d.actorId : undefined,
    subjectId: id,
  });
}

export function handleMinionWait(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
if (!m) return;
  const pending = strList(d.pending);
  const targets = strList(d.targets);
  const reported = strList(d.reported);
  m.standby = false;
  m.status = 'waiting';
  m.waitState = {
    waitingFor: pending,
    waitTargets: targets.length ? targets : (m.waitState?.waitTargets.length ? m.waitState.waitTargets : [...pending]),
    waitReported: reported.length ? reported : (m.waitState?.waitReported ?? []),
    mode: d.mode === 'any' ? 'any' : 'all',
  };
  m.activity = phrase(m.id === rootId(v) ? 'act.helmWait' : 'act.waitN', { n: pending.length });
}

export function handleWaitSettled(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
if (m) {
    m.waitState = undefined;
    if (m.status === 'waiting') m.status = 'queued';
  }
}

export function handleMinionRetire(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  if (m) {
    m.status = 'retired';
    m.standby = false;
    m.activity = undefined;
    m.queuePosition = undefined;
    m.liveThink = undefined;
    m.liveText = undefined;
    m.liveTool = undefined;
    m.waitState = undefined;
    delete v.activeWakes[m.id];
  }
  if (id) {
    for (const waiter of Object.values(v.members)) {
      const ws = waiter.waitState;
      if (!ws || !ws.waitingFor.includes(id)) continue;
      ws.waitingFor = ws.waitingFor.filter(x => x !== id);
      if (!ws.waitReported.includes(id)) ws.waitReported = [...ws.waitReported, id];
      if (ws.waitingFor.length > 0 && ws.mode !== 'any') {
        waiter.activity = phrase(waiter.id === rootId(v) ? 'act.helmWait' : 'act.waitN', { n: ws.waitingFor.length });
      }
    }
  }
  const actor = typeof d.actorId === 'string' ? d.actorId : undefined;
  say('sys', actor ? phrase('evt.leave', { '@by': actor, '@who': id ?? '?' }) : phrase('evt.leaveSelf', { '@who': id ?? '?' }), {
    from: actor,
    subjectId: id,
  });
}

export function handleMinionWake(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  if (m) {
    m.status = 'running';
    m.pendingMail = 0;
    m.standby = false;
    m.stepBack = false;
    m.waitState = undefined;
    // The first mate gets a playful variant; `seed` keeps it stable for the whole wake.
    m.activity = m.id === rootId(v) ? phrase('act.busy', { seed: v.seq }) : phrase('act.think');
    v.activeWakes[m.id] = relEnd;
    const awakeCount = Object.keys(v.activeWakes).length;
    v.peakActiveMinions = Math.max(v.peakActiveMinions, awakeCount);
    if (v.peakInflightRequests === 0) {
      v.peakConcurrent = Math.max(v.peakConcurrent, v.peakActiveMinions);
    }
  }
}

export function handleRunnerYield(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
if (m && d.reason === 'stepped_back') {
    m.stepBack = true;
  }
}

export function handleMinionSleep(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  // Only the sleep event closes a wake; abnormal endings use minion.wake.end. Accept legacy sleep records without metadata.
  if (d.normal === false || (d.wakeId !== undefined && (typeof d.wakeId !== 'number' || !Number.isInteger(d.wakeId)))) return;
  if (m) {
    const startMs = v.activeWakes[m.id] ?? Math.max(0, relEnd - (e.durationMs ?? 0));
    delete v.activeWakes[m.id];
    m.queuePosition = undefined;
    m.liveThink = undefined;
    m.liveText = undefined;
    m.liveTool = undefined;
    m.spans.push({ kind: 'wake', startMs, endMs: relEnd, label: d.wakeId === undefined ? 'wake' : `wake ${d.wakeId} sleep` });
    if (m.status !== 'failed' && m.status !== 'waiting' && m.status !== 'retired') {
      m.status = m.requests > 0 && m.id !== rootId(v) && !m.stepBack ? 'done' : 'idle';
      m.activity = m.stepBack ? phrase('act.helmIdle') : undefined;
    }
    if (m.status === 'idle' || m.status === 'done') {
      for (const waiter of Object.values(v.members)) {
        const ws = waiter.waitState;
        if (!ws || !ws.waitingFor.includes(m.id)) continue;
        ws.waitingFor = ws.waitingFor.filter(x => x !== m.id);
        if (!ws.waitReported.includes(m.id)) ws.waitReported = [...ws.waitReported, m.id];
        if (ws.waitingFor.length > 0 && ws.mode !== 'any') {
          waiter.activity = phrase(waiter.id === rootId(v) ? 'act.helmWait' : 'act.waitN', { n: ws.waitingFor.length });
        }
      }
    }
  }
}

export function handleMinionStopped(ctx: ReduceContext): void {
  const { v, d, id, m, push } = ctx;
  const reason = typeof d.reason === 'string' && d.reason.trim() ? d.reason.trim() : '';
  if (m) {
    m.status = 'idle';
    m.queuePosition = undefined;
    m.liveThink = undefined;
    m.liveText = undefined;
    m.liveTool = undefined;
    m.activity = undefined;
    m.waitState = undefined;
    delete v.activeWakes[m.id];
    for (const [key, ownerId] of Object.entries(v.activeRequests)) {
      if (ownerId === m.id || key === m.id || key.startsWith(`${m.id}:`)) {
        delete v.activeRequests[key];
      }
    }
    for (let i = v.items.length - 1; i >= 0; i--) {
      const it = v.items[i]!;
      if (it.from === m.id && it.status === 'running' && (it.kind === 'act' || it.kind === 'think')) {
        it.status = 'done';
      }
    }
  }
  const label = m?.name || id || '?';
  push('sys', reason ? `已手动停止 ${label}：${reason}` : `已手动停止 ${label}`, {
    from: id,
    subjectId: id,
    ...(reason ? { detail: reason } : {}),
  });
}

export function handleMinionWakeEnd(ctx: ReduceContext): void {
  const { v, e, d, m, relEnd } = ctx;
  if (!m || d.normal !== false || typeof d.wakeId !== 'number' || !Number.isInteger(d.wakeId)) return;
  const durationMs = typeof e.durationMs === 'number' ? Math.max(0, e.durationMs) : 0;
  const reason = typeof d.reason === 'string' ? d.reason : 'ended';
  const startMs = v.activeWakes[m.id] ?? Math.max(0, relEnd - durationMs);
  delete v.activeWakes[m.id];
  m.queuePosition = undefined;
  m.liveThink = undefined;
  m.liveText = undefined;
  m.liveTool = undefined;
  m.spans.push({ kind: 'wake', startMs, endMs: relEnd, label: `wake ${d.wakeId} ${reason}`, failed: true });
  if (reason === 'failed') {
    m.status = 'failed';
    m.activity = phrase('act.failed');
  } else if (m.status === 'running') {
    m.status = 'idle';
    m.activity = undefined;
  }
}

export function handleMinionError(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  if (m) {
    m.status = 'failed';
    m.queuePosition = undefined;
    m.liveThink = undefined;
    m.liveText = undefined;
    m.liveTool = undefined;
    m.lastError = str(d.error);
    m.activity = phrase('act.failed');
    delete v.activeWakes[m.id];
  }
  push('err', str(d.error), { from: id });
}

export function handleUserQuestion(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  v.status = 'waiting';
  const interrupted = strList(d.interrupted);
  if (m) {
    m.status = 'waiting';
    m.activity = phrase('act.askUser');
  }
  const singleQuestion = str(d.question);
  const mergedQuestion = typeof d.mergedQuestion === 'string' && d.mergedQuestion.trim()
    ? d.mergedQuestion.trim()
    : singleQuestion;
  v.question = { actorId: v.question?.actorId ?? id, text: mergedQuestion, at, interrupted };
  push('ask', singleQuestion || mergedQuestion, { from: id });
}

export function handleUserResume(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
v.status = 'running';
  const prevAsker = v.question?.actorId ?? id;
  v.question = undefined;
  if (prevAsker && v.members[prevAsker]?.status === 'waiting') {
    v.members[prevAsker]!.status = 'queued';
    v.members[prevAsker]!.activity = undefined;
  }
  const resumeAttachments = parseAttachments(d.attachments);
  if ((typeof d.answer === 'string' && d.answer.trim()) || resumeAttachments.length) {
    const ans = typeof d.answer === 'string' ? d.answer.trim() : '';
    const lastUser = [...v.items].reverse().find(it => it.kind === 'user');
    if (!lastUser || lastUser.text !== ans) {
      push('user', ans, {
        from: 'user',
        to: prevAsker,
        ...(resumeAttachments.length ? { attachments: resumeAttachments } : {}),
      });
    } else if (resumeAttachments.length && !lastUser.attachments?.length) {
      lastUser.attachments = resumeAttachments;
    }
  }
}

export function handleUserMessage(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  const content = str(d.content);
  const attachments = parseAttachments(d.attachments);
  if (content || attachments.length) {
    v.deliveryActorId = id;
    if (content) v.deliveryOutput = content;
    push('deliver', content, {
      from: id,
      ...(attachments.length ? { attachments } : {}),
    });
  }
}

export function handleRuntimeComplete(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  v.status = 'completed';
  v.question = undefined;
  v.deliveryActorId = id;
  v.deliveryOutput = str(d.output);
  v.activeRequests = {};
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
}

export function handleRuntimeResume(ctx: ReduceContext): void {
  const { v, d, id } = ctx;
  v.status = 'running';
  v.stopReason = undefined;
  const targetId = typeof d.retryTarget === 'string' ? d.retryTarget : id;
  const target = targetId ? v.members[targetId] : undefined;
  if (target && target.status !== 'retired') {
    target.status = 'queued';
    target.queuePosition = undefined;
    target.activity = undefined;
    target.waitState = undefined;
    target.stepBack = false;
  }
}

export function handleRuntimeStop(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  v.status = 'stopped';
  v.stopReason = str(d.reason);
  v.activeRequests = {};
  for (const mm of Object.values(v.members)) {
    if (mm.status === 'running' || mm.status === 'queued' || mm.status === 'retry') {
      mm.queuePosition = undefined;
      mm.liveThink = undefined;
      mm.liveText = undefined;
      mm.liveTool = undefined;
      mm.status = mm.requests > 0 && mm.id !== rootId(v) && !mm.stepBack ? 'done' : 'idle';
      mm.activity = undefined;
    }
  }
  say('err', phrase('evt.stop', { reason: v.stopReason }), {
    ...(d.errorKind === 'global_config' ? { detail: str(d.model ? `global_config (${str(d.model)})` : 'global_config') } : {}),
  });
}

export function handleRuntimeDeadlock(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  const reason = d.reason === 'wait_cycle' || d.reason === 'stalled' ? d.reason : 'no_delivery';
  if (reason === 'wait_cycle') {
    say('err', phrase('evt.waitCycle', { detail: str(d.detail) }));
    return;
  }
  if (reason === 'stalled') {
    say('err', phrase('evt.stalled'));
    return;
  }
  v.deadlockWakeups = Number(d.wakeup ?? v.deadlockWakeups + 1);
  say('warn', phrase('evt.noDelivery', { '@who': rootId(v) ?? '?', n: v.deadlockWakeups }));
}

export function handleBudgetWarning(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
v.budget.warned = true;
  if (typeof d.warnTokens === 'number') v.budget.warn = d.warnTokens;
  if (typeof d.maxTokens === 'number') v.budget.max = d.maxTokens;
  if (typeof d.used === 'number') v.budget.used = d.used;
  say('warn', phrase('evt.budgetWarn', { used: str(d.used), max: str(d.maxTokens) }));
}

export function handleBudgetTokens(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
if (typeof d.maxTokens === 'number') v.budget.max = d.maxTokens;
  if (typeof d.warnTokens === 'number') v.budget.warn = d.warnTokens;
  if (typeof d.used === 'number') v.budget.used = d.used;
  v.budget.exhausted = d.exhausted === true || (Boolean(v.budget.max && v.budget.max > 0) && v.budget.used >= v.budget.max!);
}

export function handleSnapshotCreated(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
if (typeof d.snapshotId === 'string' && !v.snapshots.includes(d.snapshotId)) {
    v.snapshots.push(d.snapshotId);
  }
  say('sys', phrase('evt.snapshot', { id: str(d.snapshotId) }), { from: id });
}

export function handleSnapshotRestored(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
say('warn', phrase('evt.restore', { id: str(d.snapshotId) }), { from: id });
}

export const lifecycleHandlers: Record<string, (ctx: ReduceContext) => void> = {
  'runtime.start': handleRuntimeStart,
  'runtime.resume': handleRuntimeResume,
  'minion.spawn': handleMinionSpawn,
  'minion.configure': handleMinionConfigure,
  'minion.configured': handleMinionConfigure,
  'minion.wait': handleMinionWait,
  'wait.settled': handleWaitSettled,
  'minion.retire': handleMinionRetire,
  'minion.wake': handleMinionWake,
  'runner.yield': handleRunnerYield,
  'minion.sleep': handleMinionSleep,
  'minion.stopped': handleMinionStopped,
  'minion.error': handleMinionError,
  'minion.wake.end': handleMinionWakeEnd,
  'user.question': handleUserQuestion,
  'user.resume': handleUserResume,
  'user.message': handleUserMessage,
  'runtime.complete': handleRuntimeComplete,
  'runtime.stop': handleRuntimeStop,
  'runtime.deadlock': handleRuntimeDeadlock,
  'budget.warning': handleBudgetWarning,
  'budget.tokens': handleBudgetTokens,
  'snapshot.created': handleSnapshotCreated,
  'snapshot.restored': handleSnapshotRestored,
};
