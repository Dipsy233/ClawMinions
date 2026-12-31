export type MemberStatus =
  | 'running'
  | 'queued'
  | 'waiting'
  | 'idle'
  | 'done'
  | 'retry'
  | 'failed'
  | 'retired';

export interface TokenUsage {
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
  /** Input tokens of the latest completed model request (`inputTokens > 0`). */
  lastInput: number;
  /** Cloud cached input tokens of the latest completed model request (`inputTokens > 0`). */
  lastCached: number;
  /** True once at least one model response reported cloud KV cache metrics (`cachedInputTokens` or `cacheWriteInputTokens`). */
  cacheReported: boolean;
}

export interface CapabilityGrantView {
  name: string;
  delegable: boolean;
  deferred: boolean;
}

export interface WaitStateView {
  waitingFor: string[];
  waitTargets: string[];
  /** Targets settled by normal sleep, not a set of message senders. */
  waitReported: string[];
  mode: 'all' | 'any';
}

export interface SpanView {
  kind: 'wake' | 'model' | 'tool';
  startMs: number;
  endMs: number;
  label: string;
  failed?: boolean;
}

/** Language-neutral display text; rendered with the active wording pack (`src/presentation/copy`). Args named `@x` hold actor ids. */
export interface Phrase {
  k: string;
  a?: Record<string, string | number | Phrase>;
}

export const phrase = (k: string, a?: Phrase['a']): Phrase => (a ? { k, a } : { k });

export interface Member {
  id: string;
  name: string;
  parentId: string | null;
  spawnedBy?: string;
  model: string;
  status: MemberStatus;
  stepBack: boolean;
  /** True when spawned with `start: 'standby'` and not yet woken for its first task. */
  standby?: boolean;
  capabilities: CapabilityGrantView[];
  writablePaths: string[];
  contacts: string[];
  touchedFiles: string[];
  pendingMail: number;
  /** Runtime eligibility; unknown in older streams. */
  retryable?: boolean;
  waitState?: WaitStateView;
  brief?: string;
  /** Full assignment recorded at spawn. Never derived from a preview or a later configuration. */
  initialInstructions?: string;
  instructions?: string;
  note?: string;
  usage: TokenUsage;
  cost: number;
  savedCacheCost: number;
  pricedUsageCount: number;
  unpricedUsageCount: number;
  unpricedCacheCount: number;
  requests: number;
  failedRequests: number;
  retries: number;
  tools: number;
  toolErrors: number;
  denials: number;
  conflicts: number;
  modelMs: number;
  toolMs: number;
  prevCached: number;
  createdAt: number;
  lastAt: number;
  activity?: Phrase;
  /** In-flight tool identities only. Parallel calls may settle out of order. */
  activeTools?: { callId?: string; name: string }[];
  /** 1-based FIFO position while waiting for a global LLM request concurrency slot. */
  queuePosition?: number;
  /** Latest rolling single-line preview while the model is streaming thinking/reasoning tokens. */
  liveThink?: string;
  /** Latest rolling single-line preview while the model is streaming assistant text tokens. */
  liveText?: string;
  /** Ephemeral full response for GUI live-tail previews; never serialized to the ledger. */
  liveDraft?: string;
  /** Latest rolling tool name/args preview while the model is streaming tool call tokens. */
  liveTool?: string;
  lastError?: string;
  spans: SpanView[];
}

export type ItemKind = 'user' | 'notify' | 'ask' | 'msg' | 'private' | 'sys' | 'act' | 'think' | 'warn' | 'err';

export interface AttachmentView {
  id: string;
  kind: 'workspace' | 'staged';
  uri: string;
  mime: string;
  bytes: number;
  sha256?: string;
  width?: number;
  height?: number;
  name?: string;
  caption?: string;
}

