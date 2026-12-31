import type { CapabilityDefinition } from './capability.js';
import type { ChatMessage, CompactState, JsonObject, Message, Usage } from './common.js';
import type { AcceptanceGate, Minion } from './minion.js';
import type { RuntimeEvent } from './runtime.js';

export interface RunnerContext {
  minion: Readonly<Minion>;
  messages: Message[];
  history: ChatMessage[];
  capabilities: CapabilityDefinition[];
  workspace: string;
  signal: AbortSignal;
  invoke(name: string, args: JsonObject, options?: { draft: string }): Promise<unknown>;
  emit(event: RuntimeEvent): void;
  /** Reason to stop starting new model requests in this wake (e.g. token budget), else undefined. */
  yieldRequested?(): string | undefined;
  /** Drain messages that arrived after this wake started (e.g. budget warnings or teammate replies). */
  drainMessages?(): Message[];
  /** True after this wake explicitly invoked the sleep capability. */
  sleepRequested?(): boolean;
  /** Persist completed step history mid-wake so state.json stays observable if interrupted. */
  checkpoint?(history: ChatMessage[], text?: string, compact?: CompactState | null): void;
  /** Live user link, independent of send. Avoids copying the full minion history at dispatch. */
  readonly userIsContact?: boolean;
  /** Live teammates or, on an unchanged step, only the extra teammate contact handles. */
  teamSummary?(contactsOnly?: boolean): string | undefined;
  /** Live peers currently awaiting this minion's settlement via waitFor or org.wait, if any. */
  awaitedBy?(): string[] | undefined;
  /** Current team-wide scheduling limits for actors that can launch members, separate from token warnings. */
  capacityStatus?(): string | undefined;
  /** Live remaining token budget notice once warnTokens has been crossed (undefined before warning). */
  budgetStatus?(): string | undefined;
  /** Configured model aliases available for hire/configure, if known by the runtime. */
  availableModels?: string[];
  /** Optional per-alias hints (description / relative cost) shown to delegating minions. */
  modelHints?: Record<string, string>;
  /** Summary of deferred capability bundles held by this minion (zero prompt tax until activated or delegated). */
  deferredBundles?: Array<{ bundle: string; count: number; tools: string[] }>;
  /** Registered bundles the member can delegate in full, irrespective of activation. */
  readonly delegableBundles?: string[];
  /** Summary of enabled skills whose full instructions can be loaded via skill.load. */
  availableSkills?: Array<{ name: string; description: string }>;
  /** Active objective acceptance criteria, if configured. */
  acceptanceGate?: Readonly<AcceptanceGate>;
  /** Gate snapshot frozen at the start of this minion's history so messages[0] never mutates across wakes. */
  initialAcceptanceGate?: Readonly<AcceptanceGate> | null;
  /** Optional display handle of this minion's manager (parent), used in AI-facing prompts instead of raw parentId. */
  managerName?: string;
  /** A fallback manager after retirement need not be a direct contact. */
  managerIsContact?: boolean;
  /** Optional resolver translating internal actor IDs (e.g. "minion-0") to AI-facing handles (e.g. "orchestrator"). */
  formatActor?: (id: string) => string;
  /** Optional poll callback returning true once when a manual compact is requested mid-wake. */
  compactRequested?: () => boolean;
  /** Optional concise top-level workspace overview attached once on root's initial step. */
  workspaceOverview?: string;
  /** Optional combined global/project AGENTS.md instructions injected into the shared system prompt prefix. */
  agentsInstructions?: string;
}
export type RunnerErrorKind = 'transient_infra' | 'global_config' | 'task_blocked';
export interface RunnerResult {
  compact?: CompactState | null;
  text?: string;
  history?: ChatMessage[];
  usage?: Usage;
  /** Wake failed after the returned history/usage; the runtime commits both and reports the error. */
  error?: string;
  /** Structured failure class so runtime can separate infra retries/global config faults from task-level blockers. */
  errorKind?: RunnerErrorKind;
  /** Non-normal wake pause reason (e.g. 'stalled', 'error_loop', 'max_steps') so waiters/managers distinguish incomplete wakes. */
  yieldReason?: string;
  /** True only when the member explicitly invoked sleep during this wake. */
  sleepRequested?: boolean;
}
export interface CompactRunContext {
  minion: Readonly<Minion>;
  workspace: string;
  capabilities: CapabilityDefinition[];
  signal: AbortSignal;
  emit: (event: RuntimeEvent) => void;
  /** Recheck the live budget after waiting for a model slot. */
  yieldRequested?(): string | undefined;
  force?: boolean;
}
export interface CompactRunResult {
  compact: CompactState | null;
  usage?: Usage;
  applied: boolean;
  before?: number;
  after?: number;
  reason?: string;
}
export interface Runner {
  run(context: RunnerContext): Promise<RunnerResult>;
  compact?(context: CompactRunContext): Promise<CompactRunResult>;
}
