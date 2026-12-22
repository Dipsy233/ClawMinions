import type { AcceptanceGate, AttachmentRef, JsonObject, Message, Minion, RuntimeLimits, Usage } from '../types/index.js';
import { USER_CONTACT_ID, zeroUsage, type Actor } from './actor.js';
import type { CapabilityRegistry } from '../capability/index.js';
import type { Mailboxes } from '../mailbox/index.js';

export interface RuntimeHydrationState {
  root: string;
  registry: CapabilityRegistry;
  actors: Map<string, Actor>;
  mail: Mailboxes;
  actorUsage: Map<string, Usage>;
  gatesByOwner: Map<string, AcceptanceGate>;
  priorTouched: Map<string, Set<string>>;
  nextId: number;
  nextMessage: number;
  turns: number;
  deadlockWakeups: number;
  usage: Usage;
  phase: 'running' | 'waiting' | 'completed' | 'stopped';
  askingActors: string[];
  askingActor?: string;
  goal?: string;
  question?: string;
  output?: string;
  reason?: string;
  lastUserResponder?: string;
  userMessages: Array<{ id: string; from: string; content: string; timestamp: string; attachments?: AttachmentRef[] }>;
  interrupted: Set<string>;
  tokensExhausted: boolean;
  tokenWarned: boolean;
  limits: Required<RuntimeLimits>;
  validModels?: Set<string>;
  defaultModel?: string;
  budgetTokens(): number;
}