export interface ConvItem {
  /** Projection-local row key. Prepended history is negative; live rows are never renumbered. */
  seq: number;
  /** Durable ledger cursor, unlike the local row key which depends on the replay window. */
  sourceSeq?: number;
  /** Another event for the same message (e.g. user.message mirroring mailbox.send). */
  mirrorSeq?: number;
  /** Initial goal awaiting its mailbox delivery; never infer this from matching text alone. */
  pendingGoal?: boolean;
  at: number;
  kind: ItemKind;
  /** Stable mailbox identity across event mirrors and state snapshots. */
  messageId?: string;
  /** Message body or error text; empty for phrase-only or attachment-only rows. */
  text: string;
  phrase?: Phrase;
  from?: string;
  to?: string;
  subjectId?: string;
  detail?: string;
  /** Correlates live streaming updates (`model.start`/`model.delta` -> `model.complete`, `tool.start` -> `tool.complete`). */
  callId?: string;
  status?: 'running' | 'done' | 'error';
  startedAt?: number;
  durationMs?: number;
  toolName?: string;
  toolTarget?: string;
  toolArgs?: string;
  toolResult?: string;
  exitCode?: number;
  /** Sanitized send recipient IDs (preserved across LAN even when raw `toolArgs` is stripped). */
  sendTo?: string[];
  /** True when a `send` / `org.send` tool completed and queued its message(s). */
  sendQueued?: boolean;
  /** Sanitized image or text attachment metadata only (no file bodies). */
  attachments?: AttachmentView[];
}

export interface ActiveQuestion {
  /** Primary asker for legacy/single-target navigation. */
  actorId?: string;
  /** All current answer recipients, in question order. */
  actorIds?: string[];
  text: string;
  at: number;
  interrupted: string[];
}

export interface GateView {
  requiredFiles: string[];
  forbiddenPatterns: string[];
  protectedPaths: string[];
  command?: string;
  status: 'armed' | 'passed' | 'rejected';
  failures: string[];
  reworkCount: number;
}

export interface BottleneckStepView {
  minionId: string;
  step: number;
  durationMs: number;
  tokens: number;
  cached: number;
}

export interface CacheDropView {
  minionId: string;
  step: number;
  prevCached: number;
  currCached: number;
}

export interface RuntimeLimitsView {
  maxMinions?: number;
  maxConcurrent?: number;
  maxTurns?: number;
  maxTokens?: number;
  warnTokens?: number;
  maxDeadlockWakeups?: number;
}

export type RunStatus = 'idle' | 'running' | 'waiting' | 'completed' | 'stopped';

/** Ordered recipients of a pending answer; old snapshots only exposed the first asker. */
export function getAskerIds(view: RunView): string[] {
  const question = view.question;
  if (question?.actorIds?.length) return [...question.actorIds];
  return question?.actorId ? [question.actorId] : [];
}

/** Union across snapshot and member evidence. An empty owner list means unknown. */
export function getTouchedFileOwners(view: RunView): Map<string, string[]> {
  const files = new Map<string, string[]>();
  for (const member of Object.values(view.members)) {
    for (const raw of member.touchedFiles) {
      const path = raw.replace(/\\/g, '/');
      const owners = files.get(path);
      if (!owners) files.set(path, [member.id]);
      else if (!owners.includes(member.id)) owners.push(member.id);
    }
  }
  for (const path of view.sessionTouchedFiles ?? []) {
    if (!files.has(path)) files.set(path, []);
  }
  return files;
}

export interface RunView {
  runId?: string;
  /** The first event in a truncated replay need not belong to the root. */
  rootId?: string;
  resumedFrom?: string;
  round: number;
  status: RunStatus;
  goal: string;
  startedAt: number;
  lastAt: number;
  members: Record<string, Member>;
  /** Session-wide snapshot evidence; presence here says nothing about authorship. */
  sessionTouchedFiles?: string[];
  order: string[];
  items: ConvItem[];
  seq: number;
  /** Exclusive ledger cursor. Only explicit scrollback pins a prefix of chat rows. */
  history?: { beforeSeq: number; pinnedChat?: number };
  question?: ActiveQuestion;
  gate?: GateView;
  limits: RuntimeLimitsView;
  budget: {
    used: number;
    /** A runtime total supersedes model-based estimates for this round. */
    reported?: boolean;
    max?: number;
    warn?: number;
    warned: boolean;
    exhausted: boolean;
  };
  cost: number;
  savedCacheCost: number;
  lastCacheHit?: {
    input: number;
    cached: number;
  };
  /** Team output throughput state; rates are derived with getTeamThroughput(). */
  throughput: {
    activeMs: number;
    activeSince?: number;
    windowSince?: number;
    streamingSeen: boolean;
    samples: Array<{ at: number; tokens: number }>;
  };
  pricing: {
    anyModelPriced: boolean;
    anyCachePriced: boolean;
    pricedUsageCount: number;
    unpricedUsageCount: number;
    unpricedCacheCount: number;
    aliases: Record<string, { cost: boolean; cache: boolean }>;
  };
  modelMs: number;
  toolMs: number;
  /** Backwards-compatible peak concurrency metric (tracks `peakInflightRequests`, falling back to `peakActiveMinions` when no request events occurred). */
  peakConcurrent: number;
  /** Peak number of concurrently awake/executing minions (`minion.wake` until `minion.sleep` or `minion.wake.end`). */
  peakActiveMinions: number;
  /** Peak number of concurrently in-flight LLM API requests (`model.start`..`model.complete`/`model.error`). */
  peakInflightRequests: number;
  activeWakes: Record<string, number>;
  /** Currently in-flight LLM request keys (`requestId` or fallback minion key) -> owning minionId (for computing `peakInflightRequests` and per-minion cleanup). */
  activeRequests: Record<string, string>;
  bottlenecks: BottleneckStepView[];
  cacheDrops: CacheDropView[];
  snapshots: string[];
  deadlockWakeups: number;
  stopReason?: string;
}

