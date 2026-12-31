import { assertResolvable, blockedWaiters, type WaitGraph } from './wait-graph.js';
import { ACTIVE_WAIT_STATUSES, clearWait, errorText, hasPausedWake, type Actor } from './actor.js';
import type { RuntimeContext } from './context.js';
import type { WaitMode } from '../types/index.js';

export function isWaitingOnPeers(actor: Actor): boolean {
  return Boolean(actor.waitingFor?.size);
}

/** Initial idle targets have no wake receipt, unlike a completed edge in an all-wait. */
function hasCompletedWake(actor: Actor): boolean {
  return actor.waitTargets?.some(id => actor.waitWakeIds?.[id] !== undefined && !actor.waitingFor?.has(id)) ?? false;
}

/** Follow blocking edges only. A suspended wait records progress without blocking its owner. */
function* dependencies(rt: RuntimeContext, waiter: Actor): Generator<Actor> {
  const pending = new Set(waiter.waitingFor);
  for (const id of pending) {
    const actor = rt.actors.get(id);
    if (!actor || actor === waiter) continue;
    yield actor;
    for (const dep of actor.waitingFor ?? []) pending.add(dep);
  }
}

export function dependsOn(rt: RuntimeContext, waiter: Actor, targetId: string): boolean {
  for (const actor of dependencies(rt, waiter)) if (actor.minion.id === targetId) return true;
  return false;
}

type WaitState = NonNullable<Actor['suspendedWait']>;

function suspendWait(actor: Actor): WaitState {
  const pending = [...actor.waitingFor!];
  const state = {
    waitingFor: pending, waitTargets: actor.waitTargets ?? [...pending],
    waitWakeIds: actor.waitWakeIds ?? {}, waitMailIds: actor.waitMailIds, waitMode: actor.waitMode,
  };
  clearWait(actor);
  actor.suspendedWait = state;
  return state;
}

function emitFailure(rt: RuntimeContext, actor: Actor, failedId: string, mode: WaitMode, retired: boolean): void {
  const wait = actor.suspendedWait ?? actor;
  rt.emit({ type: 'wait.failed', minionId: actor.minion.id, data: {
    failedBy: [failedId], mode, retired, pending: [...(wait.waitingFor ?? [])], targets: [...(wait.waitTargets ?? [])],
    suspended: !!actor.suspendedWait,
  } });
}

/** Only the responsible manager may be interrupted; other dependents continue to await sleep. */
export function interruptFailedDependency(rt: RuntimeContext, actor: Actor): boolean {
  if (!actor.waitingFor?.size) return false;
  const managerId = actor.minion.id;
  for (const target of dependencies(rt, actor)) {
    if (target.minion.status !== 'failed' || target.pausedByUser || rt.manager(target.minion) !== managerId) continue;
    const id = target.minion.id;
    const state = suspendWait(actor);
    emitFailure(rt, actor, id, state.waitMode ?? 'all', false);
    const hasNotice = rt.mail.peek(managerId).some(({ from, metadata }) => from === 'system'
      && metadata?.failureNotice && metadata.failedMemberId === id
      && (metadata.failedWakeId === undefined || metadata.failedWakeId === target.wakeSequence));
    if (!hasNotice) {
      rt.enqueue('system', managerId,
        `Control notice: dependency ${target.minion.name} failed. Suspended wait: ${state.waitingFor.map(peer => rt.handleOf(peer)).join(', ')}. Completion progress is preserved.`,
        { failureNotice: true, failedMemberId: id, failedWakeId: target.wakeSequence, waitFailure: true });
    } else if (!actor.suspended && actor.minion.status !== 'running') {
      // Failure routing already queued the control mail while this wait was active.
      actor.minion.status = 'queued';
      rt.wakeup?.();
    }
    return true;
  }
  return false;
}

