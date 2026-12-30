import {
  appendFileSync, closeSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { appendFile, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import type { JsonObject, RuntimeEvent, Telemetry, Usage } from '../../core/types/index.js';

/** Lightweight per-run metadata persisted alongside compact state.json for fast run-list indexing. */
export interface RunMetaFile {
  runId: string;
  goal: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  totalTokens: number;
  minionCount: number;
  lastPreview?: string;
}

export interface PriceConfig {
  inputCostPerMillion?: number;
  cachedInputCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  outputCostPerMillion?: number;
}

export function hasModelPrice(price?: PriceConfig): price is PriceConfig & { inputCostPerMillion: number; outputCostPerMillion: number } {
  return typeof price?.inputCostPerMillion === 'number'
    && Number.isFinite(price.inputCostPerMillion)
    && price.inputCostPerMillion >= 0
    && typeof price?.outputCostPerMillion === 'number'
    && Number.isFinite(price.outputCostPerMillion)
    && price.outputCostPerMillion >= 0;
}

export function hasCachedPrice(
  price?: PriceConfig,
): price is PriceConfig & { inputCostPerMillion: number; outputCostPerMillion: number; cachedInputCostPerMillion: number } {
  return hasModelPrice(price)
    && typeof price.cachedInputCostPerMillion === 'number'
    && Number.isFinite(price.cachedInputCostPerMillion)
    && price.cachedInputCostPerMillion >= 0;
}

/** Only lifecycle events change the current phase. Other events may follow completion. */
export function runPhaseForEvent(type: string): 'running' | 'waiting' | 'stopped' | 'completed' | undefined {
  switch (type) {
    case 'runtime.start':
    case 'runtime.resume':
    case 'user.resume': return 'running';
    case 'user.question': return 'waiting';
    case 'runtime.stop':
    case 'runtime.persistence_error': return 'stopped';
    case 'runtime.complete': return 'completed';
  }
}

export interface LedgerSummary {
  runId?: string;
  /** Number of valid persisted events represented by this checkpoint (not UI sequence numbers). */
  eventCount?: number;
  elapsedMs: number;
  modelMs: number;
  toolMs: number;
  /** Backwards-compatible alias for peakActiveMinions. */
  maxConcurrent: number;
  /** Peak number of concurrently awake/executing minions (`minion.wake`..`minion.sleep`). */
  peakActiveMinions: number;
  /** Peak number of concurrently in-flight LLM API requests (`model.start`..`model.complete`/`model.error`). */
  peakInflightRequests: number;
  turns: number;
  /** Model requests that reached a final outcome (success or failure, including aborted). */
  modelRequests: number;
  failedModelRequests: number;
  /** Extra HTTP attempts made by adapter retries; HTTP attempts ≈ modelRequests + modelRetries. */
  modelRetries: number;
  requestsByMinion: Record<string, number>;
  requestsByModel: Record<string, number>;
  /** Sum of request body bytes reported on model.complete and model.error, not retries. */
  requestBytes: number;
  toolCalls: number;
  toolsSkipped: number;
  errors: number;
  /** snapshot.restored events. */
  restores: number;
  completed: boolean;
  usage: Usage;
  /** Prior accumulated usage carried over when resuming an unfinished (waiting/stopped) run across processes. */
  priorUsage?: Usage;
  /** Total cumulative usage across prior unfinished runs + this run (present when priorUsage is non-zero). */
  cumulativeUsage?: Usage;
  /** Usage of the latest non-error model request (`inputTokens > 0`), used for instant vs cumulative cache rate display. */
  lastRequestUsage?: Usage;
  byMinion: Record<string, Usage>;
  byModel: Record<string, Usage>;
  promptCharacters: number;
  toolDescriptionCharacters: number;
  /** Whether every model used in this run had input & output per-million pricing configured in models config. */
  pricingConfigured: boolean;
  /** Estimated USD cost when pricing is configured for all used models; `null` when pricing is unset. */
  estimatedCost: number | null;
  /** Estimated USD saved by cloud KV cache hits when `cachedInputCostPerMillion` is configured; `null` when unset. */
  savedCacheCost: number | null;
}
const zero = (): Usage => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
function add(target: Usage, usage: Usage): void {
  target.inputTokens += usage.inputTokens;
  target.outputTokens += usage.outputTokens;
  target.totalTokens += usage.totalTokens;
  if (typeof usage.cachedInputTokens === 'number' && Number.isFinite(usage.cachedInputTokens) && usage.cachedInputTokens >= 0) {
    target.cachedInputTokens = (target.cachedInputTokens ?? 0) + usage.cachedInputTokens;
  }
  if (typeof usage.cacheWriteInputTokens === 'number' && Number.isFinite(usage.cacheWriteInputTokens) && usage.cacheWriteInputTokens >= 0) {
    target.cacheWriteInputTokens = (target.cacheWriteInputTokens ?? 0) + usage.cacheWriteInputTokens;
  }
  if (typeof usage.reasoningTokens === 'number' && Number.isFinite(usage.reasoningTokens) && usage.reasoningTokens >= 0) {
    target.reasoningTokens = (target.reasoningTokens ?? 0) + usage.reasoningTokens;
  }
}
function count(target: Record<string, number>, key: string | undefined): void { if (key) target[key] = (target[key] ?? 0) + 1; }

export interface FileTelemetryOptions {
  /** Stamped on every event, state and summary so mixed or copied files stay attributable. */
  runId?: string;
  /** Optional prior usage from a hydrated unfinished run so summary.json also reports cumulativeUsage. */
  priorUsage?: Usage;
  /** Cumulative ledger seed when appending a continuation into the same run directory. */
  seedSummary?: LedgerSummary;
  /** Receives a detached snapshot immediately, without waiting for an async disk write. */
  onPersistState?: (state: JsonObject) => void;
  /** Force synchronous appendFileSync on each emit (default false: uses non-blocking microtask-batched async appendFile). */
  syncEvents?: boolean;
}

function buildRunMeta(state: JsonObject, fallbackRunId: string, createdAt: string, ledgerTokens: number): RunMetaFile {
  const runId = typeof state.runId === 'string' && state.runId.trim() ? state.runId.trim() : fallbackRunId;
  const rawGoal = typeof state.goal === 'string' ? state.goal : '';
  const goal = rawGoal.replace(/\s+/g, ' ').trim().slice(0, 160);
  const status = typeof state.status === 'string' && state.status.trim() ? state.status.trim() : 'unknown';
  const usageObj = state.usage && typeof state.usage === 'object' && !Array.isArray(state.usage)
    ? state.usage as Record<string, unknown>
    : undefined;
  const stateTokens = typeof usageObj?.totalTokens === 'number' && Number.isFinite(usageObj.totalTokens)
    ? usageObj.totalTokens
    : 0;
  const totalTokens = Math.max(stateTokens, ledgerTokens);
  const minionCount = Array.isArray(state.minions) ? state.minions.length : 0;
  let previewSource: string | undefined;
  if (typeof state.output === 'string' && state.output.trim()) {
    previewSource = state.output;
  } else if (Array.isArray(state.userMessages) && state.userMessages.length > 0) {
    const lastMsg = state.userMessages[state.userMessages.length - 1] as Record<string, unknown> | undefined;
    if (typeof lastMsg?.content === 'string' && lastMsg.content.trim()) previewSource = lastMsg.content;
  }
  if (!previewSource && typeof state.question === 'string' && state.question.trim()) {
    previewSource = state.question;
  }
  const lastPreview = previewSource ? previewSource.replace(/\s+/g, ' ').trim().slice(0, 160) : undefined;
  return {
    runId,
    goal,
    status,
    createdAt,
    updatedAt: new Date().toISOString(),
    totalTokens,
    minionCount,
    ...(lastPreview ? { lastPreview } : {}),
  };
}

function readCreatedAt(directory: string, runId?: string): string | undefined {
  try {
    const meta = JSON.parse(readFileSync(join(directory, 'meta.json'), 'utf8'));
    if (runId && meta?.runId && meta.runId !== runId) return undefined;
    if (typeof meta?.createdAt === 'string' && Number.isFinite(Date.parse(meta.createdAt))) return meta.createdAt;
  } catch { /* Missing or damaged metadata is rebuilt from the next snapshot. */ }
}

// A Windows reader may briefly block replacement. Never truncate the published file as a fallback.
function renameRetryDelay(error: unknown, attempt: number): number | undefined {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
    return [10, 25, 50][attempt];
  }
}

function atomicWriteSync(target: string, body: string): void {
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    writeFileSync(tmp, body, 'utf8');
    for (let attempt = 0; !renamed; attempt++) {
      try {
        renameSync(tmp, target);
        renamed = true;
      } catch (error) {
        const ms = renameRetryDelay(error, attempt);
        if (ms === undefined) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      }
    }
  } finally {
    if (!renamed) {
      try { rmSync(tmp, { force: true }); } catch { /* Preserve the write or rename error. */ }
    }
  }
}

