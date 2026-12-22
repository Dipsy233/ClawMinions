import { assertResolvable, type WaitGraph } from './wait-graph.js';
import { clearWait, clip, errorText, type Actor } from './actor.js';
import type { RuntimeContext } from './context.js';
import {
  computeSettlement, findIdleWaitTargets, formatSettledReplies, formatStillActive, isWaitingOnPeers, planWaitTargets,
} from './waiting.js';
import type { WaitMode } from '../types/index.js';

export function checkActorWaitEdges(rt: RuntimeContext, target: Actor, edges: string[], mode: WaitMode = 'all'): void {
  if (!edges.length) return;
  const pending: WaitGraph = new Map();
  pending.set(target.minion.id, { deps: edges, mode });
  for (const { deps } of pending.values()) {
    for (const id of deps) {
      const peer = rt.actors.get(id);
      if (!pending.has(id) && peer?.waitingFor?.size) {
        pending.set(id, { deps: [...peer.waitingFor], mode: peer.waitMode });
      }
    }
  }
  try {
    assertResolvable(pending);
  } catch (error) {
    rt.emitStall('wait_cycle', { detail: errorText(error), members: [...pending.keys()] });
    throw error;
  }
}

export function armActorWaitFor(
  rt: RuntimeContext,
  actor: Actor,
  waitActors: Actor[],
  waitMode: WaitMode | undefined,
  prompt?: string,
  senderId?: string,
  forceAwaitNext = false,
): void {
  const { pendingWait, earlySettled } = planWaitTargets(waitActors, waitMode, forceAwaitNext);
  // A replacement prompt is not a report from a peer in the previous wait.
  clearWait(actor);
  if (prompt !== undefined && senderId !== undefined) rt.enqueue(senderId, actor.minion.id, prompt);
  if (pendingWait.length && !(waitMode === 'any' && earlySettled.length > 0)) {
    actor.waitingFor = new Set(pendingWait);
    actor.waitTargets = [...earlySettled.map(t => t.minion.id), ...pendingWait];
    actor.waitMode = waitMode === 'any' ? 'any' : undefined;
    actor.minion.status = 'waiting';
    rt.emitWait(actor, pendingWait);
    return;
  }
  if (actor.minion.status === 'waiting') {
    actor.minion.status = rt.mail.pending(actor.minion.id) > 0 ? 'queued' : 'idle';
  }
  const summaries = formatSettledReplies(earlySettled, actor.minion.id, id => rt.formatTouched(id));
  const activeTag = formatStillActive(pendingWait, rt.actors);
  if (summaries.length) {
    rt.enqueue('system', actor.minion.id, `Waited minions settled (final replies):\n${summaries.join('\n')}${activeTag}`);
  } else if (activeTag) {
    rt.enqueue('system', actor.minion.id, activeTag.trimStart());
  }
}
export function waitForPeers(
  rt: RuntimeContext,
  actorRef: string,
  minionIds?: string[],
  mode: WaitMode = 'all',
): { waiting: boolean; pending: string[]; settled?: Array<{ id: string; name: string; status: string; reply: string; touchedFiles?: string[] }> } {
  const actor = rt.authorize(actorRef, 'wait');
  // Relationships and reply receipts use stable IDs even when called by name.
  const actorId = actor.minion.id;
  const resolvedIds = minionIds
    ? [...new Set(minionIds.map(id => rt.actor(id).minion.id))]
    : [...rt.actors.values()]
      .filter(candidate => candidate.minion.parentId === actorId && candidate.minion.status !== 'retired')
      .map(candidate => candidate.minion.id);
  const targets = resolvedIds.map(id => rt.actors.get(id)!);
  if (targets.some(target => target.minion.id === actorId)) throw new Error('A minion cannot wait on itself');
  for (const target of targets) {
    if (!rt.isManaged(actorId, target.minion.id) && !rt.mail.connected(actorId, target.minion.id)) {
      throw new Error(`Minion ${actorId} cannot wait on unrelated member ${target.minion.id}; connect to it or wait on a managed member`);
    }
  }
  const { pendingWait: activeIds, earlySettled } = planWaitTargets(targets, mode, false);
  const settled: Array<{ id: string; name: string; status: string; reply: string; touchedFiles?: string[] }> = [];
  for (const target of earlySettled) {
    const reply = target.lastReply ?? target.minion.note;
    if (reply && target.replyRecipients && !target.replyRecipients.has(actorId)) {
      const touched = rt.filesOf(target.minion.id);
      settled.push({
        id: target.minion.id,
        name: target.minion.name,
        status: target.minion.status,
        reply: clip(reply, 2000),
        ...(touched.length ? { touchedFiles: touched } : {}),
      });
    }
  }
  const hasExplicitAlreadySettled = minionIds !== undefined && earlySettled.length > 0;
  const satisfied = mode === 'any' && (settled.length > 0 || hasExplicitAlreadySettled);
  const waiting = activeIds.length > 0 && !satisfied;
  // A rejected cyclic wait must not consume any already available replies.
  if (waiting) rt.checkWaitEdges(actor, activeIds, mode);
  for (const { id } of settled) rt.actors.get(id)!.replyRecipients!.add(actorId);
  if (!waiting) {
    if (settled.length) rt.changed();
    return { waiting, pending: activeIds, ...(settled.length ? { settled } : {}) };
  }
  actor.waitingFor = new Set(activeIds);
  actor.waitTargets = targets.map(target => target.minion.id);
  actor.waitMode = mode === 'any' ? 'any' : undefined;
  if (actor.minion.status !== 'running') actor.minion.status = 'waiting';
  actor.wakeYield = 'waiting_on_peers';
  rt.emitWait(actor, activeIds);
  rt.changed();
  return { waiting: true, pending: activeIds, ...(settled.length ? { settled } : {}) };
}

