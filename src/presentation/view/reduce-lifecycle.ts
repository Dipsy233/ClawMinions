import { phrase, type RunView } from './view-model.js';
import { backfillAttachments, type ReduceContext } from './reduce-context.js';
import { applyBudgetTotal, applyMemberState, attachmentBody, parseAttachments, parseCapabilityGrants, rootId, sameAttachments, str, strList, waitProgress } from './reduce-utils.js';

export function handleRuntimeStart(ctx: ReduceContext): void {
  const { v, at, d, id, m, push } = ctx;
  const wasCompleted = v.status === 'completed' || d.continuedFromPhase === 'completed';
  if (wasCompleted) {
    v.round++;
    v.budget.used = 0;
    v.budget.reported = false;
    v.budget.warned = false;
    v.budget.exhausted = false;
    v.gate = undefined;
  } else if (v.items.length === 0) {
    v.startedAt = at;
    v.lastAt = at;
  }
  v.status = 'running';
  v.stopReason = undefined;
  v.deadlockWakeups = 0;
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
    // Continuations repeat the old goal even when no new input was submitted.
    // Their actual user inputs arrive via mailbox.send.
    if (!d.continuedFromPhase) {
      push('user', attachmentBody(goal, startAttachments), {
        pendingGoal: true,
        from: 'user',
        to: id,
        ...(startAttachments.length ? { attachments: startAttachments } : {}),
      });
    }
  }
  if (m && v.order.length === 1) m.parentId = null;
}

export function handleMinionSpawn(ctx: ReduceContext): void {
  const { v, at, d, id, m, push, say } = ctx;
  if (!m) return;
  const parentId = typeof d.parentId === 'string' ? d.parentId : null;
  m.parentId = parentId;
  if (d.parentId === null) v.rootId = m.id;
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
    const lastUser = v.items.findLast(it => it.kind === 'user');
    if (!lastUser || lastUser.text !== attachmentBody(goal, lastUser.attachments)) {
      push('user', goal, { from: 'user', to: id, pendingGoal: true });
    }
  }
  if (v.status === 'idle') v.status = 'running';
  const by = typeof d.spawnedBy === 'string' ? d.spawnedBy : (parentId ?? id);
  say('sys', parentId
    ? phrase('evt.join', { '@who': id!, '@by': by!, model: m.model ? ` (${m.model})` : '' })
    : phrase('evt.rootStart', { '@who': id! }), { from: by, subjectId: id });
}

