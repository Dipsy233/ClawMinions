/** Minimal replaceable boundaries. No provider SDK, filesystem, process or Git imports. */
export type JsonObject = Record<string, unknown>;
export interface CapabilityGrant {
  name: string;
  delegable: boolean;
  /** When true, the minion holds & can delegate this capability, but its tool schema is omitted until activated via cap.activate. */
  deferred?: boolean;
}
export interface AttachmentRef {
  /** Stable identifier: "<sha256>.<ext>" for staged attachments, or "<sha256>" / relative key for workspace attachments. */
  id: string;
  /** 'staged' lives in .clawminions/attachments/<sha2>/<sha256>.<ext>; 'workspace' references a relative workspace file zero-copy. */
  kind: 'workspace' | 'staged';
  /** 'attachment://<sha256>.<ext>' for staged attachments, or relative POSIX workspace path for workspace attachments. */
  uri: string;
  mime: string;
  bytes: number;
  sha256: string;
  width?: number;
  height?: number;
  name?: string;
  caption?: string;
}
export interface AttachmentResolver {
  /** Stage raw image bytes into content-addressed .clawminions/attachments/<sha2>/<sha256>.<ext>. */
  stageBytes?(bytes: Uint8Array, options?: { name?: string; caption?: string; mime?: string }): Promise<AttachmentRef>;
  /** Stage an external file path or reference an in-workspace file zero-copy. */
  resolveInput?(inputPath: string, options?: { caption?: string; signal?: AbortSignal }): Promise<AttachmentRef>;
  /** Resolve a workspace path or attachment://<sha256>.<ext> URI into AttachmentRef metadata (validates magic bytes & limits). */
  inspect(uri: string, signal?: AbortSignal): Promise<AttachmentRef | undefined>;
  /** Lazily hydrate an AttachmentRef into a data URL (data:<mime>;base64,...) for LLM wire transmission (with LRU cache). */
  toDataUrl(ref: AttachmentRef, options?: { signal?: AbortSignal; maxBase64Bytes?: number }): Promise<string>;
  /** Read raw bytes + mime for serving previews (e.g. LAN GET /v1/attachments/:id). */
  readBytes?(idOrUri: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; mime: string; sha256: string; name?: string } | undefined>;
}
export interface Message {
  id: string;
  from: string;
  to: string;
  content: string;
  timestamp: string;
  metadata?: JsonObject;
  attachments?: AttachmentRef[];
}
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
  /** Optional provider cryptographic signature (e.g. Gemini thoughtSignature) replayed on multi-step tool turns. */
  thoughtSignature?: string;
}
export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } }
  | { type: 'image_ref'; ref: AttachmentRef; detail?: 'auto' | 'low' | 'high' };