async function atomicWriteAsync(target: string, body: string): Promise<void> {
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    await writeFile(tmp, body, 'utf8');
    for (let attempt = 0; !renamed; attempt++) {
      try {
        await rename(tmp, target);
        renamed = true;
      } catch (error) {
        const ms = renameRetryDelay(error, attempt);
        if (ms === undefined) throw error;
        await delay(ms);
      }
    }
  } finally {
    if (!renamed) await rm(tmp, { force: true }).catch(() => {});
  }
}

/** Inspect only the unterminated last record, once, when a writer actually resumes the run. */
function prepareEventAppend(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, 'r+');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
  try {
    const size = fstatSync(fd).size;
    let start = size;
    const tail: Buffer[] = [];
    while (start > 0) {
      const chunk = Buffer.allocUnsafe(Math.min(8192, start));
      start -= chunk.length;
      if (readSync(fd, chunk, 0, chunk.length, start) !== chunk.length) throw new Error(`Short read of ${path}`);
      const lf = chunk.lastIndexOf(0x0a);
      tail.push(chunk.subarray(lf + 1));
      if (lf !== -1) {
        start += lf + 1;
        break;
      }
    }
    if (start === size) return '';
    const line = Buffer.concat(tail.reverse()).toString('utf8');
    try {
      JSON.parse(line);
      return '\n'; // Complete event: append its missing delimiter together with the next event.
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      ftruncateSync(fd, start); // Only the incomplete tail; earlier bytes are immutable.
      return '';
    }
  } finally {
    closeSync(fd);
  }
}