export function handleMinionConfigure(ctx: ReduceContext): void {
  const { d, id, m, say } = ctx;
  if (m) {
    if (typeof d.name === 'string' && d.name.trim()) m.name = d.name.trim();
    if (typeof d.model === 'string' && d.model.trim()) m.model = d.model.trim();
    if (typeof d.brief === 'string') m.brief = d.brief.trim() || undefined;
    else if (typeof d.briefPreview === 'string') m.brief = d.briefPreview.trim() || undefined;
    if (typeof d.instructions === 'string') m.instructions = d.instructions;
    else if (typeof d.instructionsPreview === 'string') m.instructions = d.instructionsPreview;
    if (Array.isArray(d.capabilities)) m.capabilities = parseCapabilityGrants(d.capabilities);
    if (Array.isArray(d.writablePaths)) m.writablePaths = strList(d.writablePaths);
    if (Array.isArray(d.contacts)) {
      const next = new Set(strList(d.contacts));
      for (const previous of m.contacts) {
        const peer = ctx.v.members[previous];
        if (peer && !next.has(previous)) peer.contacts = peer.contacts.filter(ref => ref !== m.id);
      }
      for (const ref of next) {
        const peer = ctx.v.members[ref];
        if (peer && !peer.contacts.includes(m.id)) peer.contacts.push(m.id);
      }
      m.contacts = [...next];
    }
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
        m.activity = phrase('act.waitN', { n: waitFor.length });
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
  const { d, m } = ctx;
  if (!m) return;
  const pending = strList(d.pending ?? d.waitingFor);
  const targets = strList(d.targets ?? d.waitTargets ?? m.waitState?.waitTargets);
  m.standby = false;
  m.retryable = false;
  m.status = 'waiting';
  m.waitState = waitProgress(pending, targets, d.mode ?? m.waitState?.mode);
  m.activity = phrase('act.waitN', { n: pending.length });
}

export function handleWaitSettled(ctx: ReduceContext): void {
  const { m } = ctx;
  if (m) {
    m.waitState = undefined;
    if (m.status === 'waiting') {
      m.status = 'queued';
      m.activity = phrase('act.queued');
    }
  }
}

export function handleWaitFailed(ctx: ReduceContext): void {
  const { d, id, m, say } = ctx;
  const failedBy = strList(d.failedBy);
  if (m) {
    const old = d.retired === true ? m.waitState : undefined;
    // Suspended dependencies are recovery metadata, not active scheduling edges.
    const pending = d.suspended === true ? [] : Array.isArray(d.pending)
      ? strList(d.pending) : old?.waitingFor.filter(id => !failedBy.includes(id)) ?? [];
    const targets = Array.isArray(d.targets) ? strList(d.targets) : old?.waitTargets.filter(id => !failedBy.includes(id)) ?? [];
    m.waitState = pending.length ? waitProgress(pending, targets, d.mode ?? old?.mode) : undefined;
    if (m.status === 'waiting' || m.status === 'idle' || m.status === 'queued') {
      m.status = pending.length ? 'waiting' : 'queued';
      m.activity = pending.length ? phrase('act.waitN', { n: pending.length }) : phrase('act.queued');
    }
  }
  say('warn', phrase('evt.waitFailed', { members: failedBy.join(', ') }), { from: id, subjectId: id });
}

export function handleMinionRetire(ctx: ReduceContext): void {
  const { v, d, id, m, say } = ctx;
  if (m) {
    m.status = 'retired';
    m.retryable = false;
    m.pendingMail = 0;
    m.activeTools = undefined;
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
      ws.waitTargets = ws.waitTargets.filter(x => x !== id);
      if (!ws.waitingFor.length) waiter.waitState = undefined;
      else waiter.activity = phrase('act.waitN', { n: ws.waitingFor.length });
    }
  }
  const actor = typeof d.actorId === 'string' ? d.actorId : undefined;
  say('sys', actor ? phrase('evt.leave', { '@by': actor, '@who': id ?? '?' }) : phrase('evt.leaveSelf', { '@who': id ?? '?' }), {
    from: actor,
    subjectId: id,
  });
}

