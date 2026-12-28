import { clearWait, clip, hasPausedWake, type Actor } from './actor.js';
import type { RuntimeContext } from './context.js';
import { sanitizeHistoryForRetry } from './failure-routing.js';
import type { CompactRunResult, RuntimeResult, Usage } from '../types/index.js';

/** Freeze all other live actors with queued mail or forceWake so a targeted wake does not wake the whole team. */
export function suspendOtherQueuedActors(rt: RuntimeContext, targetIds: ReadonlySet<string>, preserveWaiters = false): void {
  for (const other of rt.actors.values()) {
    const otherId = other.minion.id;
    if (targetIds.has(otherId) || other.minion.status === 'retired' || other.suspended) continue;
    if (preserveWaiters && (other.waitingFor?.size || other.suspendedWait)) continue;
    if (rt.mail.pending(otherId) > 0 || other.forceWake) {
      other.suspended = true;
      other.pausedByUser = true;
      other.forceWake = false;
      if (other.minion.status !== 'running') other.minion.status = 'idle';
    }
  }
}

export function inBudget({ limits, turns, tokensExhausted }: Pick<RuntimeContext, 'limits' | 'turns' | 'tokensExhausted'>): boolean {
  return !tokensExhausted && (limits.maxTurns === 0 || turns < limits.maxTurns);
}

/** Eligibility for both the retry command and its persisted UI projection. */
export function isActorRetryable(actor: Actor, phase: string, pendingMail: number): boolean {
  const { status, lastError, history } = actor.minion;
  if (phase === 'waiting' || actor.waitingFor?.size || actor.compacting || actor.controller
    || status === 'running' || status === 'retired' || (status === 'queued' && phase === 'running')) return false;
  return Boolean(actor.suspended || status === 'failed' || lastError || hasPausedWake(actor)
    || (phase === 'stopped' && history.length > 0 && (!actor.lastSleepWakeId || actor.lastSleepWakeId !== actor.wakeSequence))
    || (phase !== 'running' && (pendingMail > 0 || actor.forceWake)));
}

/** A user pause changes scheduling eligibility, never the pending dependencies. */
export function pauseMinion(rt: RuntimeContext, actor: Actor, reason: string): void {
  actor.forceWake = false;
  actor.suspended = true;
  actor.pausedByUser = true;
  actor.minion.status = 'idle';
  actor.minion.note = clip(`Paused: ${reason}`, 240);
  const retryable = inBudget(rt) && isActorRetryable(actor, rt.phase, rt.mail.pending(actor.minion.id));
  rt.emit({ type: 'minion.stopped', minionId: actor.minion.id, data: { reason, retryable } });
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
    pauseMinion(rt, actor, reason);
    rt.changed();
  }
  return { minionId: id, wasRunning };
}

/** Retry a paused/failed/stopped minion in place without injecting any synthetic user message into its history. */
export async function retrySingleMinion(rt: RuntimeContext, targetRef: string): Promise<RuntimeResult> {
  return (await beginRetrySingleMinion(rt, targetRef)).completion;
}