/** Pure event fold shared by live telemetry and read-only cold recovery. */
class LedgerAccumulator {
  private active = new Set<string>();
  private inflightRequests = new Set<string>();
  private anonInflight = 0;
  private prices: Record<string, PriceConfig>;
  private priorElapsedMs = 0;
  private eventCount: number | undefined = 0;
  private costAcc = 0;
  private savedCacheAcc = 0;
  private pricedUsageEvents = 0;
  private unpricedUsageEvents = 0;
  private unpricedCacheEvents = 0;
  private readonly ledger: LedgerSummary = {
    elapsedMs: 0, modelMs: 0, toolMs: 0, maxConcurrent: 0, peakActiveMinions: 0, peakInflightRequests: 0, turns: 0,
    modelRequests: 0, failedModelRequests: 0, modelRetries: 0, requestsByMinion: {}, requestsByModel: {}, requestBytes: 0,
    toolCalls: 0, toolsSkipped: 0, errors: 0, restores: 0, completed: false,
    usage: zero(), byMinion: {}, byModel: {}, promptCharacters: 0, toolDescriptionCharacters: 0,
    pricingConfigured: false, estimatedCost: null, savedCacheCost: null,
  };
  constructor(prices: Record<string, PriceConfig>, seed?: LedgerSummary) {
    this.prices = { ...prices };
    if (seed) this.applySeedSummary(seed);
  }
  /** Merge a previous summary.json ledger so resumed continuations keep one cumulative run ledger. */
  private applySeedSummary(seed: LedgerSummary): void {
    const copyUsage = (usage: Usage | undefined): Usage => {
      const base = zero();
      if (usage) add(base, usage);
      return base;
    };
    const copyUsageMap = (map: Record<string, Usage> | undefined): Record<string, Usage> => {
      const out: Record<string, Usage> = {};
      for (const [key, usage] of Object.entries(map ?? {})) out[key] = copyUsage(usage);
      return out;
    };
    this.eventCount = typeof seed.eventCount === 'number' && Number.isSafeInteger(seed.eventCount) && seed.eventCount >= 0
      ? seed.eventCount : undefined;
    this.priorElapsedMs = Number.isFinite(seed.elapsedMs) ? Math.max(0, seed.elapsedMs) : 0;
    this.ledger.modelMs = seed.modelMs ?? 0;
    this.ledger.toolMs = seed.toolMs ?? 0;
    this.ledger.maxConcurrent = seed.maxConcurrent ?? 0;
    this.ledger.peakActiveMinions = seed.peakActiveMinions ?? seed.maxConcurrent ?? 0;
    this.ledger.peakInflightRequests = seed.peakInflightRequests ?? 0;
    this.ledger.turns = seed.turns ?? 0;
    this.ledger.modelRequests = seed.modelRequests ?? 0;
    this.ledger.failedModelRequests = seed.failedModelRequests ?? 0;
    this.ledger.modelRetries = seed.modelRetries ?? 0;
    this.ledger.requestsByMinion = { ...(seed.requestsByMinion ?? {}) };
    this.ledger.requestsByModel = { ...(seed.requestsByModel ?? {}) };
    this.ledger.requestBytes = seed.requestBytes ?? 0;
    this.ledger.toolCalls = seed.toolCalls ?? 0;
    this.ledger.toolsSkipped = seed.toolsSkipped ?? 0;
    this.ledger.errors = seed.errors ?? 0;
    this.ledger.restores = seed.restores ?? 0;
    this.ledger.usage = copyUsage(seed.usage);
    this.ledger.byMinion = copyUsageMap(seed.byMinion);
    this.ledger.byModel = copyUsageMap(seed.byModel);
    this.ledger.promptCharacters = seed.promptCharacters ?? 0;
    this.ledger.toolDescriptionCharacters = seed.toolDescriptionCharacters ?? 0;
    if (seed.lastRequestUsage) this.ledger.lastRequestUsage = structuredClone(seed.lastRequestUsage);
    this.ledger.completed = false;
    this.pricedUsageEvents = seed.pricingConfigured ? this.ledger.modelRequests : 0;
    this.unpricedUsageEvents = seed.pricingConfigured ? 0 : this.ledger.modelRequests;
    this.costAcc = typeof seed.estimatedCost === 'number' && Number.isFinite(seed.estimatedCost) ? seed.estimatedCost : 0;
    const cachePricingConfigured = seed.savedCacheCost !== null && seed.savedCacheCost !== undefined;
    this.unpricedCacheEvents = cachePricingConfigured ? 0 : this.ledger.modelRequests;
    this.savedCacheAcc = typeof seed.savedCacheCost === 'number' && Number.isFinite(seed.savedCacheCost) ? seed.savedCacheCost : 0;
  }
  setPrices(prices: Record<string, PriceConfig>): void {
    this.prices = { ...prices };
  }
  private trackInflight(event: RuntimeEvent): void {
    const type = event.type;
    const reqId = typeof event.data?.requestId === 'string' && event.data.requestId.trim()
      ? event.data.requestId.trim()
      : undefined;
    if (type === 'model.start') {
      if (reqId) this.inflightRequests.add(reqId);
      else this.anonInflight++;
      const total = this.inflightRequests.size + this.anonInflight;
      this.ledger.peakInflightRequests = Math.max(this.ledger.peakInflightRequests, total);
      return;
    }
    if (type === 'model.queued') {
      if (reqId) this.inflightRequests.delete(reqId);
      else if (this.anonInflight > 0) this.anonInflight--;
      return;
    }
    if (type === 'model.complete' || type === 'model.error') {
      const hadKey = reqId ? this.inflightRequests.delete(reqId) : false;
      if (!hadKey && !reqId && this.anonInflight > 0) this.anonInflight--;
      // If a non-streaming adapter emitted complete/error without a preceding model.start, still count peak >= 1.
      if (this.ledger.peakInflightRequests === 0) this.ledger.peakInflightRequests = 1;
    }
  }
  /** Restore activity crossing a checkpoint without charging its events again. */
  trackActivity(event: RuntimeEvent): void {
    this.trackInflight(event);
    if (event.ephemeral === true) return;
    const type = event.type;
    if (type === 'minion.wake') {
      if (event.minionId) this.active.add(event.minionId);
      this.ledger.peakActiveMinions = Math.max(this.ledger.peakActiveMinions, this.active.size);
      this.ledger.maxConcurrent = Math.max(this.ledger.maxConcurrent, this.ledger.peakActiveMinions);
    }
    if ((type === 'minion.sleep' || type === 'minion.wake.end') && event.minionId) this.active.delete(event.minionId);
  }
  record(event: RuntimeEvent): void {
    this.trackActivity(event);
    if (event.ephemeral === true) return;
    if (this.eventCount !== undefined) this.eventCount++;
    const type = event.type;
    if (type === 'minion.wake') this.ledger.turns++;
    if (type === 'model.complete' || type === 'model.error') {
      this.ledger.modelMs += event.durationMs ?? 0;
      this.ledger.modelRequests++;
      if (type === 'model.error') this.ledger.failedModelRequests++;
      count(this.ledger.requestsByMinion, event.minionId);
      count(this.ledger.requestsByModel, event.model);
      const bytes = Number(event.data?.requestBytes ?? 0);
      if (Number.isFinite(bytes) && bytes > 0) this.ledger.requestBytes += bytes;
    }
    if (type === 'model.retry') this.ledger.modelRetries++;
    if (/tool\.(end|ended|complete|completed|result|error)$/.test(type)) { this.ledger.toolCalls++; this.ledger.toolMs += event.durationMs ?? 0; }
    if (type === 'tool.skipped') this.ledger.toolsSkipped++;
    if (type.includes('error') || type.includes('failed')) this.ledger.errors++;
    if (type === 'snapshot.restored') this.ledger.restores++;
    const phase = runPhaseForEvent(type);
    if (phase) this.ledger.completed = phase === 'completed';
    // Retry and turn events can duplicate request usage.
    if (event.usage && (type === 'model.complete' || type === 'model.error')) {
      add(this.ledger.usage, event.usage);
      if (!type.endsWith('error') && event.usage.inputTokens > 0) {
        this.ledger.lastRequestUsage = structuredClone(event.usage);
      }
      if (event.minionId) add(this.ledger.byMinion[event.minionId] ??= zero(), event.usage);
      if (event.model) add(this.ledger.byModel[event.model] ??= zero(), event.usage);
      const price = event.model ? this.prices[event.model] : undefined;
      if (hasModelPrice(price)) {
        this.pricedUsageEvents++;
        const inPrice = price.inputCostPerMillion;
        const outPrice = price.outputCostPerMillion;
        const cachedRead = typeof event.usage.cachedInputTokens === 'number' && event.usage.cachedInputTokens > 0
          ? Math.min(event.usage.cachedInputTokens, event.usage.inputTokens)
          : 0;
        const cacheWriteRaw = typeof event.usage.cacheWriteInputTokens === 'number' && event.usage.cacheWriteInputTokens > 0
          ? event.usage.cacheWriteInputTokens
          : 0;
        const cacheWrite = Math.min(cacheWriteRaw, Math.max(0, event.usage.inputTokens - cachedRead));
        const uncached = Math.max(0, event.usage.inputTokens - cachedRead - cacheWrite);
        const cachedReadPrice = hasCachedPrice(price) ? price.cachedInputCostPerMillion : inPrice;
        const cacheWritePrice = typeof price.cacheWriteCostPerMillion === 'number' && Number.isFinite(price.cacheWriteCostPerMillion) && price.cacheWriteCostPerMillion >= 0
          ? price.cacheWriteCostPerMillion
          : inPrice;
        const inputCost = uncached * inPrice + cachedRead * cachedReadPrice + cacheWrite * cacheWritePrice;
        this.costAcc += (inputCost + event.usage.outputTokens * outPrice) / 1_000_000;
        if (hasCachedPrice(price)) {
          if (cachedRead > 0 && inPrice > price.cachedInputCostPerMillion) {
            this.savedCacheAcc += (cachedRead * (inPrice - price.cachedInputCostPerMillion)) / 1_000_000;
          }
        } else {
          this.unpricedCacheEvents++;
        }
      } else {
        this.unpricedUsageEvents++;
        this.unpricedCacheEvents++;
      }
    }
    this.ledger.promptCharacters += Number(event.data?.promptCharacters ?? 0);
    this.ledger.toolDescriptionCharacters += Number(event.data?.toolDescriptionCharacters ?? 0);
  }
  get totalTokens(): number { return this.ledger.usage.totalTokens; }
  summary(elapsedMs = 0): LedgerSummary {
    const totalEvents = this.pricedUsageEvents + this.unpricedUsageEvents;
    const configuredVals = Object.values(this.prices);
    const pricingConfigured = totalEvents > 0
      ? this.unpricedUsageEvents === 0
      : configuredVals.length > 0 && configuredVals.every(p => hasModelPrice(p));
    const cachePricingConfigured = totalEvents > 0
      ? this.unpricedCacheEvents === 0
      : configuredVals.length > 0 && configuredVals.every(p => hasCachedPrice(p));
    return structuredClone({
      ...this.ledger,
      ...(this.eventCount !== undefined ? { eventCount: this.eventCount } : {}),
      elapsedMs: this.priorElapsedMs + elapsedMs,
      pricingConfigured,
      estimatedCost: pricingConfigured ? this.costAcc : null,
      savedCacheCost: cachePricingConfigured ? this.savedCacheAcc : null,
    });
  }
}

