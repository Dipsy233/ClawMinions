import type { Capability } from './capability.js';
import type { AttachmentRef, JsonObject, Message, Usage } from './common.js';
import type { AcceptanceGate, Minion, MinionSpec, WaitMode } from './minion.js';
import type { Runner } from './runner.js';

export interface RuntimeStartOptions {
  attachments?: AttachmentRef[];
}
export interface RuntimeContinueOverrides {
  maxTokens?: number;
  warnTokens?: number;
  maxTurns?: number;
  resumedFrom?: string;
  targetId?: string;
  /** Non-empty recipient list, mutually exclusive with targetId. */
  targetIds?: string[];
  /** When targeted, pause other live minions with leftover queued mail or a pending forceWake. */
  onlyTarget?: boolean;
  attachments?: AttachmentRef[];
}
export type RuntimeStallReason = 'wait_cycle' | 'unresolved' | 'stalled';
export interface RuntimeEvent {
  type: string;
  timestamp?: string;
  minionId?: string;
  model?: string;
  durationMs?: number;
  usage?: Usage;
  data?: JsonObject;
  /** Live-only streaming event forwarded to observers (TUI/Desktop) without persisting to events.jsonl or ledger counters. */
  ephemeral?: boolean;
}
export interface Telemetry { emit(event: RuntimeEvent): void }
export interface RuntimeLimits {
  /** Lifetime minion cap; 0 (default) means unlimited. */
  maxMinions?: number;
  /** Maximum concurrently executing minion wakes (default 5; must be >= 1). */
  maxConcurrent?: number;
  /** Maximum total wakes across a run; 0 (default) means unlimited. */
  maxTurns?: number;
  /** KV-weighted token budget cap; 0 (default) means unlimited. */
  maxTokens?: number;
  /** Extra root recovery wakeups for blocked work with no schedulable actor (default 1; 0 disables). */
  maxDeadlockWakeups?: number;
  /** One-time wrap-up notice threshold in tokens; 0 disables. Defaults to 80% of maxTokens when maxTokens > 0, else 0. */
  warnTokens?: number;
}

export const DEFAULT_RUNTIME_LIMITS = Object.freeze({
  maxMinions: 0, maxConcurrent: 5, maxTurns: 0, maxTokens: 0, maxDeadlockWakeups: 1,
} satisfies Omit<Required<RuntimeLimits>, 'warnTokens'>);

export function defaultWarnTokens(maxTokens: number): number {
  return maxTokens > 0 ? Math.floor(maxTokens * 0.8) : 0;
}

