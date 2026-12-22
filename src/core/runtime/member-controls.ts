import { clearWait, clip, type Actor } from './actor.js';
import type { RuntimeContext } from './context.js';
import { clearFailureAlertsForModel, sanitizeHistoryForRetry } from './failure-routing.js';
import type { Minion, RuntimeResult, Usage } from '../types/index.js';

/** Freeze all other live actors with queued mail or forceWake so a targeted wake does not wake the whole team. */
export function suspendOtherQueuedActors(rt: RuntimeContext, targetIds: ReadonlySet<string>): void {
  for (const other of rt.actors.values()) {
    const otherId = other.minion.id;
    if (targetIds.has(otherId) || other.minion.status === 'retired' || other.suspended) continue;
    if (rt.mail.pending(otherId) > 0 || other.forceWake) {
      other.suspended = true;
      other.pausedByUser = true;
      other.forceWake = false;
      if (other.minion.status !== 'running') other.minion.status = 'idle';
    }
  }
}

function isActorRetryable(rt: RuntimeContext, actor: Actor, includeQueuedMail: boolean): boolean {
  return Boolean(
    actor.suspended
    || actor.pausedByUser
    || actor.minion.status === 'failed'
    || Boolean(actor.minion.lastError)
    || (rt.phase === 'stopped' && actor.minion.history.length > 0)
    || actor.lastYieldReason === 'max_steps'
    || actor.lastYieldReason === 'stalled'
    || actor.lastYieldReason === 'error_loop'
    || (includeQueuedMail && rt.mail.pending(actor.minion.id) > 0),
  );
}

/** Stop only one live minion without cancelling teammates or terminating the runtime. */
export function stopSingleMinion(
  rt: RuntimeContext,
  targetRef: string,
  reason = 'Stopped by user',
): { minionId: string; wasRunning: boolean } {
  if (!rt.root) throw new Error('Runtime has not started');
  const actor = rt.liveActor(targetRef);
  const id = actor.minion.id;
  const wasRunning = Boolean(actor.controller);
  actor.forceWake = false;
  actor.compactRequested = false;
  actor.compactController?.abort(reason);
  if (actor.controller) {
    actor.stopRequested = true;
    actor.stopReason = reason;
    actor.controller.abort(reason);
  } else {
    clearWait(actor);
    actor.suspended = true;
    actor.pausedByUser = true;
    actor.minion.status = 'idle';
    actor.minion.note = clip(`Paused: ${reason}`, 240);
    rt.emit({ type: 'minion.stopped', minionId: id, data: { reason } });
    rt.changed();
  }
  return { minionId: id, wasRunning };
}

/** Retry a paused/failed/stopped minion in place without injecting any synthetic user message into its history. */
export async function retrySingleMinion(rt: RuntimeContext, targetRef: string): Promise<RuntimeResult> {
  if (!rt.root) throw new Error('Runtime has not started');
  const actor = rt.liveActor(targetRef);
  const id = actor.minion.id;
  if (actor.controller || actor.minion.status === 'running' || rt.active.has(id)) {
    throw new Error(`Cannot retry minion "${actor.minion.name}" while it is running`);
  }
  if (actor.compacting) {
    throw new Error(`Cannot retry minion "${actor.minion.name}" while it is compacting`);
  }
  if (!isActorRetryable(rt, actor, true)) {
    throw new Error(`Minion "${actor.minion.name}" is idle and has no interrupted wake to retry`);
  }
  sanitizeHistoryForRetry(actor);
  actor.suspended = false;
  actor.pausedByUser = false;
  actor.stopRequested = false;
  actor.stopReason = undefined;
  delete actor.minion.lastError;
  actor.lastYieldReason = undefined;
  clearFailureAlertsForModel(rt.notifiedFailureKeys, actor.minion.model);
  clearWait(actor);
  actor.forceWake = true;
  actor.minion.status = 'queued';
  if (rt.phase === 'stopped' || rt.phase === 'completed') {
    if (rt.driving) await rt.driving;
    const previousPhase = rt.phase;
    suspendOtherQueuedActors(rt, new Set([id]));
    rt.phase = 'running';
    rt.output = undefined;
    rt.reason = undefined;
    rt.deadlockWakeups = 0;
    if (previousPhase === 'completed') rt.userMessages = [];
    rt.emit({ type: 'runtime.resume', minionId: id, data: { fromStatus: previousPhase, retryTarget: id } });
    rt.changed();
    return rt.run();
  }
  rt.changed();
  rt.wakeup?.();
  return rt.driving ?? rt.run();
}

