import type { RuntimeLimits, Usage } from '../types/index.js';
import { DEFAULT_RUNTIME_LIMITS } from './actor.js';

/** Provider KV-cached input tokens cost ~0.1x and near-zero prefill compute; weight at 0.2x so warm multi-turn / prefix-cached teams are not penalized as uncached tokens while still bounding loops. */
export const CACHED_TOKEN_WEIGHT = 0.2;

export function warnTokensFor(maxTokens: number, warnTokens?: number): number {
  if (warnTokens !== undefined) return warnTokens;
  return maxTokens > 0 ? Math.floor(maxTokens * 0.8) : 0;
}

export function assertValidRuntimeLimits(limits: Required<RuntimeLimits>): void {
  for (const [key, value] of Object.entries(limits)) {
    const minimum = key === 'maxConcurrent' ? 1 : 0;
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < minimum) {
      throw new Error(`Invalid runtime limit ${key}: ${value}`);
    }
  }
}

/** Merge supplied limits over defaults and derive warnTokens when omitted. */
export function resolveRuntimeLimits(supplied?: RuntimeLimits): Required<RuntimeLimits> {
  const filtered = Object.fromEntries(Object.entries(supplied ?? {}).filter(([, value]) => value !== undefined));
  const merged = { ...DEFAULT_RUNTIME_LIMITS, ...filtered } as Omit<Required<RuntimeLimits>, 'warnTokens'> & { warnTokens?: number };
  const limits: Required<RuntimeLimits> = {
    ...merged,
    warnTokens: warnTokensFor(merged.maxTokens, merged.warnTokens),
  };
  assertValidRuntimeLimits(limits);
  return limits;
}

/** Apply a live limits patch while preserving the previous warnTokens unless maxTokens/warnTokens changed. */
export function mergeRuntimeLimits(current: Required<RuntimeLimits>, patch: Partial<RuntimeLimits>): Required<RuntimeLimits> {
  const nextMaxTokens = patch.maxTokens ?? current.maxTokens;
  const nextWarnTokens = patch.warnTokens !== undefined
    ? patch.warnTokens
    : patch.maxTokens !== undefined
      ? warnTokensFor(nextMaxTokens)
      : current.warnTokens;
  const candidate: Required<RuntimeLimits> = {
    maxMinions: patch.maxMinions ?? current.maxMinions,
    maxConcurrent: patch.maxConcurrent ?? current.maxConcurrent,
    maxTurns: patch.maxTurns ?? current.maxTurns,
    maxTokens: nextMaxTokens,
    warnTokens: nextWarnTokens,
    maxDeadlockWakeups: patch.maxDeadlockWakeups ?? current.maxDeadlockWakeups,
  };
  assertValidRuntimeLimits(candidate);
  return candidate;
}

/** Budget weight: non-cached tokens count 1x; cached input tokens count CACHED_TOKEN_WEIGHT (bounded by input/total). */
export function budgetTokensOf(usage: Usage): number {
  const total = Number.isFinite(usage.totalTokens) && usage.totalTokens > 0 ? usage.totalTokens : 0;
  const rawCached = typeof usage.cachedInputTokens === 'number' && Number.isFinite(usage.cachedInputTokens) && usage.cachedInputTokens > 0
    ? usage.cachedInputTokens
    : 0;
  const cached = Math.min(rawCached, usage.inputTokens > 0 ? usage.inputTokens : total);
  if (cached <= 0) return total;
  return Math.max(0, total - cached) + Math.ceil(cached * CACHED_TOKEN_WEIGHT);
}

/** Accumulate one usage report into aggregate and per-minion ledgers; returns the step's weighted budget tokens. */
export function addUsageTo(target: Usage, usage: Usage): void {
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens'] as const) {
    const amount = usage[key];
    if (Number.isFinite(amount) && amount >= 0) target[key] += amount;
  }
  for (const key of ['cachedInputTokens', 'cacheWriteInputTokens', 'reasoningTokens'] as const) {
    const amount = usage[key];
    if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) {
      target[key] = (target[key] ?? 0) + amount;
    }
  }
}