export interface RuntimeResult {
  status: 'completed' | 'waiting' | 'stopped';
  output?: string;
  question?: string;
  reason?: string;
  turns: number;
  usage: Usage;
}
export interface RetireResult {
  /** Messages still queued for the retired minion(s); returned so the manager can reassign them. */
  undelivered: Message[];
  /** Messages interrupted wakes were working on (they may have acted on them partially). */
  inProgress: Message[];
  /** IDs of all minions retired by this call (target first, followed by live descendants when recursive:true). */
  retiredIds?: string[];
}
export interface SpawnOptions {
  /** Yield the caller after spawning without settling waiters as a normal sleep. */
  stepBack?: boolean;
  /** Optional acceptance gate applied atomically only after validation succeeds. */
  gate?: AcceptanceGate | null;
  /** Internal synchronous, non-throwing registration of prepared state before any member can wake. */
  onCreated?: (id: string, index: number) => void;
}
export interface SpawnTeamOptions extends SpawnOptions {
  /** Automatically connect all spawned batch members as mutual mailbox contacts (default true). */
  linkPeers?: boolean;
  /** Shared team mission & contracts stamped onto every member in this team. */
  brief?: string;
}
/** Capability plugins depend on this port, never the concrete runtime. */
export interface RuntimePort {
  readonly rootId: string;
  /** Metadata-only reads skip cloning history and compaction state; history is returned empty. */
  list(options?: { includeHistory?: boolean }): Minion[];
  get(id: string, options?: { includeHistory?: boolean }): Minion;
  spawn(actorId: string, spec: MinionSpec, options?: SpawnOptions): Promise<Minion>;
  spawnTeam(actorId: string, specs: MinionSpec[], options?: SpawnTeamOptions): Promise<Minion[]>;
  configure(actorId: string, targetId: string, patch: Partial<MinionSpec>, options?: { gate?: AcceptanceGate | null }): Promise<Minion>;
  retire(actorId: string, targetId: string, options?: { recursive?: boolean }): Promise<RetireResult>;
  send(fromId: string, toId: string, content: string, metadata?: JsonObject, options?: { attachments?: AttachmentRef[] }): void;
  /** Post-enqueue statuses keyed by caller-provided recipient references. Legacy ports may omit the result. */
  sendMany(fromId: string, toIds: string[], content: string, metadata?: JsonObject, options?: { attachments?: AttachmentRef[]; preserveContent?: boolean }): Record<string, string> | void;
  wait(actorId: string, minionIds?: string[], mode?: WaitMode): { waiting: boolean; pending: string[]; settled?: Array<{ id: string; name: string; status: string }> };
  /** Mark the caller's current wake as a normal completion. */
  sleep(actorId: string): { sleeping: true; wakeId: number };
  getGate(): AcceptanceGate | undefined;
  setGate(actorId: string, gate: AcceptanceGate | null): void;
  askUser(actorId: string, question: string): void;
  complete(actorId: string, output: string): void;
  resetHistory(actorId: string, targetId: string, lesson: string): void;
  activateCapabilities(actorId: string, selector: { bundle?: string; names?: string[] }): { activated: Array<{ name: string; description: string }> };
  /** Queue a non-preemptive user message to a live minion (defaults to rootId) without aborting in-flight steps. */
  sendFromUser?(content: string, targetId?: string, attachments?: AttachmentRef[]): Message;
  sendFromUser?(content: string, targetIds: string[], attachments?: AttachmentRef[]): Message[];
}
export interface RuntimeOptions {
  workspace: string;
  runner: Runner;
  capabilities: Capability[];
  /** Enable built-in send for all members. Resumes also require the saved run to opt in. */
  defaultSend?: boolean;
  telemetry?: Telemetry;
  limits?: RuntimeLimits;
  /** Optional list of configured model aliases; if supplied, start/spawn/configure reject unknown aliases immediately. */
  validModels?: string[];
  /** Optional per-alias hints (description / relative cost) passed to delegating minions. */
  modelHints?: Record<string, string>;
  /** Optional catalog of enabled skills exposed to minions holding skill.load. */
  availableSkills?: Array<{ name: string; description: string }>;
  /** Optional objective workspace-change provider: returns relative paths written/edited by a minion. */
  touchedFiles?: (minionId: string) => string[];
  /** Optional concise top-level workspace overview injected once on root's first wake step. */
  workspaceOverview?: string;
  /** Optional default model alias used during hydrate() to migrate retired/removed aliases on live minions. */
  defaultModel?: string;
  /** Optional combined global/project AGENTS.md instructions injected into every minion's shared system prompt prefix. */
  agentsInstructions?: string;
  /**
   * Concurrency enforcement scope for `limits.maxConcurrent`:
   * - `'wake'` (default): bounds concurrently executing minion wakes in Runtime (preserves direct Runtime contract/tests).
   * - `'request'`: minions wake and run tools freely while all LLM requests share the global FIFO request concurrency queue.
   */
  concurrencyScope?: 'request' | 'wake';
  /** If supplied, runtime persists transparent org snapshot after state changes. */
  persistState?: (state: JsonObject) => void | Promise<void>;
}
export interface SnapshotAdapter {
  capture(label?: string, signal?: AbortSignal): Promise<string>;
  restore(id: string, signal?: AbortSignal, paths?: string[]): Promise<void>;
  diff(id: string, signal?: AbortSignal): Promise<string>;
}