/** Restore a persisted state.json snapshot into a freshly constructed Runtime. */
export function restoreRuntimeState(runtime: RuntimeHydrationState, snapshot: JsonObject): void {
    runtime.root = snapshot.rootId as string;
    const minions = snapshot.minions as Minion[];
    let maxMinionNum = -1;
    const pausedMinions = new Set(Array.isArray(snapshot.pausedMinions)
      ? snapshot.pausedMinions.filter((id): id is string => typeof id === 'string')
      : []);
    const savedReplies = (snapshot.lastReplies && typeof snapshot.lastReplies === 'object' && !Array.isArray(snapshot.lastReplies))
      ? snapshot.lastReplies as Record<string, { reply?: string; sentSummary?: string; delivered?: boolean; recipients?: string[]; yieldReason?: string }>
      : undefined;
    for (const raw of minions) {
      const idMatch = raw.id.match(/^minion-(\d+)$/);
      if (idMatch) maxMinionNum = Math.max(maxMinionNum, Number(idMatch[1]));
      const expandedCaps = runtime.registry.expandGrants(raw.capabilities);
      runtime.registry.validate(expandedCaps);
      const status = raw.status === 'retired' ? 'retired' : raw.status === 'failed' ? 'failed' : 'idle';
      let model = raw.model;
      if (status !== 'retired' && runtime.validModels?.size && !runtime.validModels.has(model)) {
        const lower = model.toLowerCase();
        const ciMatch = [...runtime.validModels].find(alias => alias.toLowerCase() === lower);
        if (ciMatch) {
          model = ciMatch;
        } else if (runtime.defaultModel && runtime.validModels.has(runtime.defaultModel)) {
          model = runtime.defaultModel;
        }
      }
      const minion: Minion = {
        ...structuredClone(raw),
        model,
        capabilities: expandedCaps,
        status,
        history: structuredClone(raw.history ?? []),
      };
      const savedReply = savedReplies?.[minion.id];
      const actor: Actor = {
        minion,
        revision: 0,
        suspended: pausedMinions.has(minion.id) || status === 'failed' || Boolean(minion.lastError),
        pausedByUser: pausedMinions.has(minion.id),
        lastReply: typeof savedReply?.reply === 'string' ? savedReply.reply : minion.note,
        ...(typeof savedReply?.sentSummary === 'string' ? { lastSentSummary: savedReply.sentSummary } : {}),
        ...(typeof savedReply?.yieldReason === 'string' ? { lastYieldReason: savedReply.yieldReason } : {}),
        // Old snapshots only recorded a global delivered bit; don't replay consumed replies.
        replyRecipients: Array.isArray(savedReply?.recipients) ? new Set(savedReply.recipients)
          : savedReply?.delivered === false ? new Set() : undefined,
      };
      runtime.actors.set(minion.id, actor);
      if (status !== 'retired') runtime.mail.add(minion.id);
      runtime.actorUsage.set(minion.id, zeroUsage());
    }
    // Restore bidirectional mailbox links among live minions (and external "user" endpoint).
    for (const raw of minions) {
      const actor = runtime.actors.get(raw.id);
      if (!actor || actor.minion.status === 'retired') continue;
      for (const peerId of raw.contacts ?? []) {
        if (peerId === USER_CONTACT_ID) {
          runtime.mail.connect(raw.id, USER_CONTACT_ID);
          continue;
        }
        const peer = runtime.actors.get(peerId);
        if (peer && peer.minion.status !== 'retired') runtime.mail.connect(raw.id, peerId);
      }
    }
    if (runtime.root && runtime.actors.get(runtime.root)?.minion.status !== 'retired' && !runtime.mail.connected(runtime.root, USER_CONTACT_ID)) {
      runtime.mail.connect(runtime.root, USER_CONTACT_ID);
    }
    // Restore queued messages if present (full mailboxQueues preferred; fallback ignores clipped preview).
    let maxMsgNum = -1;
    if (snapshot.mailboxes && typeof snapshot.mailboxes === 'object' && !Array.isArray(snapshot.mailboxes)) {
      for (const [id, list] of Object.entries(snapshot.mailboxes as Record<string, unknown>)) {
        const actor = runtime.actors.get(id);
        if (!actor || actor.minion.status === 'retired' || !Array.isArray(list)) continue;
        for (const msg of list as Message[]) {
          const mMatch = msg.id?.match(/^message-(\d+)$/);
          if (mMatch) maxMsgNum = Math.max(maxMsgNum, Number(mMatch[1]));
          runtime.mail.enqueue(structuredClone(msg));
          if (actor.minion.status === 'idle' && !actor.pausedByUser) actor.minion.status = 'queued';
        }
      }
    }
    // Replay uncheckpointed in-flight messages before later queued mail. Source receipts
    // also tolerate snapshots that contain a message in both history and claimedMessages.
    if (snapshot.claimedMessages && typeof snapshot.claimedMessages === 'object' && !Array.isArray(snapshot.claimedMessages)) {
      for (const [id, list] of Object.entries(snapshot.claimedMessages as Record<string, unknown>)) {
        const actor = runtime.actors.get(id);
        if (!actor || actor.minion.status === 'retired' || !Array.isArray(list)) continue;
        const seen = new Set([
          ...actor.minion.history.flatMap(message => message.source ? [message.source.id] : []),
          ...runtime.mail.peek(id).map(message => message.id),
        ]);
        const replay: Message[] = [];
        for (const message of list as Message[]) {
          const match = message.id?.match(/^message-(\d+)$/);
          if (match) maxMsgNum = Math.max(maxMsgNum, Number(match[1]));
          if (seen.has(message.id)) continue;
          seen.add(message.id);
          replay.push(structuredClone(message));
        }
        runtime.mail.requeue(id, replay);
        if (runtime.mail.pending(id) && actor.minion.status === 'idle' && !actor.pausedByUser) actor.minion.status = 'queued';
      }
    }
    if (snapshot.wakeState && typeof snapshot.wakeState === 'object' && !Array.isArray(snapshot.wakeState)) {
      for (const [id, rawWake] of Object.entries(snapshot.wakeState as Record<string, unknown>)) {
        const actor = runtime.actors.get(id);
        if (!actor || !rawWake || typeof rawWake !== 'object' || Array.isArray(rawWake)) continue;
        const state = rawWake as Record<string, unknown>;
        if (typeof state.sequence === 'number') actor.wakeSequence = state.sequence;
        if (typeof state.lastSleepWakeId === 'number') actor.lastSleepWakeId = state.lastSleepWakeId;
      }
    }
    // Restore active org.wait / waitFor dependencies so coordinators or downstream stages stay asleep across user clarification pauses.
    if (snapshot.waitStates && typeof snapshot.waitStates === 'object' && !Array.isArray(snapshot.waitStates)) {
      for (const [id, rawWait] of Object.entries(snapshot.waitStates as Record<string, JsonObject>)) {
        const actor = runtime.actors.get(id);
        if (!actor || actor.minion.status === 'retired' || actor.pausedByUser || !rawWait || typeof rawWait !== 'object') continue;
        const wf = Array.isArray(rawWait.waitingFor)
          ? rawWait.waitingFor.filter((x): x is string => typeof x === 'string' && runtime.actors.has(x) && runtime.actors.get(x)!.minion.status !== 'retired')
          : [];
        if (!wf.length) continue;
        actor.waitingFor = new Set(wf);
        actor.waitTargets = Array.isArray(rawWait.waitTargets)
          ? rawWait.waitTargets.filter((x): x is string => typeof x === 'string')
          : [...wf];
        if (rawWait.waitWakeIds && typeof rawWait.waitWakeIds === 'object' && !Array.isArray(rawWait.waitWakeIds)) {
          actor.waitWakeIds = Object.fromEntries(Object.entries(rawWait.waitWakeIds as Record<string, unknown>)
            .filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
        }
        actor.waitMode = rawWait.waitMode === 'any' ? 'any' : undefined;
        actor.minion.status = 'waiting';
      }
    }
    if (snapshot.acceptanceGatesByOwner && typeof snapshot.acceptanceGatesByOwner === 'object' && !Array.isArray(snapshot.acceptanceGatesByOwner)) {
      for (const [ownerId, g] of Object.entries(snapshot.acceptanceGatesByOwner as Record<string, unknown>)) {
        if (g && typeof g === 'object' && !Array.isArray(g)) {
          runtime.gatesByOwner.set(ownerId, structuredClone(g as AcceptanceGate));
        }
      }
    } else if (snapshot.acceptanceGate && typeof snapshot.acceptanceGate === 'object' && !Array.isArray(snapshot.acceptanceGate)) {
      runtime.gatesByOwner.set(runtime.root, structuredClone(snapshot.acceptanceGate as AcceptanceGate));
    }
    runtime.nextId = typeof snapshot.nextId === 'number' ? Math.max(snapshot.nextId, maxMinionNum + 1) : maxMinionNum + 1;
    runtime.nextMessage = typeof snapshot.nextMessage === 'number' ? Math.max(snapshot.nextMessage, maxMsgNum + 1) : maxMsgNum + 1;
    // A running wake with checkpointed mail still has unfinished work. Give it a
    // continuation wake instead of exposing it as idle to its dependants.
    for (const raw of minions) {
      const actor = runtime.actors.get(raw.id)!;
      if (raw.status !== 'running' || actor.waitingFor?.size || runtime.mail.pending(raw.id)) continue;
      runtime.mail.enqueue({ id: `message-${runtime.nextMessage++}`, from: 'system', to: raw.id,
        content: 'Resumed interrupted wake from its persisted history. Continue the unfinished work.',
        timestamp: new Date().toISOString() });
      actor.minion.status = 'queued';
    }
    if (typeof snapshot.turns === 'number' && Number.isSafeInteger(snapshot.turns) && snapshot.turns >= 0) runtime.turns = snapshot.turns;
    if (typeof snapshot.deadlockWakeups === 'number' && Number.isSafeInteger(snapshot.deadlockWakeups)) runtime.deadlockWakeups = snapshot.deadlockWakeups;
    if (snapshot.usage && typeof snapshot.usage === 'object') {
      const u = snapshot.usage as Partial<Usage>;
      runtime.usage.inputTokens = u.inputTokens ?? 0;
      runtime.usage.outputTokens = u.outputTokens ?? 0;
      runtime.usage.totalTokens = u.totalTokens ?? 0;
      if (typeof u.cachedInputTokens === 'number') runtime.usage.cachedInputTokens = u.cachedInputTokens;
      if (typeof u.cacheWriteInputTokens === 'number') runtime.usage.cacheWriteInputTokens = u.cacheWriteInputTokens;
      if (typeof u.reasoningTokens === 'number') runtime.usage.reasoningTokens = u.reasoningTokens;
    }
    if (snapshot.usageByMinion && typeof snapshot.usageByMinion === 'object') {
      for (const [id, u] of Object.entries(snapshot.usageByMinion as Record<string, Usage>)) {
        if (runtime.actorUsage.has(id) && u) runtime.actorUsage.set(id, structuredClone(u));
      }
    }
    if (snapshot.touchedByMinion && typeof snapshot.touchedByMinion === 'object' && !Array.isArray(snapshot.touchedByMinion)) {
      for (const [id, list] of Object.entries(snapshot.touchedByMinion as Record<string, unknown>)) {
        if (!runtime.actors.has(id) || !Array.isArray(list)) continue;
        const files = list.filter((p): p is string => typeof p === 'string' && Boolean(p.trim()));
        if (files.length) runtime.priorTouched.set(id, new Set(files));
      }
    }
    const status = snapshot.status;
    runtime.phase = status === 'waiting' || status === 'completed' || status === 'stopped' ? status : 'stopped';
    if (Array.isArray(snapshot.askingActors)) {
      for (const id of snapshot.askingActors) {
        if (typeof id === 'string' && runtime.actors.has(id) && !runtime.askingActors.includes(id)) {
          runtime.askingActors.push(id);
        }
      }
    }
    if (typeof snapshot.askingActor === 'string') {
      runtime.askingActor = snapshot.askingActor;
      if (!runtime.askingActors.includes(snapshot.askingActor)) runtime.askingActors.unshift(snapshot.askingActor);
    } else if (runtime.askingActors.length) {
      runtime.askingActor = runtime.askingActors[0];
    }
    if (runtime.phase === 'waiting') {
      for (const askerId of runtime.askingActors) {
        const asking = runtime.actors.get(askerId);
        if (asking && asking.minion.status !== 'retired') asking.minion.status = 'waiting';
      }
    }
    if (typeof snapshot.goal === 'string') runtime.goal = snapshot.goal;
    if (typeof snapshot.question === 'string') runtime.question = snapshot.question;
    if (typeof snapshot.output === 'string') runtime.output = snapshot.output;
    if (typeof snapshot.reason === 'string') runtime.reason = snapshot.reason;
    if (typeof snapshot.lastUserResponder === 'string' && runtime.actors.has(snapshot.lastUserResponder)) {
      runtime.lastUserResponder = snapshot.lastUserResponder;
    }
    if (Array.isArray(snapshot.userMessages)) {
      runtime.userMessages = structuredClone(snapshot.userMessages as typeof runtime.userMessages);
    }
    if (Array.isArray(snapshot.interrupted)) {
      for (const id of snapshot.interrupted) if (typeof id === 'string') runtime.interrupted.add(id);
    }
    const usedBudget = runtime.budgetTokens();
    runtime.tokensExhausted = runtime.limits.maxTokens > 0 && usedBudget >= runtime.limits.maxTokens;
    runtime.tokenWarned = runtime.limits.warnTokens > 0 && usedBudget >= runtime.limits.warnTokens;
}
