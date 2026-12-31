import type { AcceptanceGate, JsonObject, Message, Minion, Usage } from '../types/index.js';
import { USER_CONTACT_ID, hasPausedWake, zeroUsage, type Actor } from './actor.js';
import type { RuntimeContext } from './context.js';
import { interruptFailedDependency, reconcileWaitProgress } from './wait.js';

export interface RuntimeHydrationState extends RuntimeContext {
  priorTouched: Map<string, Set<string>>;
  nextId: number;
  nextMessage: number;
  usage: Usage;
  goal?: string;
  question?: string;
}

/** Restore live mail once, in original claim order before later arrivals. Never replay clipped previews. */
function restoreMail(runtime: RuntimeHydrationState, snapshot: JsonObject): number {
  const claims = snapshot.claimedMessages as Record<string, Message[]> | undefined;
  const queued = snapshot.mailboxes as Record<string, Message[]> | undefined;
  const attempts = snapshot.deliveryAttempts as Record<string, number> | undefined;
  let maxId = -1;
  function observe(id: string): void {
    const match = id.match(/^message-(\d+)$/);
    if (match) maxId = Math.max(maxId, Number(match[1]));
  }
  // Previously acknowledged IDs cannot be reused: the next restore would drop fresh mail.
  if (Array.isArray(snapshot.userMessages)) {
    for (const message of snapshot.userMessages) if (typeof message?.id === 'string') observe(message.id);
  }
  for (const [id, actor] of runtime.actors) {
    const lists = [claims?.[id], queued?.[id]].filter(Array.isArray);
    const seen = new Set<string>();
    for (const { source } of actor.minion.history) {
      if (typeof source?.id !== 'string') continue;
      observe(source.id);
      if (lists.length) seen.add(source.id);
    }
    if (!lists.length || actor.minion.status === 'retired') continue;
    for (const list of lists) {
      for (const message of list) {
        if (typeof message?.id !== 'string' || message.to !== id) continue;
        observe(message.id);
        if (seen.has(message.id)) continue;
        seen.add(message.id);
        runtime.mail.enqueue(message);
        const count = attempts?.[message.id];
        if (count && Number.isSafeInteger(count) && count > 0) runtime.deliveryAttempts.set(message.id, count);
      }
    }
    if (runtime.mail.pending(id) && !actor.suspended) actor.minion.status = 'queued';
  }
  // Dead letters are bounded audit previews, not deliverable messages.
  if (Array.isArray(snapshot.deadLetters)) {
    for (const entry of snapshot.deadLetters) {
      if (typeof entry?.id !== 'string' || typeof entry.content !== 'string' || typeof entry.reason !== 'string') continue;
      const { reason, ...message } = structuredClone(entry);
      observe(message.id);
      runtime.deadLetters.push({ message, reason });
    }
  }
  return maxId;
}

function restoreTouched(runtime: RuntimeHydrationState, snapshot: JsonObject): void {
  const touched = snapshot.touchedByMinion;
  if (!touched || typeof touched !== 'object' || Array.isArray(touched)) return;
  const receipts = snapshot.reportedFileIndices as JsonObject | undefined;
  for (const [id, list] of Object.entries(touched)) {
    const actor = runtime.actors.get(id);
    if (!actor || !Array.isArray(list)) continue;
    const files = list.filter((p): p is string => typeof p === 'string' && Boolean(p.trim()));
    if (!files.length) continue;
    runtime.priorTouched.set(id, new Set(files));
    const recipients = receipts?.[id];
    // Never apply positional receipts to a list shifted by malformed path entries.
    if (files.length !== list.length || !recipients || typeof recipients !== 'object' || Array.isArray(recipients)) continue;
    for (const [to, indices] of Object.entries(recipients)) {
      if (to !== USER_CONTACT_ID && !runtime.actors.has(to)) continue;
      const reported = new Set<string>(indices === 'all' ? files : []);
      if (Array.isArray(indices)) {
        for (const i of indices) {
          if (Number.isInteger(i) && i >= 0 && i < files.length) reported.add(files[i]!);
        }
      }
      if (reported.size) (actor.reportedFiles ??= new Map()).set(to, reported);
    }
  }
}

