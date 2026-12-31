import { USER_CONTACT_ID, errorText, type Actor } from './actor.js';
import { bindCapabilityPort } from './capability-port.js';
import { inBudget, isActorRetryable, pauseMinion } from './member-controls.js';
import type { RuntimeContext } from './context.js';
import { routeMinionFailure } from './failure-routing.js';
import { budgetTokensOf } from './limits.js';
import { capacityStatusText, runnerBudgetStatus } from './notices.js';
import { buildTeamSummary, formatAwaitedBy } from './team-summary.js';
import { isWaitingOnPeers, notifyPeerWaiters } from './wait.js';
import type {
  ChatMessage,
  JsonObject,
  Message,
  Minion,
  RunnerErrorKind,
  RuntimeEvent,
} from '../types/index.js';

/** Execute one scheduled minion wake from mailbox drain through settlement and sleep. */
export async function executeActorWake(rt: RuntimeContext, actor: Actor): Promise<void> {
  // An earlier slot can reconfigure a peer between reservation and this microtask.
  if (rt.phase !== 'running' || rt.tokensExhausted || !rt.schedulable(actor)) {
    rt.turns--;
    return;
  }
  const id = actor.minion.id;
  const wasForceWake = actor.forceWake === true;
  actor.forceWake = false;
  const messages = rt.mail.drain(id);
  if (!wasForceWake && messages.length === 0) {
    rt.turns--;
    return;
  }
  const revision = actor.revision;
  const controller = new AbortController();
  actor.controller = controller;
  actor.claimed = messages;
  actor.uncheckpointed = messages;
  actor.wakeYield = undefined;
  actor.wakeSequence = (actor.wakeSequence ?? 0) + 1;
  actor.wakeId = actor.wakeSequence;
  actor.sleepRequested = false;
  if (actor.systemGate === undefined && actor.minion.history.length === 0) {
    actor.systemGate = rt.getGate() ?? null;
  }
  delete actor.minion.standby;
  actor.minion.status = 'running';
  const started = Date.now();
  rt.emit({
    type: 'minion.wake',
    minionId: id,
    model: actor.minion.model,
    data: { wakeId: actor.wakeId, messageCount: messages.length },
  });
  rt.changed();
  let modelUsageReported = false;
  let responsesAfterLimit = 0;
  let resultYieldReason: string | undefined;
  let actorStepTokens = 0;
  const interrupted = (): boolean => rt.phase === 'stopped' || (rt.tokensExhausted && rt.phase === 'running');
  const current = (): boolean => revision === actor.revision && actor.minion.status !== 'retired';
  const ownsWake = (): boolean => current() && actor.controller === controller;
  const active = (): boolean => ownsWake() && !controller.signal.aborted && !actor.sleepRequested && !actor.wakeYield;
  const assertActive = (readOnly = false): void => {
    controller.signal.throwIfAborted();
    if (!ownsWake()) throw new Error('This wake is no longer active');
    if (!readOnly && (actor.sleepRequested || actor.wakeYield)) {
      throw new Error(`This wake already yielded (${actor.wakeYield ?? 'sleep'})`);
    }
  };
  const emit = (event: RuntimeEvent): void => {
    if (actor.controller !== controller) return;
    if ((event.type === 'model.complete' || event.type === 'model.error') && event.usage) {
      modelUsageReported = true;
      actorStepTokens = budgetTokensOf(event.usage);
      rt.addUsage(id, event.usage);
      if (rt.tokensExhausted && ++responsesAfterLimit >= 2) controller.abort('maxTokens');
      rt.changed();
    }
    rt.emit({ model: actor.minion.model, ...event, minionId: id });
  };
  const persistHistory = (history: ChatMessage[]): void => {
    actor.minion.history = structuredClone(history);
    const persisted = new Set(history.map(m => m.source?.id));
    if (actor.uncheckpointed) {
      for (const m of actor.uncheckpointed) {
        if (persisted.has(m.id)) rt.deliveryAttempts.delete(m.id);
      }
      actor.uncheckpointed = actor.uncheckpointed.filter(m => !persisted.has(m.id));
    }
  };
  let failure: { error: string; errorKind?: RunnerErrorKind } | undefined;
  try {
    const runtime = bindCapabilityPort(rt, id, assertActive);
    const context = {
      get minion() { return rt.view(actor); },
      get userIsContact() { return rt.mail.connected(id, USER_CONTACT_ID); },
      get managerName() {
        return actor.minion.parentId ? rt.handleOf(rt.manager(actor.minion)) : undefined;
      },
      get managerIsContact() {
        return actor.minion.parentId ? rt.mail.connected(id, rt.manager(actor.minion)) : undefined;
      },
      formatActor: (actorRef: string) => rt.handleOf(actorRef),
      messages,
      history: structuredClone(actor.minion.history),
      // Read live capabilities so configure() / activate_tools take effect before the next model request.
      get capabilities() {
        const live = rt.actors.get(id);
        return live ? rt.registry.definitions(live.minion.capabilities) : [];
      },
      workspace: rt.options.workspace,
      signal: controller.signal,
      emit,
      yieldRequested: () => actor.wakeYield ?? (!actor.sleepRequested && rt.tokensExhausted ? 'maxTokens' : undefined),
      compactRequested: () => {
        if (!active() || !actor.compactRequested) return false;
        actor.compactRequested = false;
        return true;
      },
      sleepRequested: (): boolean => actor.sleepRequested === true,
      drainMessages: (): Message[] => {
        if (!active() || !rt.mail.pending(id)) return [];
        const incoming = rt.mail.drain(id);
        if (incoming.length) {
          actor.claimed = [...(actor.claimed ?? []), ...incoming];
          actor.uncheckpointed = [...(actor.uncheckpointed ?? []), ...incoming];
          rt.emit({ type: 'mailbox.drain', minionId: id, data: { pending: rt.mail.pending(id) } });
          rt.changed();
        }
        return incoming;
      },
      checkpoint: (history: ChatMessage[], _text?: string, compact?: Minion['compact'] | null): void => {
        if (!ownsWake()) return;
        persistHistory(history);
        if (compact === null) delete actor.minion.compact;
        else if (compact) actor.minion.compact = structuredClone(compact);
        rt.changed();
      },
      teamSummary: (contactsOnly = false): string | undefined => buildTeamSummary({
        actor,
        actors: rt.actors,
        root: rt.root,
        connected: (leftId, rightId) => rt.mail.connected(leftId, rightId),
        resolveName: name => rt.registry.resolveName(name),
        filesOf: minionId => rt.filesOf(minionId),
      }, contactsOnly),
      awaitedBy: (): string[] | undefined => formatAwaitedBy(rt.actors, id),
      capacityStatus: (): string | undefined => capacityStatusText({
        canHire: actor.minion.capabilities.some(g => rt.registry.resolveName(g.name) === 'hire'),
        active: rt.active.size,
        maxConcurrent: rt.limits.maxConcurrent,
        concurrencyScope: rt.concurrencyScope,
        maxMinions: rt.limits.maxMinions,
        actorsCount: rt.actors.size,
        maxTurns: rt.limits.maxTurns,
        turns: rt.turns,
        maxTokens: rt.limits.maxTokens,
        tokenWarned: rt.tokenWarned,
        budgetTokens: rt.budgetTokens(),
      }),
      budgetStatus: (): string | undefined => runnerBudgetStatus({
        tokenWarned: rt.tokenWarned,
        used: rt.budgetTokens(),
        warnTokens: rt.limits.warnTokens,
        maxTokens: rt.limits.maxTokens,
        stepEst: Math.max(actorStepTokens, rt.lastRequestTokens, 1),
      }),
      get availableModels() {
        return rt.validModels ? [...rt.validModels] : undefined;
      },
      get modelHints() {
        return rt.modelHints ? { ...rt.modelHints } : undefined;
      },
      get availableSkills() {
        return rt.availableSkills?.map(skill => ({ ...skill }));
      },
      get deferredBundles() {
        const bundles = rt.registry.deferredBundles(actor.minion.capabilities);
        return bundles.length ? bundles : undefined;
      },
      get delegableBundles() {
        return rt.registry.delegableBundles(actor.minion.capabilities);
      },
      get acceptanceGate() {
        return rt.getGate();
      },
      ...(actor.systemGate !== undefined ? { initialAcceptanceGate: actor.systemGate } : {}),
      ...(id === rt.root && rt.options.workspaceOverview ? { workspaceOverview: rt.options.workspaceOverview } : {}),
      ...(rt.options.agentsInstructions ? { agentsInstructions: rt.options.agentsInstructions } : {}),
      invoke: async (name: string, args: JsonObject, options?: { draft: string }): Promise<unknown> => {
        assertActive();
        if (name !== 'org.ask_user' || rt.phase !== 'waiting') rt.assertRunning();
        const capability = rt.registry.require(rt.liveActor(id).minion.capabilities, name);
        return capability.execute(args, {
          minionId: id,
          draft: options?.draft,
          requireCapability: name => {
            assertActive();
            rt.registry.require(rt.liveActor(id).minion.capabilities, name);
          },
          receivedAttachment: matches => {
            assertActive();
            const claimed = actor.claimed ?? [];
            for (let i = claimed.length - 1; i >= 0; i--) {
              const ref = claimed[i]!.attachments?.find(item => matches({ ...item }));
              if (ref) return structuredClone(ref);
            }
            const history = actor.minion.history;
            for (let i = history.length - 1; i >= 0; i--) {
              const ref = history[i]!.source?.attachments?.find(item => matches({ ...item }));
              if (ref) return structuredClone(ref);
            }
            return undefined;
          },
          workspace: rt.options.workspace,
          signal: controller.signal,
          runtime,
          emit: event => { if (ownsWake()) rt.emit({ ...event, minionId: id, model: actor.minion.model }); },
        });
      },
    };
    const result = await rt.options.runner.run(context);
    if (result.usage && !modelUsageReported) rt.addUsage(id, result.usage);
    if (current()) {
      // An explicit history also acknowledges inputs by source when a wake fails.
      // A history-less successful runner consumes the initial AND mid-wake mail.
      if (result.history) persistHistory(result.history);
      else if (result.error === undefined && !controller.signal.aborted) {
        for (const message of actor.uncheckpointed ?? []) {
          rt.deliveryAttempts.delete(message.id);
          actor.minion.history.push({
            role: 'user' as const, content: `[${message.from}] ${message.content}`,
            source: {
              id: message.id, from: message.from,
              ...(message.attachments?.length ? { attachments: structuredClone(message.attachments) } : {}),
            },
          });
        }
        if (result.text !== undefined) actor.minion.history.push({ role: 'assistant', content: result.text });
        actor.uncheckpointed = [];
      }
      if (result.compact === null) delete actor.minion.compact;
      else if (result.compact) actor.minion.compact = structuredClone(result.compact);
      resultYieldReason = result.yieldReason;
      if (!controller.signal.aborted) {
        if (result.error !== undefined) failure = { error: result.error, errorKind: result.errorKind };
        else if (id !== rt.root && (result.yieldReason === 'stalled' || result.yieldReason === 'error_loop')) {
          failure = {
            error: `Wake paused (${result.yieldReason}): minion failed to make progress across consecutive steps`,
            errorKind: 'task_blocked',
          };
        } else {
          delete actor.minion.lastError;
        }
      }
    }
    if (result.usage) rt.emit({ type: 'minion.usage', minionId: id, model: actor.minion.model, usage: result.usage });
  } catch (error) {
    if (current() && !controller.signal.aborted) failure = { error: errorText(error) };
  } finally {
    const wakeYield = actor.wakeYield;
    const aborted = controller.signal.aborted;
    const stoppedByUser = actor.stopRequested && aborted;
    const handBack = actor.uncheckpointed ?? [];
    const waitingOnUser = rt.isWaiting() && (rt.askingActor === id || rt.askingActors.includes(id));
    // Only the authorized wake action counts; the runner's sleepRequested flag is not authority.
    const normalSleep = current() && actor.sleepRequested && !failure && !aborted && !actor.suspended
      && !isWaitingOnPeers(actor) && !waitingOnUser && !wakeYield && (!resultYieldReason || resultYieldReason === 'maxTokens');
    if (actor.controller === controller) {
      actor.controller = undefined;
      actor.claimed = undefined;
      actor.uncheckpointed = undefined;
      actor.wakeYield = undefined;
      actor.sleepRequested = false;
      actor.stopRequested = false;
    }
    if (current()) {
      if (aborted && handBack.length) rt.mail.requeue(id, handBack);
      if (stoppedByUser) {
        pauseMinion(rt, actor, actor.stopReason ?? 'Stopped by user');
      } else {
        if (failure) {
          actor.pausedByUser = false;
          routeMinionFailure(rt, actor, failure.error, handBack, failure.errorKind);
        } else if (!aborted) {
          // A non-control return is not completion, even when the runner invents a yield reason.
          actor.lastYieldReason = normalSleep || wakeYield ? undefined
            : ['maxTokens', 'max_steps', 'stalled', 'error_loop'].includes(resultYieldReason ?? '') ? resultYieldReason : 'returned';
          if ((normalSleep || wakeYield === 'stepped_back') && rt.mail.pending(id)) {
            const remaining = rt.mail.peek(id);
            if (remaining.every(m => m.from === 'system' && m.metadata?.transientNotice === true)) rt.mail.drain(id);
          }
        }
        // A checkpoint can consume the entire inbox before a global interruption.
        // Preserve the wake itself so resume also drives non-root members.
        if (interrupted() && !failure && !normalSleep && !wakeYield && !isWaitingOnPeers(actor) && !rt.mail.pending(id)) {
          actor.forceWake = true;
        }
        actor.minion.status = actor.suspended
          ? (actor.pausedByUser ? 'idle' : 'failed')
          : (waitingOnUser || isWaitingOnPeers(actor))
            ? 'waiting'
            : (rt.mail.pending(id) || actor.forceWake) ? 'queued' : 'idle';
        if (actor.minion.status === 'failed') notifyPeerWaiters(rt, id, 'failed');
      }
      if (normalSleep) actor.lastSleepWakeId = actor.wakeId;
    }
    actor.stopReason = undefined;
    const pending = rt.mail.pending(id);
    const retryable = inBudget(rt) && isActorRetryable(actor, rt.phase, pending);
    const data = { wakeId: actor.wakeId, pending, status: actor.minion.status, retryable };
    if (normalSleep) {
      rt.emit({ type: 'minion.sleep', minionId: id, durationMs: Date.now() - started, data: { ...data, normal: true } });
      notifyPeerWaiters(rt, id, 'idle');
    } else {
      const reason = failure ? 'failed' : stoppedByUser ? 'stopped' : !current() ? 'superseded'
        : aborted ? 'aborted' : wakeYield ?? resultYieldReason ?? 'returned';
      rt.emit({ type: 'minion.wake.end', minionId: id, durationMs: Date.now() - started, data: { ...data, normal: false, reason } });
    }
    rt.changed();
  }
}