/** Hydrate and live notifications use the same wake receipts, even during failure recovery. */
export function reconcileWaitProgress(rt: RuntimeContext, actor: Actor): void {
  const wait = actor.suspendedWait ?? actor;
  if (!wait.waitingFor) return;
  const previous = [...wait.waitingFor];
  const pending = previous.filter(id => {
    const expected = wait.waitWakeIds?.[id];
    // Legacy snapshots can omit the expected wake only for an already idle member.
    if (expected !== undefined && (rt.actors.get(id)!.lastSleepWakeId ?? 0) < expected) return true;
    // Freeze the result at this edge's sleep, not when the last peer in an all-wait sleeps.
    const messageId = wait.waitMailIds?.[id];
    if (messageId && !rt.mail.hasMessage(id, actor.minion.id, messageId)) delete wait.waitMailIds![id];
    return false;
  });
  if (pending.length === previous.length) return;
  if (actor.suspendedWait) actor.suspendedWait.waitingFor = pending;
  else actor.waitingFor = new Set(pending);
  if (!pending.length || wait.waitMode === 'any') settlePeerWaiter(rt, actor);
  else if (!actor.suspendedWait) emitActorWait(rt, actor, pending);
}

function planWaitTargets(
  targets: Actor[],
  pending: (id: string) => number,
): { pendingWait: string[]; earlySettled: Actor[]; waitWakeIds: Record<string, number> } {
  const pendingWait: string[] = [];
  const earlySettled: Actor[] = [];
  const waitWakeIds: Record<string, number> = {};
  for (const target of targets) {
    const { id, status } = target.minion;
    if (status === 'retired') throw new Error(`Minion is retired: ${id}`);
    const unfinished = ACTIVE_WAIT_STATUSES.has(status) || status === 'failed' || target.suspended
      || target.suspendedWait || target.forceWake || hasPausedWake(target) || pending(id);
    if (!unfinished) {
      earlySettled.push(target);
      continue;
    }
    pendingWait.push(id);
    // An already yielded wake cannot sleep; the target will finish in a subsequent wake.
    waitWakeIds[id] = status === 'running' && target.wakeId && !target.wakeYield
      ? target.wakeId : (target.wakeSequence ?? 0) + 1;
  }
  return { pendingWait, earlySettled, waitWakeIds };
}

function waitLabels(rt: RuntimeContext, ids: string[], withStatus = false): string {
  const labels = ids.slice(0, 12).map(id => {
    const status = rt.actors.get(id)?.minion.status;
    const name = rt.handleOf(id);
    const handle = status === 'retired' || name.length > 30 ? id : name;
    return withStatus && status ? `${handle} (${status})` : handle;
  });
  if (ids.length > labels.length) labels.push(`+${ids.length - labels.length} more`);
  return labels.join(', ');
}

function enqueueReceipt(rt: RuntimeContext, waiterId: string, receipt: {
  mode: WaitMode; settledBy: string[]; stillActive?: string[]; unclaimedBy?: string[];
}, idle = false): void {
  const { settledBy, stillActive, unclaimedBy } = receipt;
  const count = settledBy.length;
  const heading = idle ? 'Wait already satisfied (idle)' : `Wait completed (${count} target${count === 1 ? '' : 's'} satisfied)`;
  let status = `${heading}: ${waitLabels(rt, settledBy)}.`;
  if (unclaimedBy?.length) status += `\n[Your latest pre-wait message was still queued at sleep: ${waitLabels(rt, unclaimedBy)}]`;
  if (stillActive?.length) status += `\n[Still active: ${waitLabels(rt, stillActive, true)}]`;
  rt.enqueue('system', waiterId, status, { waitCompletion: true, ...receipt });
}

function reachableWaitGraph(rt: RuntimeContext, target: Actor, edges: string[], mode: WaitMode): WaitGraph {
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
  return pending;
}

export function checkActorWaitEdges(rt: RuntimeContext, target: Actor, edges: string[], mode: WaitMode = 'all'): void {
  if (!edges.length) return;
  const pending = reachableWaitGraph(rt, target, edges, mode);
  try {
    assertResolvable(pending);
  } catch (error) {
    rt.emitStall('wait_cycle', { detail: errorText(error), members: [...pending.keys()] });
    throw error;
  }
}

