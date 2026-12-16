import { phrase, type Phrase } from '../model/view-model.js';
import type { ReduceContext } from './reduce-context.js';
import { classifyError, friendlyActivity, parseCapabilityGrants, rootId, str, strList, summarizeToolArgs } from './reduce-utils.js';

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

export function handleMailboxSend(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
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
    return;
  }
  if (sender === 'system') return;
  push('msg', str(d.content), { from: id, to });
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
  'mailbox.send': handleMailboxSend,
  'mailbox.dead_letter': handleMailboxDeadLetter,
  'gate.set': handleGateSet,
  'gate.passed': handleGatePassed,
  'gate.rejected': handleGateRejected,
};