/** Validate ancestry before inserting actors. Retired managers remain part of the tree. */
function validateAncestry(rootId: string, minions: Minion[]): void {
  const parents = new Map<string, string | undefined>();
  for (const member of minions) {
    if (typeof member?.id !== 'string' || !member.id.trim()) {
      throw new Error('Invalid persisted runtime state: missing minion id');
    }
    if (parents.has(member.id)) throw new Error(`Invalid persisted runtime state: duplicate minion id ${member.id}`);
    parents.set(member.id, member.parentId ?? undefined);
  }
  if (!parents.has(rootId)) throw new Error(`Invalid persisted runtime state: missing root minion ${rootId}`);

  // Each walk marks only new nodes. Revisiting our own mark means a cycle;
  // another walk's mark means that entire suffix has already been checked.
  const visited = new Map<string, string>();
  for (const id of parents.keys()) {
    if (visited.has(id)) continue;
    let current: string | undefined = id;
    while (current !== undefined) {
      const start = visited.get(current);
      if (start === id) throw new Error(`Invalid persisted runtime state: parentId cycle at ${current}`);
      if (start !== undefined) break;
      if (!parents.has(current)) throw new Error(`Invalid persisted runtime state: unknown parentId ${current}`);
      visited.set(current, id);
      current = parents.get(current);
    }
  }
}