function armWait(rt: RuntimeContext, actor: Actor, targets: Actor[], pending: string[], wakeIds: Record<string, number>, mode?: WaitMode): void {
  actor.waitingFor = new Set(pending);
  actor.waitTargets = targets.map(peer => peer.minion.id);
  actor.waitWakeIds = wakeIds;
  // Only an already-running wake can sleep without draining mail present at arm time.
  // FIFO drains are atomic, so the latest message from this waiter is sufficient.
  for (const target of targets) {
    const { id, status } = target.minion;
    if (status !== 'running' || target.wakeId !== wakeIds[id]) continue;
    const messageId = rt.mail.latestIdFrom(id, actor.minion.id);
    if (messageId) (actor.waitMailIds ??= {})[id] = messageId;
  }
  actor.waitMode = mode === 'any' ? 'any' : undefined;
  if (!actor.suspended && actor.minion.status !== 'running') actor.minion.status = 'waiting';
  emitActorWait(rt, actor, pending);
  // A new edge can expose an earlier failure to this waiter or to a manager waiting upstream.
  for (const dependency of dependencies(rt, actor)) {
    if (dependency.minion.status !== 'failed') continue;
    const manager = rt.actors.get(rt.manager(dependency.minion));
    if (manager) interruptFailedDependency(rt, manager);
  }
}

export function armActorWaitFor(
  rt: RuntimeContext,
  actor: Actor,
  waitActors: Actor[],
  waitMode: WaitMode | undefined,
  prompt: string | undefined,
  senderId: string,
): void {
  const { pendingWait, earlySettled, waitWakeIds } = planWaitTargets(waitActors, id => rt.mail.pending(id));
  clearWait(actor);
  if (prompt !== undefined) rt.enqueue(senderId, actor.minion.id, prompt);
  if (pendingWait.length && !(waitMode === 'any' && earlySettled.length > 0)) {
    armWait(rt, actor, waitActors, pendingWait, waitWakeIds, waitMode);
    return;
  }
  if (actor.minion.status === 'waiting') {
    actor.minion.status = rt.mail.pending(actor.minion.id) > 0 ? 'queued' : 'idle';
  }
  if (earlySettled.length) {
    enqueueReceipt(rt, actor.minion.id, {
      settledBy: earlySettled.map(peer => peer.minion.id), mode: waitMode ?? 'all',
      ...(pendingWait.length ? { stillActive: pendingWait } : {}),
    }, true);
  }
}

export function updateWaitMode(rt: RuntimeContext, actor: Actor, mode: WaitMode): void {
  actor.waitMode = mode === 'any' ? 'any' : undefined;
  if (actor.waitMode === 'any' && hasCompletedWake(actor)) settlePeerWaiter(rt, actor);
  else emitActorWait(rt, actor, [...actor.waitingFor!]);
}

export function waitForPeers(
  rt: RuntimeContext,
  actorRef: string,
  minionIds?: string[],
  mode: WaitMode = 'all',
): { waiting: boolean; pending: string[]; settled?: Array<{ id: string; name: string; status: string }> } {
  const actor = rt.authorize(actorRef, 'wait');
  // Resolve names once; wait edges use stable IDs.
  const actorId = actor.minion.id;
  const resolvedIds = minionIds
    ? [...new Set(minionIds.map(id => rt.liveActor(id).minion.id))]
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
  const { pendingWait: activeIds, earlySettled, waitWakeIds } = planWaitTargets(targets, id => rt.mail.pending(id));
  const settled = earlySettled.map(target => ({
    id: target.minion.id, name: target.minion.name, status: target.minion.status,
  }));
  const waiting = activeIds.length > 0 && !(mode === 'any' && settled.length > 0);
  // Replace an interrupted wait only after the new graph has been validated.
  if (waiting) checkActorWaitEdges(rt, actor, activeIds, mode);
  if (waiting || actor.suspendedWait || actor.waitingFor?.size) {
    clearWait(actor);
    if (waiting) {
      if (actor.minion.status === 'running') actor.wakeYield = 'waiting_on_peers';
      armWait(rt, actor, targets, activeIds, waitWakeIds, mode);
    } else if (actor.minion.status === 'waiting') {
      actor.minion.status = rt.mail.pending(actorId) ? 'queued' : 'idle';
    }
    rt.changed();
  }
  return { waiting, pending: activeIds, ...(settled.length ? { settled } : {}) };
}