/** Tool calls and grants in older runs may still use the previous recruitment names. */
export function isHireTool(name: string): boolean {
  return /^(?:org\.|org__)?(?:hire|spawn|spawn_team)$/.test(name);
}

export const emptyUsage = (): TokenUsage => ({
  input: 0,
  output: 0,
  cached: 0,
  cacheWrite: 0,
  reasoning: 0,
  total: 0,
  lastInput: 0,
  lastCached: 0,
  cacheReported: false,
});

export function isMemberCostKnown(v: RunView, m: Member): boolean {
  if (m.pricedUsageCount + m.unpricedUsageCount > 0) return m.unpricedUsageCount === 0;
  return Boolean(m.model && v.pricing.aliases[m.model]?.cost);
}

export function isMemberCacheSavedKnown(v: RunView, m: Member): boolean {
  if (m.pricedUsageCount + m.unpricedUsageCount > 0) return m.unpricedCacheCount === 0;
  return Boolean(m.model && v.pricing.aliases[m.model]?.cache);
}

export function isRunCostKnown(v: RunView): boolean {
  if (v.pricing.pricedUsageCount + v.pricing.unpricedUsageCount > 0) {
    return v.pricing.unpricedUsageCount === 0;
  }
  const withModel = v.order.map(id => v.members[id]).filter((m): m is Member => Boolean(m?.model));
  if (withModel.length > 0) return withModel.every(m => Boolean(v.pricing.aliases[m.model]?.cost));
  return v.pricing.anyModelPriced;
}

export function isRunCacheSavedKnown(v: RunView): boolean {
  if (v.pricing.pricedUsageCount + v.pricing.unpricedUsageCount > 0) {
    return v.pricing.unpricedCacheCount === 0;
  }
  const withModel = v.order.map(id => v.members[id]).filter((m): m is Member => Boolean(m?.model));
  if (withModel.length > 0) return withModel.every(m => Boolean(v.pricing.aliases[m.model]?.cache));
  return v.pricing.anyCachePriced;
}

export const initialView = (): RunView => {
  const now = Date.now();
  return {
    round: 1,
    status: 'idle',
    goal: '',
    startedAt: now,
    lastAt: 0,
    members: {},
    order: [],
    items: [],
    seq: 0,
    limits: {},
    budget: { used: 0, warned: false, exhausted: false },
    cost: 0,
    savedCacheCost: 0,
    throughput: { activeMs: 0, streamingSeen: false, samples: [] },
    pricing: {
      anyModelPriced: false,
      anyCachePriced: false,
      pricedUsageCount: 0,
      unpricedUsageCount: 0,
      unpricedCacheCount: 0,
      aliases: {},
    },
    modelMs: 0,
    toolMs: 0,
    peakConcurrent: 0,
    peakActiveMinions: 0,
    peakInflightRequests: 0,
    activeWakes: {},
    activeRequests: {},
    bottlenecks: [],
    cacheDrops: [],
    snapshots: [],
    deadlockWakeups: 0,
  };
};
