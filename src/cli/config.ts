import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ModelConfig, RuntimeLimits } from '../core/types/index.js';

export interface ClawConfig {
  defaultModel: string;
  models: Record<string, ModelConfig>;
  limits?: RuntimeLimits;
  maxSteps?: number;
  maxOutputChars?: number;
  commandTimeoutMs?: number;
  snapshot?: 'noop' | 'git-shadow';
  promptFile?: string;
}

export async function loadConfig(path: string): Promise<ClawConfig> {
  const raw: unknown = JSON.parse(await readFile(resolve(path), 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Configuration must be a JSON object');
  const config = raw as ClawConfig;
  if (typeof config.defaultModel !== 'string' || !config.defaultModel) throw new Error('defaultModel must name a configured model alias');
  if (!config.models || typeof config.models !== 'object' || Array.isArray(config.models) || !config.models[config.defaultModel]) throw new Error('models must include defaultModel');
  for (const [alias, model] of Object.entries(config.models)) {
    if (!model || typeof model !== 'object' || typeof model.model !== 'string' || !model.model) throw new Error(`models.${alias}.model must be a nonempty string`);
    if (model.baseUrl) { const url = new URL(model.baseUrl); if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`models.${alias}.baseUrl must use HTTP(S)`); }
    for (const field of ['inputCostPerMillion', 'outputCostPerMillion'] as const) if (model[field] !== undefined && (!Number.isFinite(model[field]) || model[field]! < 0)) throw new Error(`models.${alias}.${field} must be nonnegative`);
  }
  for (const [name, value] of Object.entries(config.limits ?? {})) if (!Number.isSafeInteger(value) || Number(value) < (name === 'maxDeadlockWakeups' ? 0 : 1)) throw new Error(`limits.${name} must be a positive integer (deadlock wakeups may be zero)`);
  for (const name of ['maxSteps', 'maxOutputChars', 'commandTimeoutMs'] as const) if (config[name] !== undefined && (!Number.isSafeInteger(config[name]) || config[name]! < 1)) throw new Error(`${name} must be a positive integer`);
  if (config.snapshot && config.snapshot !== 'noop' && config.snapshot !== 'git-shadow') throw new Error('snapshot must be noop or git-shadow');
  return config;
}
