import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonObject, RuntimeEvent, Telemetry, Usage } from '../../core/types/index.js';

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
  byMinion: Record<string, Usage>;
  byModel: Record<string, Usage>;
  promptCharacters: number;
  toolDescriptionCharacters: number;
  estimatedCost: number;
}
const zero = (): Usage => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
function add(target: Usage, usage: Usage): void {
  target.inputTokens += usage.inputTokens;
  target.outputTokens += usage.outputTokens;
  target.totalTokens += usage.totalTokens;
  if (typeof usage.cachedInputTokens === 'number' && Number.isFinite(usage.cachedInputTokens) && usage.cachedInputTokens >= 0) {
    target.cachedInputTokens = (target.cachedInputTokens ?? 0) + usage.cachedInputTokens;
  }
  if (typeof usage.reasoningTokens === 'number' && Number.isFinite(usage.reasoningTokens) && usage.reasoningTokens >= 0) {
    target.reasoningTokens = (target.reasoningTokens ?? 0) + usage.reasoningTokens;
  }
}
function count(target: Record<string, number>, key: string | undefined): void { if (key) target[key] = (target[key] ?? 0) + 1; }

export interface FileTelemetryOptions {
  /** Stamped on every event, state and summary so mixed or copied files stay attributable. */
  runId?: string;
}

/** Synchronous small JSONL writes keep the ledger durable across abrupt stops. One instance = one run directory. */
export class FileTelemetry implements Telemetry {
  private readonly started = Date.now();
  private active = new Set<string>();
  private readonly prices: Record<string, { inputCostPerMillion?: number; outputCostPerMillion?: number }>;
  private readonly runId?: string;
  private readonly ledger: LedgerSummary = {
    elapsedMs: 0, modelMs: 0, toolMs: 0, maxConcurrent: 0, turns: 0,
    modelRequests: 0, failedModelRequests: 0, modelRetries: 0, requestsByMinion: {}, requestsByModel: {}, requestBytes: 0,
    toolCalls: 0, toolsSkipped: 0, errors: 0, restores: 0, completed: false,
    usage: zero(), byMinion: {}, byModel: {}, promptCharacters: 0, toolDescriptionCharacters: 0, estimatedCost: 0,
  };
  constructor(readonly directory: string, prices: Record<string, { inputCostPerMillion?: number; outputCostPerMillion?: number }> = {}, private readonly observer?: (event: RuntimeEvent) => void, options: FileTelemetryOptions = {}) {
    this.prices = prices;
    this.runId = options.runId;
    if (this.runId) this.ledger.runId = this.runId;
    mkdirSync(directory, { recursive: true });
  }
  emit(event: RuntimeEvent): void {
    const entry = { ...(this.runId ? { runId: this.runId } : {}), ...event, timestamp: event.timestamp ?? new Date().toISOString() };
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
      if (event.minionId) add(this.ledger.byMinion[event.minionId] ??= zero(), event.usage);
      if (event.model) {
        add(this.ledger.byModel[event.model] ??= zero(), event.usage);
        const price = this.prices[event.model];
        this.ledger.estimatedCost += (event.usage.inputTokens * (price?.inputCostPerMillion ?? 0) + event.usage.outputTokens * (price?.outputCostPerMillion ?? 0)) / 1_000_000;
      }
    }
    this.ledger.promptCharacters += Number(event.data?.promptCharacters ?? 0);
    this.ledger.toolDescriptionCharacters += Number(event.data?.toolDescriptionCharacters ?? 0);
    this.observer?.(entry);
  }
  persistState(state: JsonObject): void {
    const target = join(this.directory, 'state.json');
    writeFileSync(`${target}.tmp`, `${JSON.stringify(this.runId ? { runId: this.runId, ...state } : state, null, 2)}\n`, 'utf8');
    renameSync(`${target}.tmp`, target);
  }
  summary(): LedgerSummary { return structuredClone({ ...this.ledger, elapsedMs: Date.now() - this.started }); }
  finish(): LedgerSummary {
    const summary = this.summary();
    writeFileSync(join(this.directory, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    return summary;
  }
}