function removeRetiredTarget(rt: RuntimeContext, waiter: Actor, target: Actor): void {
  const id = target.minion.id;
  // A completed receipt belongs to the original cohort even after retirement.
  const suspended = waiter.suspendedWait;
  if (suspended) {
    if (!suspended.waitingFor.includes(id)) return;
    suspended.waitingFor = suspended.waitingFor.filter(peer => peer !== id);
  } else if (!waiter.waitingFor?.delete(id)) return;
  const wait = suspended ?? waiter;
  const mode = wait.waitMode ?? 'all';
  wait.waitTargets = wait.waitTargets?.filter(peer => peer !== id);
  if (wait.waitWakeIds) delete wait.waitWakeIds[id];
  if (wait.waitMailIds) delete wait.waitMailIds[id];
  const remaining = [...wait.waitingFor!];
  if (!remaining.length) clearWait(waiter);
  else if (!suspended && mode === 'any') {
    // An any-wait may just have lost the only exit from an otherwise valid cycle.
    const graph = reachableWaitGraph(rt, waiter, remaining, mode);
    if (blockedWaiters(graph).has(waiter.minion.id)) suspendWait(waiter);
  }
  emitFailure(rt, waiter, id, mode, true);
  const detail = remaining.length
    ? `Remaining ${waiter.suspendedWait ? 'suspended' : 'active'} targets: ${remaining.map(peer => rt.handleOf(peer)).join(', ')}.`
    : 'The wait ended without normal completion.';
  rt.enqueue('system', waiter.minion.id, `Wait target ${target.minion.name} was retired. ${detail}`, { waitFailure: true, failedMemberId: id });
}

export function notifyPeerWaiters(rt: RuntimeContext, targetId: string, state: 'idle' | 'failed' | 'retired'): void {
  const target = rt.actors.get(targetId)!;
  if (state !== 'failed') {
    for (const waiter of rt.actors.values()) {
      if (waiter.minion.status === 'retired') continue;
      if (state === 'retired') removeRetiredTarget(rt, waiter, target);
      else if (waiter.waitingFor?.has(targetId) || waiter.suspendedWait?.waitingFor.includes(targetId)) {
        reconcileWaitProgress(rt, waiter);
      }
    }
  }
  if (state !== 'idle') {
    // Non-recursive retirement can also transfer a failed child to this manager.
    const manager = rt.actors.get(rt.manager(target.minion));
    if (manager) interruptFailedDependency(rt, manager);
  }
}

/** A receipt is final: do not re-evaluate previously settled targets by current status. */
function settlePeerWaiter(rt: RuntimeContext, waiter: Actor): void {
  const wait = waiter.suspendedWait ?? waiter;
  const mode = wait.waitMode ?? 'all';
  const pending = new Set(wait.waitingFor);
  const stillActive = [...pending];
  const settledBy = (wait.waitTargets ?? []).filter(id => !pending.has(id));
  const unclaimedBy = settledBy.filter(id => wait.waitMailIds?.[id]);
  clearWait(waiter);
  if (waiter.minion.status === 'retired') return;
  const receipt = {
    settledBy, mode, ...(stillActive.length ? { stillActive } : {}), ...(unclaimedBy.length ? { unclaimedBy } : {}),
  };
  rt.emit({ type: 'wait.settled', minionId: waiter.minion.id, data: receipt });
  enqueueReceipt(rt, waiter.minion.id, receipt);
}

function emitActorWait(rt: RuntimeContext, actor: Actor, pending: string[]): void {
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
