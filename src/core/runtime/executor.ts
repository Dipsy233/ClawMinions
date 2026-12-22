import { USER_CONTACT_ID, clip, errorText, type Actor } from './actor.js';
import type { RuntimeContext } from './context.js';
import { clearFailureAlertsForModel, routeMinionFailure } from './failure-routing.js';
import { budgetTokensOf } from './limits.js';
import { capacityStatusText, runnerBudgetStatus } from './notices.js';
import { buildTeamSummary, formatAwaitedBy } from './team-summary.js';
import { MAX_REPLY_CHARS, clipWithNotice, isWaitingOnPeers } from './waiting.js';
import type {
  ChatMessage,
  JsonObject,
  Message,
  Minion,
  RunnerErrorKind,
  RuntimeEvent,
  Usage,
} from '../types/index.js';

/** Execute one scheduled minion wake from mailbox drain through settlement and sleep. */
export async function executeActorWake(rt: RuntimeContext, actor: Actor): Promise<void> {
  // An earlier slot can reconfigure a peer between reservation and this microtask.
  if (rt.phase !== 'running' || !rt.schedulable(actor)) {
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
  actor.sentInWake = new Set();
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
    data: { messages: messages.length, concurrent: rt.active.size },
  });
  rt.changed();
  let modelUsageReported = false;
  let responsesAfterLimit = 0;
  let actorStepTokens = 0;
  const emit = (event: RuntimeEvent): void => {
    if ((event.type === 'model.complete' || event.type === 'model.error') && event.usage) {
      modelUsageReported = true;
      actorStepTokens = budgetTokensOf(event.usage);
      rt.addUsage(id, event.usage);
      if (rt.tokensExhausted && ++responsesAfterLimit >= 2) controller.abort('maxTokens');
      rt.changed();
    }
    rt.emit({ model: actor.minion.model, ...event, minionId: id });
  };
  const current = (): boolean => revision === actor.revision && actor.minion.status !== 'retired';
  let failure: { error: string; handBack: Message[]; errorKind?: RunnerErrorKind } | undefined;
  try {
    const context = {
      get minion() { return rt.view(actor); },
      get managerName() {
        const parentId = actor.minion.parentId;
        return parentId ? (rt.actors.get(parentId)?.minion.name ?? parentId) : undefined;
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
      yieldRequested: () => rt.tokensExhausted ? 'maxTokens' : actor.wakeYield,
      compactRequested: () => {
        if (!actor.compactRequested) return false;
        actor.compactRequested = false;
        return true;
      },
      sleepRequested: (): boolean => actor.sleepRequested === true,
      drainMessages: (): Message[] => {
        if (!current() || !rt.mail.pending(id)) return [];
        const incoming = rt.mail.drain(id);
        if (incoming.length) {
          actor.claimed = [...(actor.claimed ?? []), ...incoming];
          actor.uncheckpointed = [...(actor.uncheckpointed ?? []), ...incoming];
          rt.changed();
        }
        return incoming;
      },
      checkpoint: (history: ChatMessage[], text?: string, compact?: Minion['compact'] | null): void => {
        if (!current()) return;
        actor.minion.history = structuredClone(history);
        const persisted = new Set(actor.minion.history.map(m => m.source?.id).filter((x): x is string => Boolean(x)));
        actor.uncheckpointed = actor.uncheckpointed?.filter(m => !persisted.has(m.id));
        if (text?.trim()) actor.minion.note = clip(text.trim(), 240);
        if (compact === null) delete actor.minion.compact;
        else if (compact) actor.minion.compact = structuredClone(compact);
        rt.changed();
      },
      teamSummary: (): string | undefined => buildTeamSummary({
        actor,
        actors: rt.actors,
        root: rt.root,
        pending: minionId => rt.mail.pending(minionId),
        connected: (leftId, rightId) => rt.mail.connected(leftId, rightId),
        resolveName: name => rt.registry.resolveName(name),
        filesOf: minionId => rt.filesOf(minionId),
      }),
      awaitedBy: (): string[] | undefined => formatAwaitedBy(rt.actors, id),
      capacityStatus: (): string | undefined => capacityStatusText({
        canSpawn: actor.minion.capabilities.some(g => {
          const c = rt.registry.resolveName(g.name);
          return c === 'spawn' || c === 'spawn_team';
        }),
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
        canReplyUser: (
          rt.mail.connected(id, USER_CONTACT_ID)
          && actor.minion.capabilities.some(g => rt.registry.resolveName(g.name) === 'send')
        ) || actor.minion.capabilities.some(g => g.name === 'org.complete'),
      }),
      get availableModels() {
        return rt.validModels ? [...rt.validModels] : undefined;
      },
      get modelHints() {
        return rt.modelHints;
      },
      get availableSkills() {
        return rt.availableSkills;
      },
      get deferredBundles() {
        const bundles = rt.registry.deferredBundles(actor.minion.capabilities);
        return bundles.length ? bundles : undefined;
      },
      get acceptanceGate() {
        return rt.getGate();
      },
      ...(actor.systemGate !== undefined ? { initialAcceptanceGate: actor.systemGate } : {}),
      ...(id === rt.root && rt.options.workspaceOverview ? { workspaceOverview: rt.options.workspaceOverview } : {}),
      ...(rt.options.agentsInstructions ? { agentsInstructions: rt.options.agentsInstructions } : {}),
      invoke: async (name: string, args: JsonObject): Promise<unknown> => {
        controller.signal.throwIfAborted();
        if (name !== 'org.ask_user' || rt.phase !== 'waiting') rt.assertRunning();
        const capability = rt.registry.require(rt.liveActor(id).minion.capabilities, name);
        return capability.execute(args, {
          minionId: id,
          workspace: rt.options.workspace,
          signal: controller.signal,
          runtime: rt.asPort(),
          emit: event => rt.emit({ ...event, minionId: id, model: actor.minion.model }),
        });
      },
    };
    const result = await rt.options.runner.run(context);
    if (result.usage && !modelUsageReported) rt.addUsage(id, result.usage);
    if (current()) {
      // Returned history holds the consumed messages and every completed step, even when the wake failed.
      actor.minion.history = result.history ? structuredClone(result.history) : [
        ...actor.minion.history,
        ...messages.map(message => ({ role: 'user' as const, content: `[${message.from}] ${message.content}`, source: { id: message.id, from: message.from } })),
        ...(result.text === undefined ? [] : [{ role: 'assistant' as const, content: result.text }]),
      ];
      const persisted = new Set(actor.minion.history.map(m => m.source?.id).filter((x): x is string => Boolean(x)));
      actor.uncheckpointed = actor.uncheckpointed?.filter(m => !persisted.has(m.id));
      if (result.compact === null) delete actor.minion.compact;
      else if (result.compact) actor.minion.compact = structuredClone(result.compact);
      actor.lastYieldReason = result.yieldReason;
      if (result.text?.trim()) {
        const trimmed = result.text.trim();
        actor.minion.note = clip(trimmed, 240);
        actor.lastReply = clipWithNotice(trimmed, MAX_REPLY_CHARS);
        actor.replyRecipients = actor.sentInWake ?? new Set();
      } else if (actor.lastSentSummary) {
        actor.lastReply = actor.lastSentSummary;
        actor.replyRecipients = actor.sentInWake ?? new Set();
      } else {
        actor.lastReply = undefined;
        actor.replyRecipients = undefined;
      }
      if (result.error !== undefined && !controller.signal.aborted) {
        failure = { error: result.error, handBack: [], errorKind: result.errorKind };
      } else if (
        !controller.signal.aborted
        && id !== rt.root
        && (result.yieldReason === 'stalled' || result.yieldReason === 'error_loop')
      ) {
        failure = {
          error: `Wake paused (${result.yieldReason}): minion failed to make progress across consecutive steps`,
          handBack: [],
          errorKind: 'task_blocked',
        };
      } else if (result.error === undefined) {
        delete actor.minion.lastError;
        clearFailureAlertsForModel(rt.notifiedFailureKeys, actor.minion.model);
      }
      if (controller.signal.aborted && !actor.stopRequested && rt.isWaiting() && id !== rt.askingActor && !rt.askingActors.includes(id)) {
        const unpersisted = (actor.claimed ?? messages).filter(m => !persisted.has(m.id));
        if (unpersisted.length) rt.mail.requeue(id, unpersisted);
      }
    }
    if (result.usage) rt.emit({ type: 'minion.usage', minionId: id, model: actor.minion.model, usage: result.usage });
  } catch (error) {
    // A throwing runner committed no history, so its messages are handed back rather than lost.
    if (!controller.signal.aborted) failure = { error: errorText(error), handBack: current() ? messages : [] };
    else if (!actor.stopRequested && rt.isWaiting() && id !== rt.askingActor && !rt.askingActors.includes(id) && current()) {
      rt.mail.requeue(id, messages);
    }
  } finally {
    const stoppedByUser = Boolean(actor.stopRequested && controller.signal.aborted);
    const stopReason = actor.stopReason ?? 'Stopped by user';
    if (actor.controller === controller) {
      actor.controller = undefined;
      actor.claimed = undefined;
      actor.uncheckpointed = undefined;
      actor.wakeYield = undefined;
      actor.sentInWake = undefined;
      actor.stopRequested = false;
      actor.stopReason = undefined;
    }
    if (stoppedByUser && current()) {
      actor.suspended = true;
      actor.pausedByUser = true;
      actor.forceWake = false;
      actor.minion.status = 'idle';
      actor.minion.note = clip(`Paused: ${stopReason}`, 240);
      rt.emit({ type: 'minion.stopped', minionId: id, data: { reason: stopReason } });
    } else {
      if (failure) {
        actor.pausedByUser = false;
        routeMinionFailure(rt, actor, failure.error, failure.handBack, failure.errorKind);
      }
      if (current()) {
        // Drop unread transient system notices (like budget.warning) when a wake ends cleanly, so a finished
        // worker does not wake a second time only to read a stale warning and stay pending for waiters.
        if (!failure && !actor.suspended && !rt.isWaiting()) {
          const remaining = rt.mail.peek(id);
          if (remaining.length > 0 && remaining.every(m => m.from === 'system' && m.metadata?.transientNotice === true)) {
            rt.mail.drain(id);
          }
        }
        const waitingOnUser = rt.isWaiting() && (rt.askingActor === id || rt.askingActors.includes(id));
        actor.minion.status = actor.suspended
          ? (actor.pausedByUser ? 'idle' : 'failed')
          : (waitingOnUser || isWaitingOnPeers(actor))
            ? 'waiting'
            : (rt.mail.pending(id) || actor.forceWake) ? 'queued' : 'idle';
        if (actor.minion.status === 'failed') rt.notifyWaiters(id, 'failed');
        else if (actor.sleepRequested && !actor.pausedByUser) {
          actor.lastSleepWakeId = actor.wakeId;
          rt.notifyWaiters(id, 'idle');
        }
      }
    }
    if (actor.sleepRequested && !stoppedByUser && !failure) {
      rt.emit({ type: 'minion.sleep', minionId: id, durationMs: Date.now() - started,
        data: { wakeId: actor.wakeId, normal: true } });
    } else {
      rt.emit({ type: 'minion.wake.end', minionId: id, durationMs: Date.now() - started,
        data: { wakeId: actor.wakeId, normal: false, reason: failure ? 'failed' : stoppedByUser ? 'stopped' : actor.wakeYield ?? 'returned' } });
    }
    actor.sleepRequested = false;
    rt.changed();
  }
}
