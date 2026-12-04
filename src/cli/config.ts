import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ModelConfig, RuntimeLimits } from '../core/types/index.js';

export interface ClawConfig {
  defaultModel: string;
  models: Record<string, ModelConfig>;
  limits?: RuntimeLimits;
  maxSteps?: number;
  /** Consecutive no-progress steps (repeated identical calls and results) before a wake pauses. */
  maxStalledSteps?: number;
  maxOutputChars?: number;
  commandTimeoutMs?: number;
  /** Per-attempt model HTTP timeout. */
  requestTimeoutMs?: number;
  /** Retries for transient model failures (5xx/524, 429, timeouts, connection errors); 0 disables. */
  maxRetries?: number;
  retryBaseDelayMs?: number;
  /** Longest accepted backoff or server Retry-After; longer requested waits fail fast. */
  maxRetryDelayMs?: number;
  snapshot?: 'noop' | 'git-shadow';
  promptFile?: string;
}

const LIMIT_KEYS = new Set(['maxMinions', 'maxConcurrent', 'maxTurns', 'maxTokens', 'maxDeadlockWakeups', 'warnTokens']);
const ZERO_ALLOWED = new Set(['maxDeadlockWakeups', 'warnTokens', 'maxRetries']);

export async function loadConfig(path: string): Promise<ClawConfig> {
  const raw: unknown = JSON.parse(await readFile(resolve(path), 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Configuration must be a JSON object');
  const config = raw as ClawConfig;
  if (typeof config.defaultModel !== 'string' || !config.defaultModel) throw new Error('defaultModel must name a configured model alias');
  if (!config.models || typeof config.models !== 'object' || Array.isArray(config.models) || !config.models[config.defaultModel]) throw new Error('models must include defaultModel');
  for (const [alias, model] of Object.entries(config.models)) {
    if (!model || typeof model !== 'object' || typeof model.model !== 'string' || !model.model) throw new Error(`models.${alias}.model must be a nonempty string`);
    if (model.baseUrl) { const url = new URL(model.baseUrl); if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`models.${alias}.baseUrl must use HTTP(S)`); }
    if (model.apiKeyEnv !== undefined && (typeof model.apiKeyEnv !== 'string' || !model.apiKeyEnv)) throw new Error(`models.${alias}.apiKeyEnv must be a nonempty string`);
    if (model.description !== undefined && typeof model.description !== 'string') throw new Error(`models.${alias}.description must be a string`);
    if (model.stream !== undefined && typeof model.stream !== 'boolean') throw new Error(`models.${alias}.stream must be a boolean`);
    if (model.thinkingLevel !== undefined && (typeof model.thinkingLevel !== 'string' || !model.thinkingLevel.trim())) throw new Error(`models.${alias}.thinkingLevel must be a nonempty string`);
    if (model.thinkingLevels !== undefined && (!Array.isArray(model.thinkingLevels) || model.thinkingLevels.some(lvl => typeof lvl !== 'string' || !lvl.trim()))) throw new Error(`models.${alias}.thinkingLevels must be an array of nonempty strings`);
    if (model.thinkingField !== undefined && (typeof model.thinkingField !== 'string' || !model.thinkingField.trim())) throw new Error(`models.${alias}.thinkingField must be a nonempty string`);
    if (model.requestOptions !== undefined && (!model.requestOptions || typeof model.requestOptions !== 'object' || Array.isArray(model.requestOptions))) throw new Error(`models.${alias}.requestOptions must be a JSON object`);
    for (const field of ['inputCostPerMillion', 'outputCostPerMillion'] as const) if (model[field] !== undefined && (!Number.isFinite(model[field]) || model[field]! < 0)) throw new Error(`models.${alias}.${field} must be nonnegative`);
  }
  for (const [name, value] of Object.entries(config.limits ?? {})) {
    if (!LIMIT_KEYS.has(name)) throw new Error(`Unknown limit: limits.${name}`);
    if (!Number.isSafeInteger(value) || Number(value) < (ZERO_ALLOWED.has(name) ? 0 : 1)) throw new Error(`limits.${name} must be a positive integer (maxDeadlockWakeups/warnTokens may be zero)`);
  }
  for (const name of ['maxSteps', 'maxStalledSteps', 'maxOutputChars', 'commandTimeoutMs', 'requestTimeoutMs', 'maxRetries', 'retryBaseDelayMs', 'maxRetryDelayMs'] as const) {
    const value = config[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < (ZERO_ALLOWED.has(name) ? 0 : 1))) throw new Error(`${name} must be a ${ZERO_ALLOWED.has(name) ? 'nonnegative' : 'positive'} integer`);
  }
  if (config.snapshot && config.snapshot !== 'noop' && config.snapshot !== 'git-shadow') throw new Error('snapshot must be noop or git-shadow');
  return config;
}
