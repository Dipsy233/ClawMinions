import type { WaitMode } from '../types/index.js';
import { ACTIVE_WAIT_STATUSES, clip, type Actor } from './actor.js';

export function isWaitingOnPeers(actor: Actor): boolean {
  return Boolean(actor.waitingFor && actor.waitingFor.size > 0);
}

/** Targets that already finished (idle, not suspended, no queued mail) before a waiter was armed. */
export function findIdleWaitTargets(actors: Map<string, Actor>, pending: (id: string) => number): Set<string> {
  const idleTargets = new Set<string>();
  for (const waiter of actors.values()) {
    if (!waiter.waitingFor?.size) continue;
    for (const targetId of waiter.waitingFor) {
      const target = actors.get(targetId);
      if (target && target.minion.status === 'idle' && !target.suspended && pending(targetId) === 0) {
        idleTargets.add(targetId);
      }
    }
  }
  return idleTargets;
}

export function planWaitTargets(
  waitActors: Actor[],
  _waitMode: WaitMode | undefined,
  forceAwaitNext: boolean,
): { pendingWait: string[]; earlySettled: Actor[] } {
  const pendingWait: string[] = [];
  const earlySettled: Actor[] = [];
  for (const target of waitActors) {
    if ((forceAwaitNext && target.minion.status !== 'retired') || ACTIVE_WAIT_STATUSES.has(target.minion.status)) pendingWait.push(target.minion.id);
    else earlySettled.push(target);
  }
  return { pendingWait, earlySettled };
}

export interface WaitSettlement {
  mode: WaitMode;
  settledPeers: Actor[];
  stillActiveIds: string[];
  settledBy: string[];
}

/** Compute which targets settled vs remain active for a waiter, without mutating its wait state. */
export function computeSettlement(waiter: Actor, actors: Map<string, Actor>): WaitSettlement {
  const targets = waiter.waitTargets ?? [];
  const mode: WaitMode = waiter.waitMode === 'any' ? 'any' : 'all';
  const resolvedPeers = targets
    .map(id => actors.get(id))
    .filter((peer): peer is Actor => Boolean(peer));
  const settledPeers = resolvedPeers.filter(peer => {
    const expectedWake = waiter.waitWakeIds?.[peer.minion.id];
    return expectedWake === undefined
      ? !ACTIVE_WAIT_STATUSES.has(peer.minion.status)
      : (peer.lastSleepWakeId ?? 0) >= expectedWake;
  });
  const stillActiveIds = targets.filter(id => {
    const peer = actors.get(id);
    const expectedWake = waiter.waitWakeIds?.[id];
    return Boolean(peer && (expectedWake === undefined
      ? ACTIVE_WAIT_STATUSES.has(peer.minion.status)
      : (peer.lastSleepWakeId ?? 0) < expectedWake));
  });
  const settledBy = [...new Set(settledPeers.map(peer => peer.minion.id))];
  return { mode, settledPeers, stillActiveIds, settledBy };
}

export const WAIT_REPLY_MAX_CHARS = 6000;
export const MAX_REPLY_CHARS = WAIT_REPLY_MAX_CHARS;

export function clipWithNotice(text: string, limit = MAX_REPLY_CHARS): string {
  if (text.length <= limit) return text;
  const omitted = text.length - limit;
  return `${text.slice(0, limit)}\n[... truncated ${omitted} chars ...]`;
}

export function formatSettledReplies(
  peers: Actor[],
  recipientId: string,
  touchedOf: (minionId: string) => string | undefined,
): string[] {
  const summaries: string[] = [];
  for (const peer of peers) {
    peer.replyRecipients?.add(recipientId);
    const body = peer.lastReply && (!peer.lastSentSummary || peer.lastReply.length >= peer.lastSentSummary.length)
      ? peer.lastReply
      : (peer.lastSentSummary ?? peer.lastReply ?? peer.minion.note);
    const touched = touchedOf(peer.minion.id);
    const touchedTag = touched ? ` [files touched: ${touched}]` : '';
    const yieldTag = peer.lastYieldReason
      ? ` [incomplete wake: paused at ${peer.lastYieldReason} — verify workspace state or message ${clip(peer.minion.name, 40)} to continue]`
      : '';
    summaries.push(
      body
        ? `- ${clip(peer.minion.name, 40)} (${peer.minion.status})${touchedTag}${yieldTag}: ${clipWithNotice(body, WAIT_REPLY_MAX_CHARS)}`
        : `- ${clip(peer.minion.name, 40)} (${peer.minion.status})${touchedTag}${yieldTag}: no final reply`,
    );
  }
  return summaries;
}

export function formatStillActive(ids: string[], actors: Map<string, Actor>): string {
  if (!ids.length) return '';
  const labels = ids.map(id => {
    const peer = actors.get(id);
    return peer ? `${clip(peer.minion.name, 30)} (${peer.minion.status})` : id;
  });
  return `\n[Still active: ${labels.join(', ')} — call wait to await more or retire to cancel]`;
}
