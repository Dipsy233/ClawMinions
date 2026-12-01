import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonObject, RuntimeEvent, Telemetry, Usage } from '../../core/types/index.js';

export interface LedgerSummary {
  elapsedMs: number;
  modelMs: number;
  toolMs: number;
  maxConcurrent: number;
  turns: number;
  toolCalls: number;
  errors: number;
  retries: number;
  completed: boolean;
  usage: Usage;
  byMinion: Record<string, Usage>;
  byModel: Record<string, Usage>;
  promptCharacters: number;
  toolDescriptionCharacters: number;
  estimatedCost: number;
}
const zero = (): Usage => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
function add(target: Usage, usage: Usage): void { target.inputTokens += usage.inputTokens; target.outputTokens += usage.outputTokens; target.totalTokens += usage.totalTokens; }

/** Synchronous small JSONL writes keep the ledger durable across abrupt stops. */
export class FileTelemetry implements Telemetry {
  private readonly started = Date.now();
  private active = new Set<string>();
  private readonly prices: Record<string, { inputCostPerMillion?: number; outputCostPerMillion?: number }>;
  private readonly ledger: LedgerSummary = { elapsedMs: 0, modelMs: 0, toolMs: 0, maxConcurrent: 0, turns: 0, toolCalls: 0, errors: 0, retries: 0, completed: false, usage: zero(), byMinion: {}, byModel: {}, promptCharacters: 0, toolDescriptionCharacters: 0, estimatedCost: 0 };
  constructor(readonly directory: string, prices: Record<string, { inputCostPerMillion?: number; outputCostPerMillion?: number }> = {}, private readonly observer?: (event: RuntimeEvent) => void) {
    this.prices = prices;
    mkdirSync(directory, { recursive: true });
  }
  emit(event: RuntimeEvent): void {
    const entry = { ...event, timestamp: event.timestamp ?? new Date().toISOString() };
    appendFileSync(join(this.directory, 'events.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
    const type = event.type;
    if (/turn\.(start|started)$/.test(type) || type === 'minion.wake') { this.ledger.turns++; if (event.minionId) this.active.add(event.minionId); this.ledger.maxConcurrent = Math.max(this.ledger.maxConcurrent, this.active.size); }
    if ((/turn\.(end|ended|complete|completed|error|failed)$/.test(type) || type === 'minion.sleep') && event.minionId) this.active.delete(event.minionId);
    if (/model\.(end|ended|complete|completed|response|error)$/.test(type)) this.ledger.modelMs += event.durationMs ?? 0;
    if (/tool\.(end|ended|complete|completed|result|error)$/.test(type)) { this.ledger.toolCalls++; this.ledger.toolMs += event.durationMs ?? 0; }
    if (type.includes('error') || type.includes('failed')) this.ledger.errors++;
    if (type === 'snapshot.restored') this.ledger.retries++;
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
    writeFileSync(`${target}.tmp`, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    renameSync(`${target}.tmp`, target);
  }
  summary(): LedgerSummary { return structuredClone({ ...this.ledger, elapsedMs: Date.now() - this.started }); }
  finish(): LedgerSummary {
    const summary = this.summary();
    writeFileSync(join(this.directory, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    return summary;
  }
}
