import type { AcceptanceGate, Message, Minion, Usage, WaitMode } from '../types/index.js';

export const ORG_CAP_NAMES = new Set([
  'members', 'hire', 'configure', 'retire', 'send', 'wait', 'sleep',
  'snapshot', 'diff', 'restore', 'notify_user',
]);
export const isOrgCap = (name: string): boolean => ORG_CAP_NAMES.has(name) || name.startsWith('org.');

export const USER_CONTACT_ID = 'user';

/**
 * suspended: the last wake failed; the minion sleeps until it receives a new message.
 * claimed: messages taken by the running wake (returned as in-progress work if it is retired).
 */
export type Actor = {
  minion: Minion;
  revision: number;
  controller?: AbortController;
  compactController?: AbortController;
  compactDone?: Promise<void>;
  suspended?: boolean;
  /** True when suspended due to an explicit user stop/isolation rather than a runner error. */
  pausedByUser?: boolean;
  /** Set while an explicit stopMinion() abort is in flight for the current controller. */
  stopRequested?: boolean;
  stopReason?: string;
  /** Allows a zero-mail in-place retry wake without injecting synthetic user input. */
  forceWake?: boolean;
  /** Set when manual compactMinion() is requested while this actor is running. */
  compactRequested?: boolean;
  /** Re-entrancy guard for idle manual compactMinion(). */
  compacting?: boolean;
  claimed?: Message[];
  /** Claimed messages not yet represented by a persisted history checkpoint. */
  uncheckpointed?: Message[];
  /** Paths already included in outbound deltas, keyed by recipient ID (including user). */
  reportedFiles?: Map<string, Set<string>>;
  wakeYield?: string;
  wakeId?: number;
  wakeSequence?: number;
  sleepRequested?: boolean;
  lastSleepWakeId?: number;
  waitingFor?: Set<string>;
  waitTargets?: string[];
  waitWakeIds?: Record<string, number>;
  /** Last queued mail from this waiter at arm time; retained on settled edges only if still unclaimed at sleep. */
  waitMailIds?: Record<string, string>;
  waitMode?: WaitMode;
  suspendedWait?: {
    waitingFor: string[]; waitTargets: string[]; waitWakeIds: Record<string, number>;
    waitMailIds?: Record<string, string>; waitMode?: WaitMode;
  };
  lastYieldReason?: string;
  /** Frozen acceptanceGate snapshot at history start (null = no gate in messages[0]) to keep KV cache intact across wakes. */
  systemGate?: AcceptanceGate | null;
};

export const zeroUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });

/** Statuses that still count as active work when a waiter checks whether its targets settled. */
export const ACTIVE_WAIT_STATUSES = new Set(['running', 'queued', 'waiting']);

/** An idle actor paused by a runner limit still has unfinished work. */
export function hasPausedWake(actor: Actor): boolean {
  return actor.lastYieldReason === 'max_steps' || actor.lastYieldReason === 'maxTokens'
    || actor.lastYieldReason === 'returned' || actor.lastYieldReason === 'stalled' || actor.lastYieldReason === 'error_loop';
}
/** Hand-backs of the same message after failed wakes before it becomes a dead letter. */
export const MAX_DELIVERY_ATTEMPTS = 3;

export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
export const clip = (text: string, size: number): string => text.length > size ? `${text.slice(0, size)}…` : text;

export function clearWait(actor: Actor): void {
  actor.suspendedWait = undefined;
  actor.waitingFor = undefined;
  actor.waitTargets = undefined;
  actor.waitWakeIds = undefined;
  actor.waitMailIds = undefined;
  actor.waitMode = undefined;
}
