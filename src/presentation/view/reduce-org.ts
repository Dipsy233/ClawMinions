import { phrase, type Phrase } from './view-model.js';
import { backfillAttachments, type ReduceContext } from './reduce-context.js';
import { attachmentBody, ensureMember, parseAttachments, sameAttachments, str, strList } from './reduce-utils.js';

export function handleCapabilityActivated(ctx: ReduceContext): void {
  const { d, id, m, say } = ctx;
  if (m) {
    const names = new Set(strList(d.activated));
    for (const c of m.capabilities) {
      if (names.has(c.name)) c.deferred = false;
    }
  }
  say('sys', phrase('evt.capActivated', { names: strList(d.activated).join(', ') }), { from: id, subjectId: id });
}

export function handleUserNotify(ctx: ReduceContext): void {
  const { d, id, push } = ctx;
  push('notify', str(d.message), { from: id });
}

export function handleMailboxConnect(ctx: ReduceContext): void {
  const { v, at, d } = ctx;
  const leftId = typeof d.leftId === 'string' && d.leftId.trim() ? d.leftId.trim() : undefined;
  const rightId = typeof d.rightId === 'string' && d.rightId.trim() ? d.rightId.trim() : undefined;
  if (!leftId || !rightId) return;
  if (leftId !== 'user' && leftId !== 'system') {
    const left = ensureMember(v, leftId, at);
    if (!left.contacts.includes(rightId)) left.contacts.push(rightId);
  }
  if (rightId !== 'user' && rightId !== 'system') {
    const right = ensureMember(v, rightId, at);
    if (!right.contacts.includes(leftId)) right.contacts.push(leftId);
  }
}

export function handleMailboxSend(ctx: ReduceContext): void {
  const { v, e, at, d, m, push } = ctx;
  const sender = typeof d.from === 'string' ? d.from : e.minionId;
  const to = str(d.to) || undefined;
  const messageId = typeof d.messageId === 'string' && d.messageId || undefined;
  const attachments = parseAttachments(d.attachments);
  const existing = messageId && v.items.findLast(it => it.messageId === messageId);
  if (existing) {
    existing.sourceSeq ??= e.seq;
    backfillAttachments(v, existing, attachments);
    return;
  }
  if (to && to !== 'user' && to !== 'system') {
    const recipient = v.members[to];
    if (recipient) {
      if (typeof d.pending === 'number') recipient.pendingMail = d.pending;
      else recipient.pendingMail++;
      if (d.recipientStatus === 'queued' && recipient.status !== 'running' && recipient.status !== 'retry' && recipient.status !== 'retired') {
        recipient.standby = false;
        recipient.retryable = false;
        recipient.status = 'queued';
        recipient.activity = phrase('act.queued');
      }
    }
  }
  if (m) {
    const touchedRaw = d.touchedFiles;
    const touchedList = Array.isArray(touchedRaw)
      ? strList(touchedRaw)
      : typeof touchedRaw === 'string' && touchedRaw.trim()
        ? touchedRaw.split(',').map(s => s.trim()).filter(s => Boolean(s) && !/^\+\d+\s+more$/i.test(s))
        : [];
    for (const fp of touchedList) {
      if (!m.touchedFiles.includes(fp)) m.touchedFiles.push(fp);
    }
  }
  if (sender === 'user') {
    if (to && to !== 'user' && to !== 'system') {
      const recipient = ensureMember(v, to, at);
      if (!recipient.contacts.includes('user')) recipient.contacts.push('user');
    }
    const raw = str(d.content).trim();
    const content = attachmentBody(raw, attachments);
    if (content || attachments.length) {
      if (!v.goal && raw) v.goal = raw;
      // runtime.start/spawn can project the initial goal just before its mailbox event.
      const goal = v.items.findLast(it => it.kind === 'user');
      if (goal?.pendingGoal && goal.to === to && attachmentBody(goal.text, attachments) === content
        && (!goal.attachments?.length || sameAttachments(goal.attachments, attachments))) {
        delete goal.pendingGoal;
        goal.messageId = messageId;
        if (e.seq) {
          goal.mirrorSeq = goal.sourceSeq;
          goal.sourceSeq = e.seq;
        }
        backfillAttachments(v, goal, attachments);
      } else {
        push('user', content, { from: 'user', to, messageId, ...(attachments.length ? { attachments } : {}) });
      }
    }
    return;
  }
  // System failure notices are control-plane warnings, not ordinary mailbox chat.
  if (sender === 'system') {
    const metadata = d.metadata && typeof d.metadata === 'object' ? d.metadata as Record<string, unknown> : undefined;
    if (metadata?.failureNotice === true || metadata?.waitFailure === true) {
      const failedMemberId = typeof metadata.failedMemberId === 'string' ? metadata.failedMemberId : undefined;
      push('warn', str(d.content), { from: 'system', to, subjectId: failedMemberId, messageId });
    }
    return;
  }
  push('msg', attachmentBody(str(d.content), attachments), {
    from: sender,
    messageId,
    to,
    ...(attachments.length ? { attachments } : {}),
  });
}

export function handleMailboxDeadLetter(ctx: ReduceContext): void {
  const { d, id, say } = ctx;
  say('warn', phrase('evt.deadLetter', { reason: str(d.reason) }), {
    from: typeof d.from === 'string' ? d.from : id,
    to: id,
  });
}

export function handleGateSet(ctx: ReduceContext): void {
  const { v, d, id, say } = ctx;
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
}

export function handleGatePassed(ctx: ReduceContext): void {
  const { v, id, say } = ctx;
  if (v.gate) {
    v.gate.status = 'passed';
    v.gate.failures = [];
  }
  say('sys', phrase('evt.gatePassed'), { from: id });
}

export function handleGateRejected(ctx: ReduceContext): void {
  const { v, d, id, say } = ctx;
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
}

export const orgHandlers: Record<string, (ctx: ReduceContext) => void> = {
  'capability.activated': handleCapabilityActivated,
  'user.notify': handleUserNotify,
  'mailbox.connect': handleMailboxConnect,
  'mailbox.send': handleMailboxSend,
  'mailbox.drain': ({ m, d }) => { if (m && typeof d.pending === 'number') m.pendingMail = d.pending; },
  'mailbox.dead_letter': handleMailboxDeadLetter,
  'gate.set': handleGateSet,
  'gate.updated': handleGateSet,
  'gate.passed': handleGatePassed,
  'gate.rejected': handleGateRejected,
};
