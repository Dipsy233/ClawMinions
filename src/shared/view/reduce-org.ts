import { phrase, type Phrase } from './view-model.js';
import type { ReduceContext } from './reduce-context.js';
import { classifyError, ensureMember, friendlyActivity, parseAttachments, parseCapabilityGrants, rootId, sameAttachments, str, strList, summarizeToolArgs } from './reduce-utils.js';

export function handleCapabilityActivated(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
if (m) {
    const names = new Set(strList(d.activated));
    for (const c of m.capabilities) {
      if (names.has(c.name)) c.deferred = false;
    }
  }
  say('sys', phrase('evt.capActivated', { names: strList(d.activated).join(', ') }), { from: id, subjectId: id });
}

export function handleUserNotify(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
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
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
  const sender = e.minionId;
  const to = str(d.to) || undefined;
  if (to && to !== 'user' && to !== 'system') {
    const recipient = v.members[to];
    if (recipient) {
      if (typeof d.pending === 'number') recipient.pendingMail = d.pending;
      else recipient.pendingMail++;
      if (d.recipientStatus === 'queued' && recipient.status !== 'running' && recipient.status !== 'retry' && recipient.status !== 'retired') {
        recipient.standby = false;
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
  const attachments = parseAttachments(d.attachments);
  if (sender === 'user') {
    if (to && to !== 'user' && to !== 'system') {
      const recipient = ensureMember(v, to, at);
      if (!recipient.contacts.includes('user')) recipient.contacts.push('user');
    }
    const content = str(d.content).trim();
    if (content || attachments.length) {
      if (!v.goal && content) v.goal = content;
      const lastUser = [...v.items].reverse().find(it => it.kind === 'user');
      if (!lastUser || lastUser.text !== content || lastUser.to !== to) {
        push('user', content, {
          from: 'user',
          to,
          ...(attachments.length ? { attachments } : {}),
        });
      } else if (attachments.length && !lastUser.attachments?.length) {
        lastUser.attachments = attachments;
      }
    }
    return;
  }
  if (sender && sender !== 'system' && to && to !== 'user' && to !== 'system') {
    const recipient = v.members[to];
    const ws = recipient?.waitState;
    if (ws && ws.waitingFor.includes(sender)) {
      ws.waitingFor = ws.waitingFor.filter(x => x !== sender);
      if (!ws.waitReported.includes(sender)) ws.waitReported = [...ws.waitReported, sender];
      if (ws.waitingFor.length > 0 && ws.mode !== 'any') {
        recipient.activity = phrase(recipient.id === rootId(v) ? 'act.helmWait' : 'act.waitN', { n: ws.waitingFor.length });
      }
    }
  }
  if (sender === 'system') return;
  push('msg', str(d.content), {
    from: id,
    to,
    ...(attachments.length ? { attachments } : {}),
  });
}

export function handleMailboxDeadLetter(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
say('warn', phrase('evt.deadLetter', { reason: str(d.reason) }), {
    from: typeof d.from === 'string' ? d.from : id,
    to: id,
  });
}

export function handleGateSet(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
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
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
if (v.gate) {
    v.gate.status = 'passed';
    v.gate.failures = [];
  }
  say('sys', phrase('evt.gatePassed'), { from: id });
}

export function handleGateRejected(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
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
  'mailbox.dead_letter': handleMailboxDeadLetter,
  'gate.set': handleGateSet,
  'gate.updated': handleGateSet,
  'gate.passed': handleGatePassed,
  'gate.rejected': handleGateRejected,
};