/** Settle waitFor targets that had already finished (idle, 0 queued messages) before configure armed the waiter. */
export function reconcileIdlePeerWaiters(rt: RuntimeContext): boolean {
  const idleTargets = findIdleWaitTargets(rt.actors, targetId => rt.mail.pending(targetId));
  if (!idleTargets.size) return false;
  for (const targetId of idleTargets) rt.notifyWaiters(targetId, 'idle');
  rt.changed();
  return [...rt.actors.values()].some(actor =>
    actor.minion.status !== 'retired'
    && !actor.suspended
    && !isWaitingOnPeers(actor)
    && (rt.mail.pending(actor.minion.id) > 0 || actor.forceWake === true),
  );
}

/** Notify waiters when a peer finishes, fails, or is retired; waitMode:'any' wakes on the first settled peer. */
export function notifyPeerWaiters(rt: RuntimeContext, targetId: string, state: 'idle' | 'failed' | 'retired'): void {
  const target = rt.actors.get(targetId);
  const targetManagerId = target ? rt.manager(target) : undefined;
  for (const waiter of rt.actors.values()) {
    if (!waiter.waitingFor?.has(targetId)) continue;
    if (state === 'failed') {
      // Only wake the failed member's manager immediately; downstream waitFor peers stay asleep
      // while the manager retries, reconfigures, or retires the failed member.
      if (targetManagerId && waiter.minion.id !== targetManagerId) continue;
      const failedMode = waiter.waitMode ?? 'all';
      clearWait(waiter);
      if (waiter.minion.status !== 'retired' && !waiter.suspended) {
        rt.emit({
          type: 'wait.settled',
          minionId: waiter.minion.id,
          data: { settledBy: [targetId], mode: failedMode },
        });
        // Preserve any unrelated mail, but always append the failure reason so the manager can act.
        rt.enqueue('system', waiter.minion.id, `Waited member ${target?.minion.name ?? targetId} failed. Review its status and decide whether to retry, reconfigure, or retire it.`);
        waiter.minion.status = 'queued';
        rt.wakeup?.();
      }
      continue;
    }
    waiter.waitingFor.delete(targetId);
    if (waiter.waitMode === 'any' || waiter.waitingFor.size === 0) {
      rt.settleWaiter(waiter, state === 'retired' ? `Peer ${target?.minion.name ?? targetId} retired.` : undefined);
    }
  }
}

/** Wake a waiter once its wait condition is satisfied (all targets settled, or first target settled under waitMode:'any'). */
export function settlePeerWaiter(rt: RuntimeContext, waiter: Actor, fallbackDetail?: string): void {
  const { mode, settledPeers, stillActiveIds, settledBy } = computeSettlement(waiter, rt.actors);
  clearWait(waiter);
  if (waiter.minion.status === 'retired' || waiter.suspended) return;
  rt.emit({
    type: 'wait.settled',
    minionId: waiter.minion.id,
    data: {
      settledBy,
      mode,
      ...(stillActiveIds.length ? { stillActive: stillActiveIds } : {}),
    },
  });
  const summaries = formatSettledReplies(settledPeers, waiter.minion.id, id => rt.formatTouched(id));
  const activeNote = mode === 'any' ? formatStillActive(stillActiveIds, rt.actors) : '';
  if (summaries.length) {
    rt.enqueue('system', waiter.minion.id, `Waited peers settled:\n${summaries.join('\n')}${activeNote}`);
    return;
  }
  if (!rt.mail.pending(waiter.minion.id)) {
    const header = fallbackDetail ? `${fallbackDetail}${activeNote}` : `Waited peers are now idle.${activeNote}`;
    rt.enqueue('system', waiter.minion.id, header);
  } else {
    if (activeNote) rt.enqueue('system', waiter.minion.id, activeNote.trimStart());
    waiter.minion.status = 'queued';
    rt.wakeup?.();
  }
}

export function emitActorWait(rt: RuntimeContext, actor: Actor, pending: string[]): void {
  rt.emit({
    type: 'minion.wait',
    minionId: actor.minion.id,
    data: {
      pending,
      ...(actor.waitTargets?.length ? { targets: [...actor.waitTargets] } : {}),
      ...(actor.waitMode ? { mode: actor.waitMode } : {}),
    },
  });
}
