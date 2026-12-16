export interface TraceSpan {
  kind: 'wake' | 'model' | 'tool';
  startMs: number;
  endMs: number;
  label: string;
  detail: string;
  failed?: boolean;
}

export interface MinionTrace {
  id: string;
  name: string;
  parentId?: string;
  model: string;
  firstMs: number;
  lastMs: number;
  modelMs: number;
  toolMs: number;
  requests: number;
  tools: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  lastInputTokens: number;
  lastCachedInputTokens: number;
  cacheReported: boolean;
  reasoningTokens: number;
  spans: TraceSpan[];
}

export interface BottleneckStep {
  minionId: string;
  minionName: string;
  step: number;
  durationMs: number;
  ttftMs?: number;
  sharePct: number;
  tokens: number;
  cachedInputTokens: number;
}

export interface CacheDrop {
  minionId: string;
  minionName: string;
  step: number;
  prevCached: number;
  currCached: number;
}

export interface TraceReport {
  runId: string;
  directory: string;
  status: string;
  wallMs: number;
  modelMs: number;
  toolMs: number;
  /** Historical name: summed model time divided by elapsed time, not a measured speedup. */
  speedup: number;
  maxConcurrent: number;
  team?: {
    rootTokenSharePct: number | null;
    readsBeforeFirstSpawn: number | null;
    workspaceCallsBeforeFirstSpawn: number | null;
    sharedReadTargets: number;
    peerMessages: number;
    waitsSettled: number;
    deliveredBy?: string;
  };
  totals: {
    estimatedCost?: number;
    savedCacheCost?: number;
    requests: number;
    failedRequests: number;
    retries: number;
    tools: number;
    errors: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cachedInputTokens: number;
    cacheWriteInputTokens: number;
    uncachedInputTokens: number;
    reasoningTokens: number;
    cacheReported: boolean;
    cacheHitRate: number | null;
    lastCacheHitRate: number | null;
    avgTtftMs: number | null;
  };
  minions: MinionTrace[];
  bottlenecks: BottleneckStep[];
  cacheDrops: CacheDrop[];
}