/** Buffered non-blocking JSONL event writer + compact atomic state/meta persistence. One instance = one run directory. */
export class FileTelemetry implements Telemetry {
  private readonly started = Date.now();
  readonly createdAt: string;
  private readonly accumulator: LedgerAccumulator;
  private readonly runId?: string;
  private readonly priorUsage?: Usage;
  private readonly onPersistState?: (state: JsonObject) => void;
  private readonly syncEvents: boolean;
  private pendingEventLines: string[] = [];
  private eventFlushScheduled = false;
  private eventWriteChain: Promise<void> = Promise.resolve();
  // Keep both queues drainable after a failure, but never acknowledge a partial ledger.
  private writeError?: unknown;
  private eventsFileInitialized = false;
  private asyncPersistChain: Promise<void> = Promise.resolve();
  constructor(readonly directory: string, prices: Record<string, PriceConfig> = {}, private readonly observer?: (event: RuntimeEvent) => void, options: FileTelemetryOptions = {}) {
    this.accumulator = new LedgerAccumulator(prices, options.seedSummary);
    this.runId = options.runId;
    this.syncEvents = options.syncEvents === true;
    const priorUsage = options.priorUsage ?? options.seedSummary?.priorUsage;
    if (priorUsage && priorUsage.totalTokens > 0) this.priorUsage = structuredClone(priorUsage);
    this.onPersistState = options.onPersistState;
    const created = mkdirSync(directory, { recursive: true });
    this.createdAt = (!created ? readCreatedAt(directory, this.runId) : undefined) ?? new Date(this.started).toISOString();
  }
  setPrices(prices: Record<string, PriceConfig>): void {
    this.accumulator.setPrices(prices);
  }
  private scheduleEventFlush(): void {
    if (this.eventFlushScheduled) return;
    this.eventFlushScheduled = true;
    queueMicrotask(() => {
      this.eventFlushScheduled = false;
      void this.drainEventsAsync();
    });
  }
  private drainEventsAsync(): Promise<void> {
    if (!this.pendingEventLines.length) return this.eventWriteChain;
    const chunk = this.pendingEventLines.join('');
    this.pendingEventLines.length = 0;
    const eventsPath = join(this.directory, 'events.jsonl');
    this.eventWriteChain = this.eventWriteChain
      .then(() => appendFile(eventsPath, chunk, 'utf8'))
      .catch(error => { this.writeError ??= error; });
    return this.eventWriteChain;
  }
  private appendEventsSync(chunk: string): void {
    try {
      const path = join(this.directory, 'events.jsonl');
      const prefix = this.eventsFileInitialized ? '' : prepareEventAppend(path);
      appendFileSync(path, prefix + chunk, 'utf8');
    } catch (error) {
      this.writeError ??= error;
      throw error;
    }
  }
  /** Wait for all buffered JSONL events (and any queued async state/meta flushes) to settle on disk. */
  async flush(): Promise<void> {
    await Promise.all([this.drainEventsAsync(), this.asyncPersistChain]);
    if (this.writeError) throw this.writeError;
  }
  /** Synchronously flush only lines not yet queued for asynchronous append. Prefer flush() at lifecycle boundaries. */
  flushSync(): void {
    if (this.writeError) throw this.writeError;
    if (!this.pendingEventLines.length) return;
    const chunk = this.pendingEventLines.join('');
    this.pendingEventLines.length = 0;
    this.appendEventsSync(chunk);
  }
  emit(event: RuntimeEvent): void {
    const entry = {
      ...event, ...(this.runId ? { runId: this.runId } : {}), timestamp: event.timestamp ?? new Date().toISOString(),
      // Keep external carry-over recoverable even if summary.json was never published.
      ...(!this.eventsFileInitialized && event.ephemeral !== true && this.priorUsage ? { ledgerPriorUsage: this.priorUsage } : {}),
    };
    if (event.ephemeral === true) {
      this.accumulator.record(event);
      this.observer?.(structuredClone(entry));
      return;
    }
    const line = `${JSON.stringify(entry)}\n`;
    // Write the very first persisted event synchronously so events.jsonl exists immediately
    // for callers/tests inspecting the file right after emit(), then batch all subsequent events asynchronously.
    if (this.syncEvents || !this.eventsFileInitialized) {
      this.appendEventsSync(line);
      this.eventsFileInitialized = true;
    } else {
      this.pendingEventLines.push(line);
      this.scheduleEventFlush();
    }
    this.accumulator.record(event);
    // The observer may retain this event for replay. Keep it independent of producer-owned data.
    this.observer?.(JSON.parse(line));
  }
  private get totalTokens(): number {
    return (this.priorUsage?.totalTokens ?? 0) + this.accumulator.totalTokens;
  }
  persistState(state: JsonObject): void {
    const stamped = this.runId ? { ...state, runId: this.runId } : state;
    const stateBody = `${JSON.stringify(stamped)}\n`;
    const meta = buildRunMeta(stamped, this.runId ?? '', this.createdAt, this.totalTokens);
    const metaBody = `${JSON.stringify(meta)}\n`;
    atomicWriteSync(join(this.directory, 'state.json'), stateBody);
    atomicWriteSync(join(this.directory, 'meta.json'), metaBody);
    this.onPersistState?.(JSON.parse(stateBody));
  }
  /** Non-blocking async atomic state + meta.json flush used by Runtime/CLI so large histories never stall the event loop. */
  persistStateAsync(state: JsonObject): Promise<void> {
    const stamped = this.runId ? { ...state, runId: this.runId } : state;
    const stateTarget = join(this.directory, 'state.json');
    const metaTarget = join(this.directory, 'meta.json');
    const stateBody = `${JSON.stringify(stamped)}\n`;
    const meta = buildRunMeta(stamped, this.runId ?? '', this.createdAt, this.totalTokens);
    const metaBody = `${JSON.stringify(meta)}\n`;
    const writeOp = async (): Promise<void> => {
      await atomicWriteAsync(stateTarget, stateBody);
      await atomicWriteAsync(metaTarget, metaBody);
      await this.drainEventsAsync();
      if (this.writeError) throw this.writeError;
    };
    const next = this.asyncPersistChain.then(writeOp);
    this.asyncPersistChain = next.catch(error => { this.writeError ??= error; });
    this.onPersistState?.(JSON.parse(stateBody));
    return next;
  }
  summary(): LedgerSummary {
    const summary = this.accumulator.summary(Date.now() - this.started);
    if (this.runId) summary.runId = this.runId;
    return withPriorUsage(summary, this.priorUsage);
  }
  async finish(): Promise<LedgerSummary> {
    // Await every event batch already captured by the async writer before publishing summary.json.
    await this.flush();
    const summary = this.summary();
    await atomicWriteAsync(join(this.directory, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    return summary;
  }
}

function withPriorUsage(summary: LedgerSummary, priorUsage?: Usage): LedgerSummary {
  if (priorUsage && priorUsage.totalTokens > 0) {
    summary.priorUsage = structuredClone(priorUsage);
    summary.cumulativeUsage = structuredClone(priorUsage);
    add(summary.cumulativeUsage, summary.usage);
  }
  return summary;
}

function isUsage(value: unknown): value is Usage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const usage = value as Record<string, unknown>;
  return ['inputTokens', 'outputTokens', 'totalTokens'].every(key => typeof usage[key] === 'number' && Number.isFinite(usage[key]) && usage[key] >= 0)
    && ['cachedInputTokens', 'cacheWriteInputTokens', 'reasoningTokens'].every(key => usage[key] === undefined
      || (typeof usage[key] === 'number' && Number.isFinite(usage[key]) && usage[key] >= 0));
}

async function readSeedSummary(directory: string, runId: string): Promise<LedgerSummary | undefined> {
  let seed: LedgerSummary;
  try {
    seed = JSON.parse(await readFile(join(directory, 'summary.json'), 'utf8')) as LedgerSummary;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!seed || typeof seed !== 'object' || Array.isArray(seed) || (seed.runId && seed.runId !== runId) || !isUsage(seed.usage)) return undefined;
  if (seed.priorUsage !== undefined && !isUsage(seed.priorUsage)) return undefined;
  if (seed.lastRequestUsage !== undefined && !isUsage(seed.lastRequestUsage)) return undefined;
  for (const key of ['elapsedMs', 'modelMs', 'toolMs', 'maxConcurrent', 'peakActiveMinions', 'peakInflightRequests', 'turns',
    'modelRequests', 'failedModelRequests', 'modelRetries', 'requestBytes', 'toolCalls', 'toolsSkipped', 'errors', 'restores',
    'promptCharacters', 'toolDescriptionCharacters'] as const) {
    const value = seed[key];
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) return undefined;
  }
  for (const map of [seed.byMinion, seed.byModel]) {
    if (map !== undefined && (!map || typeof map !== 'object' || Array.isArray(map) || !Object.values(map).every(isUsage))) return undefined;
  }
  for (const map of [seed.requestsByMinion, seed.requestsByModel]) {
    if (map !== undefined && (!map || typeof map !== 'object' || Array.isArray(map)
      || !Object.values(map).every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0))) return undefined;
  }
  return seed;
}