/** Reject invalid requests before changing history, mailbox suspension or run state. */
export async function beginRetrySingleMinion(
  rt: RuntimeContext,
  targetRef: string,
): Promise<{ minionId: string; completion: Promise<RuntimeResult> }> {
  if (!rt.root) throw new Error('Runtime has not started');
  const previousDrive = rt.driving;
  if ((rt.phase === 'stopped' || rt.phase === 'completed') && previousDrive) {
    await previousDrive;
    if (rt.driving) throw new Error('Another continuation is already running');
  }
  const actor = rt.liveActor(targetRef);
  const id = actor.minion.id;
  if (actor.controller || actor.minion.status === 'running' || rt.active.has(id)) {
    throw new Error(`Cannot retry minion "${actor.minion.name}" while it is running`);
  }
  if (actor.compacting) {
    throw new Error(`Cannot retry minion "${actor.minion.name}" while it is compacting`);
  }
  if (rt.phase === 'waiting' || actor.waitingFor?.size) {
    throw new Error(`Cannot retry minion "${actor.minion.name}" while waiting for a user answer or dependencies`);
  }
  if (!inBudget(rt)) {
    throw new Error('Runtime budget exhausted; raise the budget before retrying');
  }
  if (!isActorRetryable(actor, rt.phase, rt.mail.pending(id))) {
    throw new Error(`Minion "${actor.minion.name}" is idle and has no interrupted wake to retry`);
  }
  sanitizeHistoryForRetry(actor);
  actor.suspended = false;
  actor.pausedByUser = false;
  actor.stopRequested = false;
  actor.stopReason = undefined;
  delete actor.minion.lastError;
  delete actor.minion.note;
  actor.lastYieldReason = undefined;
  actor.forceWake = true;
  actor.minion.status = 'queued';
  if (rt.phase === 'stopped' || rt.phase === 'completed') {
    const previousPhase = rt.phase;
    // A retry must still let existing waiters receive this wake's completion.
    suspendOtherQueuedActors(rt, new Set([id]), true);
    rt.phase = 'running';
    rt.reason = undefined;
    rt.deadlockWakeups = 0;
    if (previousPhase === 'completed') {
      rt.output = undefined;
      rt.userMessages = [];
    }
    rt.emit({ type: 'runtime.resume', minionId: id, data: { fromStatus: previousPhase, retryTarget: id } });
  }
  rt.changed();
  rt.wakeup?.();
  return { minionId: id, completion: rt.run() };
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
  if (!inBudget(rt)) {
    return { minionId: id, applied: false, reason: 'budget_exhausted', ...(options?.resumeAfter !== undefined ? { resumed: false } : {}) };
  }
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
  const wasRetryable = isActorRetryable(actor, rt.phase, 0);
  actor.compacting = true;
  const revision = actor.revision;
  const controller = new AbortController();
  actor.compactController = controller;
  let finishCompact!: () => void;
  actor.compactDone = new Promise<void>(resolve => { finishCompact = resolve; });
  let res: CompactRunResult;
  let interrupted = false;
  let modelUsageReported = false;
  try {
    res = await rt.options.runner.compact({
      minion: rt.view(actor),
      workspace: rt.options.workspace,
      capabilities: rt.registry.definitions(actor.minion.capabilities),
      signal: controller.signal,
      yieldRequested: () => inBudget(rt) ? undefined : 'budget_exhausted',
      emit: event => {
        // Charge immediately, even if the runner later throws or the revision is invalidated.
        if ((event.type === 'model.complete' || event.type === 'model.error') && event.usage) {
          modelUsageReported = true;
          rt.addUsage(id, event.usage);
          rt.changed();
        }
        rt.emit({ model: actor.minion.model, ...event, minionId: id });
      },
      force: true,
    });
    if (!modelUsageReported && res.usage) rt.addUsage(id, res.usage);
    interrupted = actor.revision !== revision || actor.minion.status === 'retired' || controller.signal.aborted;
    if (interrupted) res = { ...res, applied: false, reason: 'interrupted' };
    if (res.applied && res.compact) actor.minion.compact = structuredClone(res.compact);
  } catch (error) {
    const usage = (error as { usage?: Usage } | undefined)?.usage;
    if (!modelUsageReported && usage) rt.addUsage(id, usage);
    throw error;
  } finally {
    if (actor.compactController === controller) actor.compactController = undefined;
    actor.compacting = false;
    actor.compactDone = undefined;
    rt.changed();
    finishCompact();
    rt.wakeup?.();
  }
  let resumed = false;
  if (options?.resumeAfter && wasRetryable && !interrupted && !actor.suspended && !actor.pausedByUser) {
    // Wait only for admission; the host can join the same drive via run().
    const accepted = await beginRetrySingleMinion(rt, id).catch(() => undefined);
    resumed = Boolean(accepted);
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
  target.lastYieldReason = undefined;
  target.systemGate = undefined;
  target.minion.history = [];
  delete target.minion.compact;
  for (const m of target.uncheckpointed ?? []) rt.deliveryAttempts.delete(m.id);
  target.uncheckpointed = undefined;
  for (const key of rt.lastTouchedByPair.keys()) {
    if (key.startsWith(`${resolvedId}->`)) rt.lastTouchedByPair.delete(key);
  }
  for (const message of rt.mail.drain(resolvedId)) rt.deadLetter(message, 'discarded by history reset');
  target.controller?.abort('history reset');
  rt.enqueue('system', resolvedId, `History reset after restore. Lesson: ${lesson}`);
  rt.emit({ type: 'history.reset', minionId: resolvedId, data: { actorId, lesson } });
  rt.changed();
}