/** Manually compact a live minion's context (immediately when idle, or before the next model step when running). */
export async function compactSingleMinion(
  rt: RuntimeContext,
  targetRef: string,
  options?: { resumeAfter?: boolean },
): Promise<{ minionId: string; applied: boolean; queued?: boolean; before?: number; after?: number; reason?: string; resumed?: boolean }> {
  if (!rt.root) throw new Error('Runtime has not started');
  const actor = rt.liveActor(targetRef);
  const id = actor.minion.id;
  if (actor.controller || actor.minion.status === 'running' || rt.active.has(id)) {
    actor.compactRequested = true;
    return { minionId: id, applied: false, queued: true, reason: 'queued_for_next_step' };
  }
  if (!rt.options.runner.compact) {
    return { minionId: id, applied: false, reason: 'unsupported' };
  }
  if (actor.compacting) {
    return { minionId: id, applied: false, reason: 'already_compacting' };
  }
  const wasRetryable = isActorRetryable(rt, actor, false);
  actor.compacting = true;
  const revision = actor.revision;
  const controller = new AbortController();
  actor.compactController = controller;
  let finishCompact!: () => void;
  actor.compactDone = new Promise<void>(resolve => { finishCompact = resolve; });
  let res: { compact: Minion['compact'] | null; usage?: Usage; applied: boolean; before?: number; after?: number; reason?: string };
  let interrupted = false;
  try {
    res = await rt.options.runner.compact({
      minion: rt.view(actor),
      workspace: rt.options.workspace,
      capabilities: rt.registry.definitions(actor.minion.capabilities),
      signal: controller.signal,
      emit: event => rt.emit({ model: actor.minion.model, ...event, minionId: id }),
      force: true,
    });
    if (res.usage) rt.addUsage(id, res.usage);
    interrupted = actor.revision !== revision || actor.minion.status === 'retired' || controller.signal.aborted;
    if (interrupted) res = { ...res, applied: false, reason: 'interrupted' };
    if (res.applied && res.compact) {
      actor.minion.compact = structuredClone(res.compact);
      rt.changed();
    }
  } finally {
    if (actor.compactController === controller) actor.compactController = undefined;
    actor.compacting = false;
    actor.compactDone = undefined;
    finishCompact();
    rt.wakeup?.();
  }
  let resumed = false;
  if (options?.resumeAfter === true) {
    if (
      wasRetryable
      && !interrupted
      && actor.revision === revision
      && !actor.suspended
      && !actor.pausedByUser
      && actor.minion.status !== 'retired'
      && !actor.controller
      && actor.minion.status !== 'running'
      && !rt.active.has(id)
      && isActorRetryable(rt, actor, true)
    ) {
      // Prepare retry synchronously so caller/await runtime.run() immediately observes running/queued state;
      // only report resumed:true if scheduling actually succeeded without synchronous rejection.
      let rejected = false;
      void retrySingleMinion(rt, id).catch(() => { rejected = true; });
      resumed = !rejected && (actor.forceWake === true || actor.minion.status === 'queued' || actor.minion.status === 'running' || rt.active.has(id));
    }
  }
  return {
    minionId: id,
    applied: res.applied,
    ...(res.before !== undefined ? { before: res.before } : {}),
    ...(res.after !== undefined ? { after: res.after } : {}),
    ...(res.reason !== undefined ? { reason: res.reason } : {}),
    ...(options?.resumeAfter !== undefined ? { resumed } : {}),
  };
}

/** Reset a managed minion's history and discard its pending mail after a snapshot restore. */
export function resetMemberHistory(rt: RuntimeContext, actorRef: string, targetId: string, lesson: string): void {
  const actorId = rt.authorize(actorRef, 'restore').minion.id;
  const target = rt.managed(actorId, targetId);
  const resolvedId = target.minion.id;
  target.revision++;
  target.compactController?.abort('history reset');
  clearWait(target);
  target.lastReply = undefined;
  target.replyRecipients = undefined;
  target.lastSentSummary = undefined;
  target.lastYieldReason = undefined;
  target.systemGate = undefined;
  target.minion.history = [];
  target.uncheckpointed = undefined;
  delete target.minion.compact;
  for (const key of rt.lastTouchedByPair.keys()) {
    if (key.startsWith(`${resolvedId}->`)) rt.lastTouchedByPair.delete(key);
  }
  for (const message of rt.mail.drain(resolvedId)) rt.deadLetter(message, 'discarded by history reset');
  target.controller?.abort('history reset');
  rt.enqueue('system', resolvedId, `History reset after restore. Lesson: ${lesson}`);
  rt.emit({ type: 'history.reset', minionId: resolvedId, data: { actorId, lesson } });
  rt.changed();
}
