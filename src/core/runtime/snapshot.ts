import type { AcceptanceGate, AttachmentRef, JsonObject, Message, Minion, RuntimeLimits, Usage } from '../types/index.js';
import { clip, type Actor } from './actor.js';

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
      .filter(([, a]) => a.waitingFor && a.waitingFor.size > 0)
      .map(([id, a]) => [id, {
        waitingFor: [...a.waitingFor!],
        ...(a.waitTargets ? { waitTargets: [...a.waitTargets] } : {}),
        ...(a.waitWakeIds ? { waitWakeIds: { ...a.waitWakeIds } } : {}),
        ...(a.waitMode === 'any' ? { waitMode: 'any' } : {}),
      }]),
  );
}

export function lastRepliesSnapshot(actors: Map<string, Actor>): Record<string, JsonObject> {
  return Object.fromEntries(
    [...actors.entries()]
      .filter(([, a]) => Boolean(a.lastReply || a.lastSentSummary || a.lastYieldReason))
      .map(([id, a]) => [id, {
        ...(a.lastReply ? { reply: a.lastReply } : {}),
        ...(a.lastSentSummary ? { sentSummary: a.lastSentSummary } : {}),
        ...(a.lastYieldReason ? { yieldReason: a.lastYieldReason } : {}),
        delivered: !a.replyRecipients || a.replyRecipients.size > 0,
        ...(a.replyRecipients?.size ? { recipients: [...a.replyRecipients] } : {}),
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
  limits: Required<RuntimeLimits>;
  tokenWarned: boolean;
  tokensExhausted: boolean;
  budgetTokens: number;
  deadlockWakeups: number;
  askingActor?: string;
  askingActors: string[];
  interrupted: Set<string>;
  lastUserResponder?: string;
  userMessages: Array<{ id: string; from: string; content: string; timestamp: string; attachments?: AttachmentRef[] }>;
  output?: string;
  question?: string;
  reason?: string;
}

export function buildRuntimeStateSnapshot(input: RuntimeSnapshotInput): JsonObject {
  const { actors, mail } = input;
  const queued = [...actors.keys()].flatMap(id => mail.peek(id)).slice(0, 100).map(snapshotMessagePreview);
  const mailboxes = Object.fromEntries(
    [...actors.keys()]
      .map(id => [id, mail.peek(id)] as const)
      .filter(([, msgs]) => msgs.length > 0),
  );
  const claimedMessages = Object.fromEntries(
    [...actors].filter(([, actor]) => actor.uncheckpointed?.length)
      .map(([id, actor]) => [id, structuredClone(actor.uncheckpointed!)]),
  );
  const waitStates = waitStatesSnapshot(actors);
  const touchedByMinion = touchedByMinionSnapshot([...actors.keys()], input.filesOf);
  const lastReplies = lastRepliesSnapshot(actors);
  const persistScopedGates = input.gatesByOwner.size > 1 || (input.gatesByOwner.size === 1 && !input.gatesByOwner.has(input.root));
  return {
    rootId: input.root, status: input.status, ...(input.goal ? { goal: input.goal } : {}), minions: input.minions, turns: input.turns,
    nextId: input.nextId, nextMessage: input.nextMessage,
    usage: { ...input.usage }, usageByMinion: Object.fromEntries([...input.actorUsage].map(([id, usage]) => [id, { ...usage }])),
    pendingMessages: Object.fromEntries([...actors.keys()].map(id => [id, mail.pending(id)])),
    queuedMessages: queued,
    ...(Object.keys(claimedMessages).length ? { claimedMessages } : {}),
    ...(Object.keys(mailboxes).length ? { mailboxes } : {}),
    ...(Object.keys(waitStates).length ? { waitStates } : {}),
    wakeState: Object.fromEntries([...actors].map(([id, actor]) => [id, {
      sequence: actor.wakeSequence ?? 0,
      ...(actor.lastSleepWakeId !== undefined ? { lastSleepWakeId: actor.lastSleepWakeId } : {}),
    }])),
    ...(Object.keys(touchedByMinion).length ? { touchedByMinion } : {}),
    ...(Object.keys(lastReplies).length ? { lastReplies } : {}),
    pausedMinions: [...actors.values()].filter(a => a.pausedByUser).map(a => a.minion.id),
    ...(input.effectiveGate ? { acceptanceGate: input.effectiveGate } : {}),
    ...(persistScopedGates ? { acceptanceGatesByOwner: Object.fromEntries([...input.gatesByOwner.entries()].map(([k, g]) => [k, structuredClone(g)])) } : {}),
    deadLetters: input.deadLetters.map(({ message, reason }) => ({ ...snapshotMessagePreview(message), reason })),
    limits: { ...input.limits }, budget: { tokenWarned: input.tokenWarned, tokensExhausted: input.tokensExhausted, budgetTokens: input.budgetTokens },
    deadlockWakeups: input.deadlockWakeups,
    ...(input.askingActor ? { askingActor: input.askingActor } : {}),
    ...(input.askingActors.length > 1 ? { askingActors: [...input.askingActors] } : {}),
    ...(input.interrupted.size ? { interrupted: [...input.interrupted] } : {}),
    ...(input.lastUserResponder ? { lastUserResponder: input.lastUserResponder } : {}),
    ...(input.userMessages.length ? { userMessages: structuredClone(input.userMessages) } : {}),
    output: input.output, question: input.question, reason: input.reason,
  };
}