export interface CompactConfig {
  enabled?: boolean;
  thresholdPercent?: number;
  maxRequests?: number;
}
export const DEFAULT_COMPACT = { enabled: true, thresholdPercent: 90, maxRequests: 0 } as const;
export interface CompactState {
  /** History length at the last successful compaction, including the retained tail. */
  requestStart?: number;
  version: 1;
  /** Exclusive boundary in the complete, append-only member history. */
  end: number;
  digest: string;
  summary: string;
}
export interface CapabilityContentResult {
  /** Structured content returned by a tool and projected into model history without flattening media into text. */
  kind: 'content';
  content: string;
  contentParts: ChatContentPart[];
}
export interface ChatMessage {
  /** Local inbox provenance, never a provider message field. */
  source?: { id: string; from: string };
  /** Original length before the first appended runtime status. */
  bodyLength?: number;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  /** Optional structured multimodal parts (text + image_url) sent when present; content remains plain-text fallback/summary. */
  contentParts?: ChatContentPart[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  /** Optional model-emitted reasoning text preserved within a multi-step tool turn. */
  reasoningContent?: string;
  /** Optional protocol-tagged replay metadata (e.g. Anthropic signed thinking blocks, OpenAI Responses reasoning items). */
  providerData?: JsonObject;
}
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Prompt tokens served from provider cloud KV prefix cache (cache read/hit), when reported. */
  cachedInputTokens?: number;
  /** Prompt tokens written into provider cloud KV cache (cache creation/write), when reported. */
  cacheWriteInputTokens?: number;
  /** Internal reasoning tokens included in output, when reported. */
  reasoningTokens?: number;
}
export interface CapabilityDefinition {
  name: string;
  description: string;
  parameters: JsonObject;
  /** Only the built-in wake-ending tool is active for every member. */
  readonly builtinSleep?: true;
  /** Built-in contact delivery. Exposed to runners only when enabled as a member default. */
  readonly builtinSend?: true;
  /** Read-only capabilities may execute concurrently within a contiguous batch. */
  readOnly?: boolean;
  /** Optional bundle/namespace name (e.g. "github", "browser") for grouped delegation and lazy discovery. */
  bundle?: string;
}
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
  /** Compact one-line summary of live teammates when >1 minion exists, avoiding redundant org.list calls. */
  teamSummary?(): string | undefined;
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
export interface Runner {
  run(context: RunnerContext): Promise<RunnerResult>;
  compact?(context: CompactRunContext): Promise<CompactRunResult>;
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
export interface CapabilityContext {
  minionId: string;
  /** One-shot text supplied by the runner outside model-controlled arguments. */
  draft?: string;
  workspace: string;
  signal: AbortSignal;
  runtime: RuntimePort;
  emit(event: RuntimeEvent): void;
}
export interface Capability extends CapabilityDefinition {
  /** Optional alternate/legacy names normalized to `name` by CapabilityRegistry (never sent in model tool schemas). */
  aliases?: readonly string[];
  execute(args: JsonObject, context: CapabilityContext): Promise<unknown>;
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

export interface ModelConfig {
  model: string;
  /** Wire API protocol for this alias (default 'openai-chat'; accepts 'openaichat', 'openairesponses', 'anthropicmessages', 'google-gemini', etc.). */
  protocol?: string;
  /** Optional short routing hint (e.g. speed, strength, cost tier) exposed to delegating minions. */
  description?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  inputCostPerMillion?: number;
  /** Optional discounted rate per 1M cloud KV-cached input tokens; unset unless configured in models JSON. */
  cachedInputCostPerMillion?: number;
  /** Optional rate per 1M cloud KV-cache write/creation tokens; defaults to inputCostPerMillion when omitted. */
  cacheWriteCostPerMillion?: number;
  outputCostPerMillion?: number;
  headers?: Record<string, string>;
  /** Use SSE streaming (default true) to avoid gateway idle timeouts on long responses. */
  stream?: boolean;
  /** Optional max output token cap per request (required by anthropic-messages, where omitted defaults to 8192). */
  maxTokens?: number;
  /** Optional model context window size in tokens; guides wire history folding threshold when configured. */
  contextWindowTokens?: number;
  /** Optional provider-defined thinking/reasoning level bound to this alias ("none" or omitted sends none). */
  thinkingLevel?: string;
  /** Request field receiving thinkingLevel (defaults per protocol when omitted, e.g. reasoning_effort on openai-chat). */
  thinkingField?: string;
  /** Provider-specific request fields merged into the wire request body. */
  requestOptions?: JsonObject;
}

export type ModelErrorKind =
  | 'rate_limit'
  | 'timeout'
  | 'stream_idle'
  | 'connection'
  | 'length'
  | 'context_length'
  | 'auth'
  | 'quota'
  | 'upstream';

export interface ModelRetryInfo {
  /** 1-based retry number (the first request is not a retry). */
  attempt: number;
  maxRetries: number;
  delayMs: number;
  error: string;
  status?: number;
  kind?: ModelErrorKind;
}
export interface ModelStreamDelta {
  kind: 'thinking' | 'text' | 'tool';
  text: string;
}
export interface ModelQueueInfo {
  /** 1-based FIFO position in the request queue when waiting began. */
  position: number;
  /** Number of currently in-flight model requests. */
  active: number;
  /** Active global request concurrency limit. */
  limit: number;
}
export interface ModelRequest {
  /** Optional output ceiling for a tool-free context summary. */
  summaryTokens?: number;
  model: string;
  messages: ChatMessage[];
  capabilities: CapabilityDefinition[];
  signal?: AbortSignal;
  /** Optional stable cache routing key forwarded to providers that support prompt_cache_key (e.g. OpenAI). */
  cacheKey?: string;
  /** First index in messages (including system) eligible for reasoning replay, inclusive. */
  replayFrom?: number;
  /** After acquiring a slot, before first serialization. May append to messages or throw to cancel without retry. */
  beforeDispatch?(): void;
  /** Synchronous cancellation/budget gate after queue acquisition, before every HTTP attempt (including retries). Must not mutate the request. */
  checkDispatch?(): void;
  /** Called if the request waits in the global FIFO concurrency queue before starting HTTP transmission. */
  onQueued?(info: ModelQueueInfo): void;
  /** Called once a concurrency slot is acquired and HTTP transmission is starting (after queueing). */
  onAcquired?(): void;
  /** Called before each backoff sleep when an adapter retries a transient failure. */
  onRetry?(info: ModelRetryInfo): void;
  /** Optional streaming callback for reasoning, text and generated tool name/argument chunks. */
  onDelta?(delta: ModelStreamDelta): void;
}
export interface ModelResponse {
  /** A provider pause still needs continuation. Its text cannot end a wake or become a draft. */
  continuation?: boolean;
  message: ChatMessage;
  usage: Usage;
  /** HTTP attempts used, including retries. */
  attempts?: number;
  /** UTF-8 size of the request body actually sent. */
  requestBytes?: number;
  /** Time to first response chunk/token in milliseconds (when streamed). */
  ttftMs?: number;
}
export interface ModelAdapter {
  complete(request: ModelRequest): Promise<ModelResponse>;
  /** Optional context window lookup per alias for adaptive wire-history folding. */
  contextWindowTokens?(model: string): number | undefined;
  outputReserveTokens?(model: string): number | undefined;
}