/** Restore a persisted state.json snapshot into a freshly constructed Runtime. */
export function restoreRuntimeState(runtime: RuntimeHydrationState, snapshot: JsonObject): void {
    const rootId = snapshot.rootId as string;
    const minions = snapshot.minions as Minion[];
    validateAncestry(rootId, minions);
    runtime.root = rootId;
    let maxMinionNum = -1;
    const pausedMinions = new Set(Array.isArray(snapshot.pausedMinions)
      ? snapshot.pausedMinions.filter((id): id is string => typeof id === 'string')
      : []);
    const registered = new Set(runtime.options.capabilities.flatMap(c => [c.name, ...(c.aliases ?? [])]));
    const hasOrgHire = runtime.registry.resolveName('org.hire') === 'hire';
    for (const raw of minions) {
      const idMatch = raw.id.match(/^minion-(\d+)$/);
      if (idMatch) maxMinionNum = Math.max(maxMinionNum, Number(idMatch[1]));
      // Migrate old org grants only at the snapshot boundary. Existing mailbox links
      // are restored separately; connect never implied general configure authority.
      const grants = raw.capabilities?.flatMap(grant => {
        if (registered.has(grant.name)) return [grant];
        if (/^(?:org\.|org__)?connect$/.test(grant.name)) return [];
        if (hasOrgHire && /^(?:org\.|org__)?spawn(?:_team)?$/.test(grant.name)) return [{ ...grant, name: 'hire' }];
        return [grant];
      });
      const expandedCaps = runtime.registry.memberGrants(grants);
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
      const minion: Minion = { ...structuredClone(raw), model, capabilities: expandedCaps, status };
      minion.history ??= [];
      // Never trust the UI projection or legacy private assistant text as runtime state.
      delete minion.retryable;
      delete minion.note;
      const actor: Actor = {
        minion,
        revision: 0,
        // A retry retains lastError until success, even though new mail already resumed it.
        suspended: pausedMinions.has(minion.id) || status === 'failed',
        pausedByUser: pausedMinions.has(minion.id),
      };
      // Pre-migration snapshots stored this control alongside private reply text. Only migrate the control.
      const legacy = (snapshot.lastReplies as Record<string, JsonObject> | undefined)?.[raw.id]?.yieldReason;
      if (legacy === 'max_steps' || legacy === 'stalled' || legacy === 'error_loop' || legacy === 'maxTokens') {
        actor.lastYieldReason = legacy;
      }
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
    const maxMsgNum = restoreMail(runtime, snapshot);
    if (snapshot.wakeState && typeof snapshot.wakeState === 'object' && !Array.isArray(snapshot.wakeState)) {
      for (const [id, rawWake] of Object.entries(snapshot.wakeState as Record<string, unknown>)) {
        const actor = runtime.actors.get(id);
        if (!actor || !rawWake || typeof rawWake !== 'object' || Array.isArray(rawWake)) continue;
        const state = rawWake as Record<string, unknown>;
        if (typeof state.sequence === 'number') actor.wakeSequence = state.sequence;
        if (typeof state.lastYieldReason === 'string') actor.lastYieldReason = state.lastYieldReason;
        if (typeof state.lastSleepWakeId === 'number') actor.lastSleepWakeId = state.lastSleepWakeId;
        if (state.forceWake === true && !actor.suspended && actor.minion.status !== 'retired') {
          actor.forceWake = true;
          actor.minion.status = 'queued';
        }
      }
    }
    if (snapshot.waitStates && typeof snapshot.waitStates === 'object' && !Array.isArray(snapshot.waitStates)) {
      const statuses = new Map(minions.map(m => [m.id, m.status]));
      const liveId = (id: unknown): id is string => typeof id === 'string' && statuses.has(id) && statuses.get(id) !== 'retired';
      const restoreWait = (value: unknown): Actor['suspendedWait'] => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return;
        const raw = value as JsonObject;
        const waitingFor = Array.isArray(raw.waitingFor) ? raw.waitingFor.filter(liveId) : [];
        if (!waitingFor.length) return;
        // The full list also records peers which slept and were subsequently retired.
        const waitTargets = Array.isArray(raw.waitTargets) ? raw.waitTargets.filter(id => statuses.has(id)) : [...waitingFor];
        const waitWakeIds: Record<string, number> = {};
        if (raw.waitWakeIds && typeof raw.waitWakeIds === 'object' && !Array.isArray(raw.waitWakeIds)) {
          for (const [id, expected] of Object.entries(raw.waitWakeIds)) {
            if (waitTargets.includes(id) && typeof expected === 'number' && Number.isSafeInteger(expected) && expected > 0) waitWakeIds[id] = expected;
          }
        }
        for (const id of waitingFor) {
          if (waitWakeIds[id] !== undefined) continue;
          const target = runtime.actors.get(id)!;
          // Legacy states without wake counters can only identify work by its recorded status/mail.
          if (target.wakeSequence === undefined && target.minion.status === 'idle' && statuses.get(id) === 'idle'
            && !target.suspended && !hasPausedWake(target) && !target.forceWake && !runtime.mail.pending(id)) continue;
          const sequence = target.wakeSequence ?? 0;
          waitWakeIds[id] = statuses.get(id) === 'idle' || statuses.get(id) === 'running' ? Math.max(1, sequence) : sequence + 1;
        }
        // Never infer a pre-wait message from a restored queue: later mail may already be present.
        let waitMailIds: Record<string, string> | undefined;
        if (raw.waitMailIds && typeof raw.waitMailIds === 'object' && !Array.isArray(raw.waitMailIds)) {
          for (const [id, messageId] of Object.entries(raw.waitMailIds)) {
            if (Object.hasOwn(waitWakeIds, id) && typeof messageId === 'string' && messageId) (waitMailIds ??= {})[id] = messageId;
          }
        }
        return { waitingFor, waitTargets, waitWakeIds, waitMailIds, ...(raw.waitMode === 'any' ? { waitMode: 'any' } : {}) };
      };
      for (const [id, raw] of Object.entries(snapshot.waitStates as Record<string, JsonObject>)) {
        const actor = runtime.actors.get(id);
        if (!actor || actor.minion.status === 'retired' || !raw || typeof raw !== 'object') continue;
        const active = restoreWait(raw);
        if (!active) {
          // A suspended wait is a record for the manager, not a reason to queue a wake.
          actor.suspendedWait = restoreWait(raw.suspendedWait);
          continue;
        }
        actor.waitingFor = new Set(active.waitingFor);
        actor.waitTargets = active.waitTargets;
        actor.waitWakeIds = active.waitWakeIds;
        actor.waitMailIds = active.waitMailIds;
        actor.waitMode = active.waitMode;
        if (!actor.suspended) actor.minion.status = 'waiting';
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
      if (raw.status !== 'running' || actor.suspended || actor.forceWake || actor.waitingFor?.size || runtime.mail.pending(raw.id)) continue;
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
    restoreTouched(runtime, snapshot);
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
    if (Array.isArray(snapshot.userMessages)) {
      runtime.userMessages = structuredClone(snapshot.userMessages as typeof runtime.userMessages);
    }
    if (Array.isArray(snapshot.interrupted)) {
      for (const id of snapshot.interrupted) if (typeof id === 'string') runtime.interrupted.add(id);
    }
    // A sleep receipt wins over a subsequent failure on the same target. Reconcile
    // every edge first, then look for failed dependencies through the restored graph.
    for (const actor of runtime.actors.values()) reconcileWaitProgress(runtime, actor);
    for (const actor of runtime.actors.values()) {
      if (actor.waitingFor?.size) interruptFailedDependency(runtime, actor);
    }
    const usedBudget = runtime.budgetTokens();
    runtime.tokensExhausted = runtime.limits.maxTokens > 0 && usedBudget >= runtime.limits.maxTokens;
    runtime.tokenWarned = runtime.limits.warnTokens > 0 && usedBudget >= runtime.limits.warnTokens;
}
