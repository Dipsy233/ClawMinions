import type { CapabilityGrant } from './capability.js';
import type { ChatMessage, CompactState, JsonObject } from './common.js';

export type WaitMode = 'all' | 'any';
/** Acceptance criteria for the team, not automatic run-completion checks. */
export interface AcceptanceGate {
  /** Relative workspace files expected to exist and be non-empty. */
  requiredFiles?: string[];
  /** Regex patterns expected not to match required or touched files. */
  forbiddenPatterns?: string[];
  /** Relative path/glob patterns enforced by workspace write/edit tools. */
  protectedPaths?: string[];
  /** SHA-256 digests of matching protected files recorded when the gate was set. */
  protectedDigests?: Record<string, string>;
  /** Suggested workspace verification command; the scheduler does not execute it. */
  command?: string;
}
export interface MinionSpec {
  name: string;
  /** Optional shared team charter / interface contract injected at the top of the member's static system prompt. */
  brief?: string;
  instructions: string;
  model: string;
  /** Optional relative POSIX path/glob write boundary (prefix "!" to exclude, e.g. ["packages/query", "!*.test.mjs"]). */
  writablePaths?: string[];
  /** Omitted or empty grants leave only the host's enabled member defaults. */
  capabilities?: CapabilityGrant[];
  /** Optional ID or unique name of a live managed minion to assign as this minion's manager (parentId) and default contact. */
  manager?: string;
  contacts?: string[];
  /** Controls initial activation: 'now' (default) wakes immediately; 'standby' stays idle (0 tokens) until messaged. */
  start?: 'now' | 'standby';
  /** Peer IDs or unique names whose current work must end in normal sleep before waking. Messages are independent. */
  waitFor?: string[];
  /** 'all' (default) wakes once every waitFor peer settles; 'any' wakes as soon as the first waitFor peer settles. */
  waitMode?: WaitMode;
  initialMessage?: string;
  metadata?: JsonObject;
}
export interface Minion extends MinionSpec {
  capabilities: CapabilityGrant[];
  compact?: CompactState;
  id: string;
  parentId?: string;
  status: string;
  history: ChatMessage[];
  /** Runtime-managed: true when spawned with start:'standby' and never woken yet (persisted across state.json). */
  standby?: boolean;
  /** Computed for persisted views, not restored as control state. */
  retryable?: boolean;
  /** Runtime-managed control status, never a copy of private assistant text. */
  note?: string;
  /** Runtime-managed: error of the last failed wake; cleared by the next successful wake. */
  lastError?: string;
}
