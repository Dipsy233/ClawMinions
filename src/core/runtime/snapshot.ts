import type { AcceptanceGate, AttachmentRef, JsonObject, Message, Minion, RuntimeLimits, Usage } from '../types/index.js';
import { clip, type Actor } from './actor.js';
import { inBudget, isActorRetryable } from './member-controls.js';

/** Compact message preview persisted in state.json (full mailboxes are kept separately, bounded by the caller). */
export const snapshotMessagePreview = (message: Message): JsonObject => ({
  id: message.id,
  from: message.from,
  to: message.to,
  content: clip(message.content, 300),
  ...(message.attachments?.length ? { attachments: structuredClone(message.attachments) } : {}),
});

export function waitStatesSnapshot(actors: Map<string, Actor>): Record<string, JsonObject> {
  return Object.fromEntries(
    [...actors.entries()]
      .filter(([, a]) => (a.waitingFor && a.waitingFor.size > 0) || a.suspendedWait)
      .map(([id, a]) => [id, {
        waitingFor: [...(a.waitingFor ?? [])],
        ...(a.waitTargets ? { waitTargets: [...a.waitTargets] } : {}),
        ...(a.waitWakeIds ? { waitWakeIds: { ...a.waitWakeIds } } : {}),
        ...(a.waitMode === 'any' ? { waitMode: 'any' } : {}),
        ...(a.suspendedWait ? { suspendedWait: {
          waitingFor: [...a.suspendedWait.waitingFor], waitTargets: [...a.suspendedWait.waitTargets],
          waitWakeIds: { ...a.suspendedWait.waitWakeIds }, ...(a.suspendedWait.waitMode ? { waitMode: a.suspendedWait.waitMode } : {}),
        } } : {}),
      }]),
  );
}

export function touchedByMinionSnapshot(actorIds: string[], filesOf: (id: string) => string[]): Record<string, string[]> {
  return Object.fromEntries(
    actorIds
      .map(id => [id, filesOf(id)] as const)
      .filter(([, files]) => files.length > 0),
  );
}

export interface RuntimeSnapshotInput {
  root: string;
  defaultSend: boolean;
  status: string;
  goal?: string;
  minions: Minion[];
  turns: number;
  nextId: number;
  nextMessage: number;
  usage: Usage;
  actorUsage: Map<string, Usage>;
  mail: { pending(id: string): number; peek(id: string): Message[] };
  actors: Map<string, Actor>;
  filesOf(id: string): string[];
  gatesByOwner: Map<string, AcceptanceGate>;
  effectiveGate?: AcceptanceGate;
  deadLetters: Array<{ message: Message; reason: string }>;
  deliveryAttempts: ReadonlyMap<string, number>;
  limits: Required<RuntimeLimits>;
  tokenWarned: boolean;
  tokensExhausted: boolean;
  budgetTokens: number;
  deadlockWakeups: number;
  askingActor?: string;
  askingActors: string[];
  interrupted: Set<string>;
  userMessages: Array<{ id: string; from: string; content: string; timestamp: string; attachments?: AttachmentRef[] }>;
  output?: string;
  question?: string;
  reason?: string;
}

export function buildRuntimeStateSnapshot(input: RuntimeSnapshotInput): JsonObject {
  const { actors, mail } = input;
  const mailboxes: Record<string, Message[]> = {};
  const claimedMessages: Record<string, Message[]> = {};
  const deliveryAttempts: Record<string, number> = {};
  const queued: JsonObject[] = [];
  // Only pending messages can be handed back again. Do not retain counts for acknowledged mail.
  const recordAttempt = (message: Message): void => {
    const count = input.deliveryAttempts.get(message.id);
    if (count) deliveryAttempts[message.id] = count;
  };
  for (const [id, actor] of actors) {
    const pending = mail.peek(id);
    if (pending.length) mailboxes[id] = pending;
    for (const message of pending) {
      if (queued.length < 100) queued.push(snapshotMessagePreview(message));
      recordAttempt(message);
    }
    if (actor.uncheckpointed?.length) {
      claimedMessages[id] = structuredClone(actor.uncheckpointed);
      actor.uncheckpointed.forEach(recordAttempt);
    }
  }
  const withinBudget = inBudget(input);
  const minions = input.minions.map(minion => ({
    ...minion,
    retryable: withinBudget && isActorRetryable(actors.get(minion.id)!, input.status, mail.pending(minion.id)),
  }));
  const waitStates = waitStatesSnapshot(actors);
  const touchedByMinion = touchedByMinionSnapshot([...actors.keys()], input.filesOf);
  const persistScopedGates = input.gatesByOwner.size > 1 || (input.gatesByOwner.size === 1 && !input.gatesByOwner.has(input.root));
  return {
    rootId: input.root, status: input.status, ...(input.goal ? { goal: input.goal } : {}), minions, turns: input.turns,
    ...(input.defaultSend && { defaultSend: true }),
    nextId: input.nextId, nextMessage: input.nextMessage,
    usage: { ...input.usage }, usageByMinion: Object.fromEntries([...input.actorUsage].map(([id, usage]) => [id, { ...usage }])),
    pendingMessages: Object.fromEntries([...actors.keys()].map(id => [id, mail.pending(id)])),
    queuedMessages: queued,
    ...(Object.keys(claimedMessages).length ? { claimedMessages } : {}),
    ...(Object.keys(mailboxes).length ? { mailboxes } : {}),
    ...(Object.keys(deliveryAttempts).length ? { deliveryAttempts } : {}),
    ...(Object.keys(waitStates).length ? { waitStates } : {}),
    wakeState: Object.fromEntries([...actors].map(([id, actor]) => [id, {
      sequence: actor.wakeSequence ?? 0,
      ...(actor.forceWake ? { forceWake: true } : {}),
      ...(actor.lastYieldReason ? { lastYieldReason: actor.lastYieldReason } : {}),
      ...(actor.lastSleepWakeId !== undefined ? { lastSleepWakeId: actor.lastSleepWakeId } : {}),
    }])),
    ...(Object.keys(touchedByMinion).length ? { touchedByMinion } : {}),
    pausedMinions: [...actors.values()].filter(a => a.pausedByUser || a.stopRequested).map(a => a.minion.id),
    ...(input.effectiveGate ? { acceptanceGate: input.effectiveGate } : {}),
    ...(persistScopedGates ? { acceptanceGatesByOwner: Object.fromEntries([...input.gatesByOwner.entries()].map(([k, g]) => [k, structuredClone(g)])) } : {}),
    deadLetters: input.deadLetters.map(({ message, reason }) => ({ ...snapshotMessagePreview(message), reason })),
    limits: { ...input.limits }, budget: { tokenWarned: input.tokenWarned, tokensExhausted: input.tokensExhausted, budgetTokens: input.budgetTokens },
    deadlockWakeups: input.deadlockWakeups,
    ...(input.askingActor ? { askingActor: input.askingActor } : {}),
    ...(input.askingActors.length > 1 ? { askingActors: [...input.askingActors] } : {}),
    ...(input.interrupted.size ? { interrupted: [...input.interrupted] } : {}),
    ...(input.userMessages.length ? { userMessages: structuredClone(input.userMessages) } : {}),
    output: input.output, question: input.question, reason: input.reason,
  };
}