export function handleMinionWake(ctx: ReduceContext): void {
  const { v, relEnd, m } = ctx;
  if (m) {
    m.status = 'running';
    m.retryable = false;
    m.pendingMail = 0;
    m.activeTools = undefined;
    m.standby = false;
    m.stepBack = false;
    m.waitState = undefined;
    // Keep the root activity variant stable for the whole wake.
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
  const { d, m } = ctx;
  if (m && d.reason === 'stepped_back') {
    m.stepBack = true;
  }
}

export function handleMinionSleep(ctx: ReduceContext): void {
  const { v, e, relEnd, d, m } = ctx;
  // Only the sleep event closes a wake; abnormal endings use minion.wake.end. Accept legacy sleep records without metadata.
  if (d.normal === false || (d.wakeId !== undefined && (typeof d.wakeId !== 'number' || !Number.isInteger(d.wakeId)))) return;
  if (m) {
    const startMs = v.activeWakes[m.id] ?? Math.max(0, relEnd - (e.durationMs ?? 0));
    delete v.activeWakes[m.id];
    m.activeTools = undefined;
    m.queuePosition = undefined;
    m.liveThink = undefined;
    m.liveText = undefined;
    m.liveTool = undefined;
    m.spans.push({ kind: 'wake', startMs, endMs: relEnd, label: d.wakeId === undefined ? 'wake' : `wake ${d.wakeId} sleep` });
    applyMemberState(m, d);
    if (!d.status && m.status !== 'failed' && m.status !== 'waiting' && m.status !== 'retired') {
      m.status = m.pendingMail > 0 ? 'queued' : 'idle';
      m.activity = undefined;
    }
  }
}

export function handleMinionStopped(ctx: ReduceContext): void {
  const { v, d, id, m, push } = ctx;
  const reason = typeof d.reason === 'string' && d.reason.trim() ? d.reason.trim() : '';
  if (m) {
    m.status = 'idle';
    m.activeTools = undefined;
    m.queuePosition = undefined;
    m.liveThink = undefined;
    m.liveText = undefined;
    m.liveTool = undefined;
    m.activity = undefined;
    applyMemberState(m, d);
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
  m.activeTools = undefined;
  m.queuePosition = undefined;
  m.liveThink = undefined;
  m.liveText = undefined;
  m.liveTool = undefined;
  m.spans.push({ kind: 'wake', startMs, endMs: relEnd, label: `wake ${d.wakeId} ${reason}`, failed: reason === 'failed' });
  if (reason === 'stepped_back') m.stepBack = true;
  applyMemberState(m, d);
  if (d.status) return;
  if (reason === 'failed') {
    m.status = 'failed';
    m.activity = phrase('act.failed');
  } else if (m.status === 'running') {
    m.status = 'idle';
    m.activity = undefined;
  }
}

export function handleMinionError(ctx: ReduceContext): void {
  const { v, d, id, m, push } = ctx;
  if (m) {
    m.status = 'failed';
    m.activeTools = undefined;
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
  const { v, at, d, id, m, push } = ctx;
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
  const actorIds = [...(v.question?.actorIds ?? [])];
  if (id && !actorIds.includes(id)) actorIds.push(id);
  v.question = { actorId: actorIds[0], actorIds, text: mergedQuestion, at, interrupted };
  push('ask', singleQuestion || mergedQuestion, { from: id });
}

export function handleUserResume(ctx: ReduceContext): void {
  const { v, d, id, push } = ctx;
  v.status = 'running';
  v.deadlockWakeups = 0;
  const prevAsker = id ?? v.question?.actorId;
  const recipients = strList(d.recipients ?? v.question?.actorIds);
  v.question = undefined;
  if (!recipients.length && prevAsker) recipients.push(prevAsker);
  for (const recipient of recipients) {
    const member = v.members[recipient];
    if (member?.status === 'waiting' && !member.waitState) {
      member.status = 'queued';
      member.activity = phrase('act.queued');
    }
  }
  const resumeAttachments = parseAttachments(d.attachments);
  if ((typeof d.answer === 'string' && d.answer.trim()) || resumeAttachments.length) {
    const ans = attachmentBody(typeof d.answer === 'string' ? d.answer.trim() : '', resumeAttachments);
    const lastUser = v.items.findLast(it => it.kind === 'user');
    if (!lastUser || lastUser.text !== ans || (lastUser.to && !recipients.includes(lastUser.to)) || !sameAttachments(lastUser.attachments, resumeAttachments)) {
      push('user', ans, {
        from: 'user',
        // If replay starts at the resume mirror, its nearest preceding send is the last recipient.
        to: recipients.at(-1) ?? prevAsker,
        mirrorSeq: ctx.e.seq,
        ...(resumeAttachments.length ? { attachments: resumeAttachments } : {}),
      });
    } else if (ctx.e.seq) lastUser.mirrorSeq = ctx.e.seq;
  }
}

export function handleUserMessage(ctx: ReduceContext): void {
  const { v, d, id, push } = ctx;
  const attachments = parseAttachments(d.attachments);
  const content = attachmentBody(str(d.content), attachments);
  if (!content && !attachments.length) return;
  const from = id ?? (typeof d.from === 'string' ? d.from : undefined);
  const messageId = typeof d.messageId === 'string' && d.messageId || undefined;
  const last = messageId ? v.items.findLast(it => it.messageId === messageId) : v.items.at(-1);
  if (last?.kind === 'msg' && last.to === 'user' && (messageId || (last.from === from && last.text === content
    && (!last.attachments?.length || !attachments.length || sameAttachments(last.attachments, attachments))))) {
    last.sourceSeq ??= ctx.e.seq;
    last.mirrorSeq ??= ctx.e.seq;
    backfillAttachments(v, last, attachments);
    return;
  }
  push('msg', content, { from, messageId, mirrorSeq: ctx.e.seq, to: 'user', ...(attachments.length ? { attachments } : {}) });
}

export function handleRuntimeComplete({ v }: ReduceContext): void {
  v.status = 'completed';
  v.question = undefined;
  v.activeRequests = {};
  for (const member of Object.values(v.members)) {
    if (member.status === 'running' || member.status === 'queued') {
      member.status = 'idle';
      member.activeTools = undefined;
      member.activity = undefined;
    }
  }
}

export function handleRuntimeResume(ctx: ReduceContext): void {
  const { v, d } = ctx;
  v.status = 'running';
  v.stopReason = undefined;
  // Ordinary continuation may resume only other pending actors. It sends
  // mailbox events for newly enqueued work; only retry has a guaranteed target.
  const targetId = typeof d.retryTarget === 'string' ? d.retryTarget : undefined;
  const target = targetId ? v.members[targetId] : undefined;
  if (target && target.status !== 'retired' && !target.waitState?.waitingFor.length) {
    target.status = 'queued';
    target.retryable = false;
    target.queuePosition = undefined;
    target.activity = undefined;
    target.waitState = undefined;
    target.stepBack = false;
  }
}

export function handleRuntimeStop(ctx: ReduceContext): void {
  const { v, d, say } = ctx;
  v.status = 'stopped';
  v.stopReason = ctx.e.type === 'runtime.persistence_error' ? `persistence error: ${str(d.error)}` : str(d.reason);
  v.question = undefined;
  v.activeRequests = {};
  for (const mm of Object.values(v.members)) {
    if (mm.status === 'running' || mm.status === 'queued' || mm.status === 'retry') {
      mm.activeTools = undefined;
      mm.queuePosition = undefined;
      mm.liveThink = undefined;
      mm.liveText = undefined;
      mm.liveTool = undefined;
      mm.status = 'idle';
      mm.activity = undefined;
    }
  }
  say('err', phrase('evt.stop', { reason: v.stopReason }), {
    ...(d.errorKind === 'global_config' ? { detail: str(d.model ? `global_config (${str(d.model)})` : 'global_config') } : {}),
  });
}

export function handleRuntimeDeadlock(ctx: ReduceContext): void {
  const { v, d, say } = ctx;
  const reason = d.reason;
  if (reason === 'wait_cycle') {
    say('err', phrase('evt.waitCycle', { detail: str(d.detail) }));
    return;
  }
  if (reason === 'stalled') {
    say('err', phrase('evt.stalled'));
    return;
  }
  v.deadlockWakeups = Number(d.wakeup ?? v.deadlockWakeups + 1);
  say('warn', phrase(reason === 'unresolved' ? 'evt.unresolved' : 'evt.noDelivery', { '@who': rootId(v) ?? '?', n: v.deadlockWakeups }));
}

export function handleBudgetWarning(ctx: ReduceContext): void {
  const { v, d, say } = ctx;
  v.budget.warned = true;
  if (typeof d.warnTokens === 'number') v.budget.warn = d.warnTokens;
  if (typeof d.maxTokens === 'number') v.budget.max = d.maxTokens;
  applyBudgetTotal(v, d.used);
  say('warn', phrase('evt.budgetWarn', { used: str(d.used), max: str(d.maxTokens) }));
}

export function handleBudgetTokens(ctx: ReduceContext): void {
  const { v, d } = ctx;
  if (typeof d.maxTokens === 'number') v.budget.max = d.maxTokens;
  if (typeof d.warnTokens === 'number') v.budget.warn = d.warnTokens;
  applyBudgetTotal(v, d.used);
  v.budget.exhausted = d.exhausted === true || (Boolean(v.budget.max && v.budget.max > 0) && v.budget.used >= v.budget.max!);
}

export function handleSnapshotCreated(ctx: ReduceContext): void {
  const { v, d, id, say } = ctx;
  if (typeof d.snapshotId === 'string' && !v.snapshots.includes(d.snapshotId)) {
    v.snapshots.push(d.snapshotId);
  }
  say('sys', phrase('evt.snapshot', { id: str(d.snapshotId) }), { from: id });
}

export function handleSnapshotRestored(ctx: ReduceContext): void {
  const { d, id, say } = ctx;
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
  'wait.failed': handleWaitFailed,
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
  'runtime.persistence_error': handleRuntimeStop,
  'runtime.deadlock': handleRuntimeDeadlock,
  'budget.warning': handleBudgetWarning,
  'budget.tokens': handleBudgetTokens,
  'snapshot.created': handleSnapshotCreated,
  'snapshot.restored': handleSnapshotRestored,
};
