import { assertResolvable, type WaitGraph } from './wait-graph.js';
import { clearWait, clip, errorText, type Actor } from './actor.js';
import type { RuntimeContext } from './context.js';
import {
  computeSettlement, findIdleWaitTargets, formatStillActive, isWaitingOnPeers, planWaitTargets,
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
    actor.waitWakeIds = Object.fromEntries(pendingWait.map(id => {
      const target = rt.actors.get(id)!;
      return [id, target.minion.status === 'running' && target.wakeId
        ? target.wakeId
        : (target.wakeSequence ?? 0) + 1];
    }));
    actor.waitMode = waitMode === 'any' ? 'any' : undefined;
    actor.minion.status = 'waiting';
    rt.emitWait(actor, pendingWait);
    return;
  }
  if (actor.minion.status === 'waiting') {
    actor.minion.status = rt.mail.pending(actor.minion.id) > 0 ? 'queued' : 'idle';
  }
  if (earlySettled.length) {
    rt.enqueue('system', actor.minion.id, 'Wait already satisfied by members that were idle when the wait was configured.', {
      waitCompletion: true, settledBy: earlySettled.map(peer => peer.minion.id), mode: waitMode === 'any' ? 'any' : 'all',
    });
  }
}
export function waitForPeers(
  rt: RuntimeContext,
  actorRef: string,
  minionIds?: string[],
  mode: WaitMode = 'all',
): { waiting: boolean; pending: string[]; settled?: Array<{ id: string; name: string; status: string }> } {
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
  const settled = earlySettled.map(target => ({
    id: target.minion.id, name: target.minion.name, status: target.minion.status,
  }));
  const hasExplicitAlreadySettled = minionIds !== undefined && earlySettled.length > 0;
  const satisfied = mode === 'any' && (settled.length > 0 || hasExplicitAlreadySettled);
  const waiting = activeIds.length > 0 && !satisfied;
  // A rejected cyclic wait must not consume any already available replies.
  if (waiting) rt.checkWaitEdges(actor, activeIds, mode);
  if (!waiting) {
    if (settled.length) rt.changed();
    return { waiting, pending: activeIds, ...(settled.length ? { settled } : {}) };
  }
  actor.waitingFor = new Set(activeIds);
  actor.waitTargets = targets.map(target => target.minion.id);
  actor.waitWakeIds = Object.fromEntries(activeIds.map(id => {
    const target = rt.actors.get(id)!;
    return [id, target.minion.status === 'running' && target.wakeId
      ? target.wakeId
      : (target.wakeSequence ?? 0) + 1];
  }));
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
    const expectedWake = waiter.waitWakeIds?.[targetId];
    if (state === 'idle' && (expectedWake === undefined || (target?.lastSleepWakeId ?? 0) < expectedWake)) continue;
    if (state === 'failed' || state === 'retired') {
      // Only wake the failed member's manager immediately; downstream waitFor peers stay asleep
      // while the manager retries, reconfigures, or retires the failed member.
      if (targetManagerId && waiter.minion.id !== targetManagerId) continue;
      const failedMode = waiter.waitMode ?? 'all';
      // Keep all wait edges intact: manager gets a control wake to handle the failure,
      // while unrelated (and failed-target) dependencies remain armed for later resolution.
      if (waiter.minion.status !== 'retired' && !waiter.suspended) {
        rt.emit({
          type: 'wait.failed',
          minionId: waiter.minion.id,
          data: { failedBy: [targetId], mode: failedMode, retired: state === 'retired' },
        });
        // Preserve any unrelated mail, but always append the failure reason so the manager can act.
        rt.enqueue('system', waiter.minion.id, `Control notice: waited member ${target?.minion.name ?? targetId} failed. Review its status and decide whether to retry, reconfigure, or retire it.`, {
          waitFailure: true, failedMemberId: targetId,
        });
        waiter.minion.status = 'queued';
        rt.wakeup?.();
      }
      continue;
    }
    waiter.waitingFor.delete(targetId);
    if (waiter.waitMode === 'any' || waiter.waitingFor.size === 0) {
      rt.settleWaiter(waiter);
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
  const activeNote = mode === 'any' ? formatStillActive(stillActiveIds, rt.actors) : '';
  const status = fallbackDetail ?? `Wait completed (${settledBy.length} member wake(s) completed).${activeNote}`;
  rt.enqueue('system', waiter.minion.id, status, { waitCompletion: true, settledBy, mode });
  waiter.minion.status = 'queued';
  rt.wakeup?.();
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