/** Reconcile a summary checkpoint with the entire durable event log without writing any files. */
export async function recoverLedgerSummary(
  directory: string,
  runId: string,
  prices: Record<string, PriceConfig> = {},
): Promise<LedgerSummary | undefined> {
  const seed = await readSeedSummary(directory, runId);
  const file = await open(join(directory, 'events.jsonl'), 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!file) return seed;
  const checkpoint = typeof seed?.eventCount === 'number' && Number.isSafeInteger(seed.eventCount) && seed.eventCount >= 0
    ? seed.eventCount : undefined;
  const full = new LedgerAccumulator(prices);
  const tail = checkpoint !== undefined ? new LedgerAccumulator(prices, seed) : undefined;
  let eventCount = 0;
  let priorUsage = seed?.priorUsage;
  let completed = seed?.completed ?? false;
  let firstTimestamp: number | undefined;
  let lastTimestamp: number | undefined;
  let tailFirstTimestamp: number | undefined;
  let tailLastTimestamp: number | undefined;
  try {
    for await (const line of file.readLines()) {
      let event: RuntimeEvent & { ledgerPriorUsage?: unknown };
      try {
        event = JSON.parse(line) as typeof event;
      } catch {
        continue; // Match history recovery: ignore damaged lines and an incomplete crash tail.
      }
      if (!event || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string' || event.ephemeral === true) continue;
      if (event.usage !== undefined && !isUsage(event.usage)) delete event.usage;
      eventCount++;
      full.record(event);
      if (tail && checkpoint !== undefined && eventCount <= checkpoint) tail.trackActivity(event);
      else tail?.record(event);
      if (!priorUsage && isUsage(event.ledgerPriorUsage)) priorUsage = event.ledgerPriorUsage;
      const phase = runPhaseForEvent(event.type);
      if (phase) completed = phase === 'completed';
      const timestamp = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
      if (Number.isFinite(timestamp)) {
        firstTimestamp ??= timestamp;
        lastTimestamp = timestamp;
        if (checkpoint !== undefined && eventCount > checkpoint) {
          tailFirstTimestamp ??= timestamp;
          tailLastTimestamp = timestamp;
        }
      }
    }
  } finally {
    await file.close();
  }
  if (!eventCount) return seed;
  const span = (first?: number, last?: number) => first !== undefined && last !== undefined ? Math.max(0, last - first) : 0;
  const hasCheckpoint = tail !== undefined && checkpoint !== undefined && checkpoint <= eventCount;
  const summary = hasCheckpoint
    ? tail.summary(span(tailFirstTimestamp, tailLastTimestamp))
    : full.summary(span(firstTimestamp, lastTimestamp));
  if (seed && !hasCheckpoint) {
    // Legacy summaries have no event boundary. Rebuild, never add their usage again;
    // retain peaks that may have depended on non-persisted model.start events.
    summary.elapsedMs = Math.max(summary.elapsedMs, seed.elapsedMs || 0);
    summary.peakInflightRequests = Math.max(summary.peakInflightRequests, seed.peakInflightRequests || 0);
    summary.peakActiveMinions = Math.max(summary.peakActiveMinions, seed.peakActiveMinions || seed.maxConcurrent || 0);
    summary.maxConcurrent = Math.max(summary.maxConcurrent, summary.peakActiveMinions);
  }
  summary.runId = runId;
  summary.eventCount = eventCount;
  summary.completed = completed;
  return withPriorUsage(summary, priorUsage);
}
