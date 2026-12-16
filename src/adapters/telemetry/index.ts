import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { JsonObject, RuntimeEvent, Telemetry, Usage } from '../../core/types/index.js';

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

export interface LedgerSummary {
  runId?: string;
  elapsedMs: number;
  modelMs: number;
  toolMs: number;
  maxConcurrent: number;
  turns: number;
  /** Model requests that reached a final outcome (success or failure, including aborted). */
  modelRequests: number;
  failedModelRequests: number;
  /** Extra HTTP attempts made by adapter retries; HTTP attempts ≈ modelRequests + modelRetries. */
  modelRetries: number;
  requestsByMinion: Record<string, number>;
  requestsByModel: Record<string, number>;
  /** Sum of request body bytes reported by the adapter for successful requests. */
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
  /** Optional in-memory listener invoked immediately on each state snapshot (avoids re-reading disk in TUI/plugins). */
  onPersistState?: (state: JsonObject) => void;
}

/** Synchronous small JSONL writes keep the ledger durable across abrupt stops. One instance = one run directory. */
export class FileTelemetry implements Telemetry {
  private readonly started = Date.now();
  private active = new Set<string>();
  private prices: Record<string, PriceConfig>;
  private readonly runId?: string;
  private readonly priorUsage?: Usage;
  private priorElapsedMs = 0;
  private readonly onPersistState?: (state: JsonObject) => void;
  private asyncPersistChain: Promise<void> = Promise.resolve();
  private costAcc = 0;
  private savedCacheAcc = 0;
  private pricedUsageEvents = 0;
  private unpricedUsageEvents = 0;
  private unpricedCacheEvents = 0;
  private readonly ledger: LedgerSummary = {
    elapsedMs: 0, modelMs: 0, toolMs: 0, maxConcurrent: 0, turns: 0,
    modelRequests: 0, failedModelRequests: 0, modelRetries: 0, requestsByMinion: {}, requestsByModel: {}, requestBytes: 0,
    toolCalls: 0, toolsSkipped: 0, errors: 0, restores: 0, completed: false,
    usage: zero(), byMinion: {}, byModel: {}, promptCharacters: 0, toolDescriptionCharacters: 0,
    pricingConfigured: false, estimatedCost: null, savedCacheCost: null,
  };
  constructor(readonly directory: string, prices: Record<string, PriceConfig> = {}, private readonly observer?: (event: RuntimeEvent) => void, options: FileTelemetryOptions = {}) {
    this.prices = { ...prices };
    this.runId = options.runId;
    if (options.seedSummary) this.applySeedSummary(options.seedSummary);
    if (options.priorUsage && options.priorUsage.totalTokens > 0) {
      this.priorUsage = structuredClone(options.priorUsage);
    }
    this.onPersistState = options.onPersistState;
    if (this.runId) this.ledger.runId = this.runId;
    mkdirSync(directory, { recursive: true });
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
    this.priorElapsedMs = Number.isFinite(seed.elapsedMs) ? Math.max(0, seed.elapsedMs) : 0;
    this.ledger.modelMs = seed.modelMs ?? 0;
    this.ledger.toolMs = seed.toolMs ?? 0;
    this.ledger.maxConcurrent = seed.maxConcurrent ?? 0;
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
  emit(event: RuntimeEvent): void {
    const entry = { ...(this.runId ? { runId: this.runId } : {}), ...event, timestamp: event.timestamp ?? new Date().toISOString() };
    if (event.ephemeral === true) {
      this.observer?.(entry);
      return;
    }
    appendFileSync(join(this.directory, 'events.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
    const type = event.type;
    if (/turn\.(start|started)$/.test(type) || type === 'minion.wake') { this.ledger.turns++; if (event.minionId) this.active.add(event.minionId); this.ledger.maxConcurrent = Math.max(this.ledger.maxConcurrent, this.active.size); }
    if ((/turn\.(end|ended|complete|completed|error|failed)$/.test(type) || type === 'minion.sleep') && event.minionId) this.active.delete(event.minionId);
    if (/model\.(end|ended|complete|completed|response|error)$/.test(type)) {
      this.ledger.modelMs += event.durationMs ?? 0;
      this.ledger.modelRequests++;
      if (type.endsWith('error')) this.ledger.failedModelRequests++;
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
    if (type === 'runtime.completed' || type === 'runtime.complete' || type === 'task.completed') this.ledger.completed = true;
    // Usage is counted only at model-response level; turn totals are observational duplicates.
    if (event.usage && type.startsWith('model.')) {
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
    this.observer?.(entry);
  }
  persistState(state: JsonObject): void {
    const stamped = this.runId ? { runId: this.runId, ...state } : state;
    const target = join(this.directory, 'state.json');
    const tmp = `${target}.tmp`;
    const body = `${JSON.stringify(stamped, null, 2)}\n`;
    writeFileSync(tmp, body, 'utf8');
    try {
      renameSync(tmp, target);
    } catch (renameError) {
      const code = (renameError as NodeJS.ErrnoException | undefined)?.code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
        writeFileSync(target, body, 'utf8');
      } else {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw renameError;
      }
    }
    this.onPersistState?.(stamped);
  }
  /** Non-blocking async atomic state flush used by Runtime/CLI so large multi-minion histories never stall the event loop. */
  persistStateAsync(state: JsonObject): Promise<void> {
    const stamped = this.runId ? { runId: this.runId, ...state } : state;
    this.onPersistState?.(stamped);
    const target = join(this.directory, 'state.json');
    const tmp = `${target}.tmp`;
    const body = `${JSON.stringify(stamped, null, 2)}\n`;
    const writeOp = async (): Promise<void> => {
      await writeFile(tmp, body, 'utf8');
      try {
        await rename(tmp, target);
      } catch (renameError) {
        const code = (renameError as NodeJS.ErrnoException | undefined)?.code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
          await rm(tmp, { force: true }).catch(() => {});
          await writeFile(target, body, 'utf8');
        } else {
          await rm(tmp, { force: true }).catch(() => {});
          throw renameError;
        }
      }
    };
    const next = this.asyncPersistChain.then(writeOp);
    this.asyncPersistChain = next.catch(() => {});
    return next;
  }
  summary(): LedgerSummary {
    const totalEvents = this.pricedUsageEvents + this.unpricedUsageEvents;
    const configuredVals = Object.values(this.prices);
    const pricingConfigured = totalEvents > 0
      ? this.unpricedUsageEvents === 0
      : configuredVals.length > 0 && configuredVals.every(p => hasModelPrice(p));
    const cachePricingConfigured = totalEvents > 0
      ? this.unpricedCacheEvents === 0
      : configuredVals.length > 0 && configuredVals.every(p => hasCachedPrice(p));
    let cumulativeUsage: Usage | undefined;
    if (this.priorUsage) {
      cumulativeUsage = structuredClone(this.priorUsage);
      add(cumulativeUsage, this.ledger.usage);
    }
    return structuredClone({
      ...this.ledger,
      ...(this.priorUsage ? { priorUsage: this.priorUsage, cumulativeUsage } : {}),
      elapsedMs: this.priorElapsedMs + (Date.now() - this.started),
      pricingConfigured,
      estimatedCost: pricingConfigured ? this.costAcc : null,
      savedCacheCost: cachePricingConfigured ? this.savedCacheAcc : null,
    });
  }
  finish(): LedgerSummary {
    const summary = this.summary();
    writeFileSync(join(this.directory, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    return summary;
  }
}
