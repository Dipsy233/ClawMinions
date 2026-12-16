import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { normalizeModelProtocol } from '../adapters/llm/model-protocol.js';
import type { McpServerConfig } from '../capabilities/mcp/index.js';
import type { CompactConfig, JsonObject, ModelConfig, RuntimeLimits } from '../core/types/index.js';

/** Standalone budget & runtime execution configuration (`limits.json`), shared across model profiles. */
export interface ClawLimitsConfig {
  limits?: RuntimeLimits;
  maxSteps?: number;
  /** Consecutive no-progress steps (repeated identical calls and results) before a wake pauses. */
  maxStalledSteps?: number;
  maxOutputChars?: number;
  commandTimeoutMs?: number;
  /** Per-attempt model HTTP timeout. */
  requestTimeoutMs?: number;
  /** Max silence without headers or SSE/body chunks before aborting and retrying. */
  streamIdleTimeoutMs?: number;
  /** Retries for transient model failures (5xx/524, 429, timeouts, connection errors); 0 disables. */
  maxRetries?: number;
  retryBaseDelayMs?: number;
  /** Longest accepted backoff or server Retry-After; longer requested waits fail fast. */
  maxRetryDelayMs?: number;
  /** Built-in ('noop' | 'git-shadow') or plugin-registered workspace snapshot mode. */
  snapshot?: string;
  /** Max retained snapshot directories in .claw/snapshots (default 20; 0 disables auto-GC). */
  snapshotMaxCount?: number;
  /** Additional path segment names excluded from git-shadow snapshots. */
  snapshotExclude?: string[];
}

/**
 * Parse JSON or JSONC (JSON with `//` line comments, `/* ... *\/` block comments, and trailing commas).
 * String literals (including URLs like `https://...`) are preserved verbatim.
 */
export function parseJsonc(text: string): unknown {
  const src = text.startsWith('\uFEFF') ? text.slice(1) : text;
  let stripped = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (inString) {
      stripped += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      stripped += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i++;
      if (i < src.length) stripped += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') stripped += '\n';
        i++;
      }
      i++; // skip closing '/'
      continue;
    }
    stripped += ch;
  }

  // Remove trailing commas before `}` or `]` outside strings
  let out = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < stripped.length && /\s/.test(stripped[j]!)) j++;
      if (stripped[j] === '}' || stripped[j] === ']') continue;
    }
    out += ch;
  }
  return JSON.parse(out);
}

/** Shared global model defaults declared at profile or config root and inherited by every alias in `models`. */
export interface ModelDefaults {
  model?: string;
  protocol?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  contextWindowTokens?: number;
  maxTokens?: number;
  stream?: boolean;
  thinkingLevel?: string;
  thinkingField?: string;
  requestOptions?: JsonObject;
  inputCostPerMillion?: number;
  cachedInputCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  outputCostPerMillion?: number;
}

export const MODEL_DEFAULT_KEYS = [
  'model', 'protocol', 'baseUrl', 'apiKey', 'apiKeyEnv', 'headers',
  'contextWindowTokens', 'maxTokens', 'stream', 'thinkingLevel', 'thinkingField', 'requestOptions',
  'inputCostPerMillion', 'cachedInputCostPerMillion', 'cacheWriteCostPerMillion', 'outputCostPerMillion',
] as const;

export function parseCompactConfig(raw: unknown): CompactConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('compact must be a JSON object');
  for (const key of Object.keys(raw)) {
    if (!['enabled', 'thresholdPercent', 'maxRequests'].includes(key)) throw new Error(`Unknown compact configuration key: ${key}`);
  }
  const { enabled, thresholdPercent, maxRequests } = raw as CompactConfig;
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('compact.enabled must be boolean');
  if (thresholdPercent !== undefined && (!Number.isSafeInteger(thresholdPercent) || thresholdPercent < 1 || thresholdPercent > 100)) {
    throw new Error('compact.thresholdPercent must be an integer from 1 to 100');
  }
  if (maxRequests !== undefined && (!Number.isSafeInteger(maxRequests) || maxRequests < 0)) throw new Error('compact.maxRequests must be a nonnegative integer');
  return raw as CompactConfig;
}

export interface ClawConfig extends ClawLimitsConfig, ModelDefaults {
  compact?: CompactConfig;
  defaultModel: string;
  models: Record<string, ModelConfig>;
  promptFile?: string;
  /** Optional MCP servers exposed as deferred capability bundles (0 schema tokens until activated or delegated). */
  mcpServers?: Record<string, McpServerConfig>;
  /** Optional plugin module paths or package names loaded into ClawPluginAPI at startup. */
  plugins?: string[];
  /** Optional free-form UI personalization object forwarded to TUI / presentation plugins. */
  ui?: JsonObject;
}

const CONFIG_KEYS = new Set([
  'defaultModel', 'models', ...MODEL_DEFAULT_KEYS,
  'limits', 'maxSteps', 'maxStalledSteps', 'maxOutputChars',
  'commandTimeoutMs', 'requestTimeoutMs', 'streamIdleTimeoutMs', 'maxRetries',
  'retryBaseDelayMs', 'maxRetryDelayMs', 'snapshot', 'snapshotMaxCount', 'snapshotExclude',
  'promptFile', 'mcpServers', 'plugins', 'ui', 'compact',
]);
export const MODEL_KEYS = new Set([
  'model', 'protocol', 'description', 'baseUrl', 'apiKey', 'apiKeyEnv',
  'inputCostPerMillion', 'cachedInputCostPerMillion', 'cacheWriteCostPerMillion', 'outputCostPerMillion',
  'headers', 'stream', 'maxTokens', 'contextWindowTokens', 'thinkingLevel', 'thinkingField', 'requestOptions',
]);
export const LIMIT_KEYS = new Set(['maxMinions', 'maxConcurrent', 'maxTurns', 'maxTokens', 'maxDeadlockWakeups', 'warnTokens']);
export const RUNTIME_EXEC_KEYS = [
  'maxSteps', 'maxStalledSteps', 'maxOutputChars', 'commandTimeoutMs', 'requestTimeoutMs',
  'streamIdleTimeoutMs', 'maxRetries', 'retryBaseDelayMs', 'maxRetryDelayMs', 'snapshotMaxCount',
] as const;
const LIMITS_FILE_KEYS = new Set([
  'limits', ...LIMIT_KEYS, ...RUNTIME_EXEC_KEYS, 'snapshot', 'snapshotExclude',
]);
export const MCP_KEYS = new Set([
  'command', 'args', 'env', 'cwd', 'url', 'headers', 'timeoutMs', 'bundle', 'deferred', 'description', 'enabled',
]);
const ZERO_ALLOWED = new Set([
  'maxMinions', 'maxTurns', 'maxTokens', 'maxDeadlockWakeups', 'warnTokens',
  'maxSteps', 'maxStalledSteps', 'maxRetries', 'snapshotMaxCount',
]);

export function assertStringMap(value: unknown, label: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object of string values`);
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string') throw new Error(`${label}.${k} must be a string`);
  }
}

/**
 * Validate optional top-level global model defaults and inherit them into each alias in `models`.
 * Per-alias fields always win (local > global); `headers` and `requestOptions` shallow-merge with local keys winning;
 * an alias declaring either `apiKey` or `apiKeyEnv` overrides both global credential fields.
 */
export function applyModelDefaults(models: unknown, defaults?: Record<string, unknown>): unknown {
  if (!defaults) return models;
  const hasDefaults = MODEL_DEFAULT_KEYS.some(key => defaults[key] !== undefined);
  if (!hasDefaults) return models;
  if (defaults.model !== undefined && (typeof defaults.model !== 'string' || !defaults.model.trim())) {
    throw new Error('model must be a nonempty string');
  }
  if (defaults.protocol !== undefined) {
    if (typeof defaults.protocol !== 'string' || !defaults.protocol.trim()) {
      throw new Error('protocol must be a nonempty string');
    }
    try {
      normalizeModelProtocol(defaults.protocol);
    } catch (err) {
      throw new Error(`protocol: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (defaults.baseUrl !== undefined) {
    if (typeof defaults.baseUrl !== 'string' || !defaults.baseUrl.trim()) {
      throw new Error('baseUrl must be a nonempty HTTP(S) URL');
    }
    const url = new URL(defaults.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('baseUrl must use HTTP(S)');
  }
  if (defaults.apiKey !== undefined && typeof defaults.apiKey !== 'string') {
    throw new Error('apiKey must be a string');
  }
  if (defaults.apiKeyEnv !== undefined && (typeof defaults.apiKeyEnv !== 'string' || !defaults.apiKeyEnv)) {
    throw new Error('apiKeyEnv must be a nonempty string');
  }
  if (defaults.headers !== undefined) assertStringMap(defaults.headers, 'headers');
  if (defaults.contextWindowTokens !== undefined && (typeof defaults.contextWindowTokens !== 'number' || !Number.isSafeInteger(defaults.contextWindowTokens) || defaults.contextWindowTokens < 1)) {
    throw new Error('contextWindowTokens must be a positive integer');
  }
  if (defaults.maxTokens !== undefined && (typeof defaults.maxTokens !== 'number' || !Number.isSafeInteger(defaults.maxTokens) || defaults.maxTokens < 1)) {
    throw new Error('maxTokens must be a positive integer');
  }
  if (defaults.stream !== undefined && typeof defaults.stream !== 'boolean') {
    throw new Error('stream must be a boolean');
  }
  if (defaults.thinkingLevel !== undefined && (typeof defaults.thinkingLevel !== 'string' || !defaults.thinkingLevel.trim())) {
    throw new Error('thinkingLevel must be a nonempty string');
  }
  if (defaults.thinkingField !== undefined && (typeof defaults.thinkingField !== 'string' || !defaults.thinkingField.trim())) {
    throw new Error('thinkingField must be a nonempty string');
  }
  if (defaults.requestOptions !== undefined && (!defaults.requestOptions || typeof defaults.requestOptions !== 'object' || Array.isArray(defaults.requestOptions))) {
    throw new Error('requestOptions must be a JSON object');
  }
  for (const field of ['inputCostPerMillion', 'cachedInputCostPerMillion', 'cacheWriteCostPerMillion', 'outputCostPerMillion'] as const) {
    if (defaults[field] !== undefined && (typeof defaults[field] !== 'number' || !Number.isFinite(defaults[field]) || defaults[field] < 0)) {
      throw new Error(`${field} must be nonnegative`);
    }
  }
  if (!models || typeof models !== 'object' || Array.isArray(models)) return models;

  const sharedHeaders = defaults.headers as Record<string, string> | undefined;
  const sharedReqOpts = defaults.requestOptions as Record<string, unknown> | undefined;
  const scalarKeys = [
    'model', 'protocol', 'baseUrl', 'contextWindowTokens', 'maxTokens', 'stream',
    'thinkingLevel', 'thinkingField',
    'inputCostPerMillion', 'cachedInputCostPerMillion', 'cacheWriteCostPerMillion', 'outputCostPerMillion',
  ] as const;

  const out: Record<string, unknown> = {};
  for (const [alias, rawEntry] of Object.entries(models as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      out[alias] = rawEntry;
      continue;
    }
    const entry = rawEntry as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...entry };
    for (const key of scalarKeys) {
      if (merged[key] === undefined && defaults[key] !== undefined) merged[key] = defaults[key];
    }
    const aliasSetsCred = entry.apiKey !== undefined || entry.apiKeyEnv !== undefined;
    if (!aliasSetsCred) {
      if (defaults.apiKey !== undefined) merged.apiKey = defaults.apiKey;
      if (defaults.apiKeyEnv !== undefined) merged.apiKeyEnv = defaults.apiKeyEnv;
    }
    if (sharedHeaders) {
      if (entry.headers === undefined) {
        merged.headers = { ...sharedHeaders };
      } else if (entry.headers && typeof entry.headers === 'object' && !Array.isArray(entry.headers)) {
        merged.headers = { ...sharedHeaders, ...(entry.headers as Record<string, unknown>) };
      }
    }
    if (sharedReqOpts) {
      if (entry.requestOptions === undefined) {
        merged.requestOptions = { ...sharedReqOpts };
      } else if (entry.requestOptions && typeof entry.requestOptions === 'object' && !Array.isArray(entry.requestOptions)) {
        merged.requestOptions = { ...sharedReqOpts, ...(entry.requestOptions as Record<string, unknown>) };
      }
    }
    out[alias] = merged;
  }
  return out;
}

export function validateModelsMap(models: unknown, defaultModel?: string): Record<string, ModelConfig> {
  if (!models || typeof models !== 'object' || Array.isArray(models)) {
    throw new Error('models must be a non-empty JSON object');
  }
  const entries = Object.entries(models);
  if (!entries.length) throw new Error('models must contain at least one model alias');
  if (defaultModel !== undefined && !(models as Record<string, unknown>)[defaultModel]) {
    throw new Error('models must include defaultModel');
  }
  for (const [alias, rawModel] of entries) {
    const model = rawModel as ModelConfig;
    if (!model || typeof model !== 'object' || Array.isArray(model) || typeof model.model !== 'string' || !model.model) {
      throw new Error(`models.${alias}.model must be a nonempty string`);
    }
    for (const key of Object.keys(model)) {
      if (!MODEL_KEYS.has(key)) throw new Error(`Unknown model configuration key: models.${alias}.${key}`);
    }
    if (model.protocol !== undefined) {
      if (typeof model.protocol !== 'string' || !model.protocol.trim()) {
        throw new Error(`models.${alias}.protocol must be a nonempty string`);
      }
      try {
        normalizeModelProtocol(model.protocol);
      } catch (err) {
        throw new Error(`models.${alias}.protocol: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (model.baseUrl) {
      const url = new URL(model.baseUrl);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`models.${alias}.baseUrl must use HTTP(S)`);
    }
    if (model.apiKey !== undefined && typeof model.apiKey !== 'string') throw new Error(`models.${alias}.apiKey must be a string`);
    if (model.apiKeyEnv !== undefined && (typeof model.apiKeyEnv !== 'string' || !model.apiKeyEnv)) throw new Error(`models.${alias}.apiKeyEnv must be a nonempty string`);
    if (model.description !== undefined && typeof model.description !== 'string') throw new Error(`models.${alias}.description must be a string`);
    if (model.headers !== undefined) assertStringMap(model.headers, `models.${alias}.headers`);
    if (model.stream !== undefined && typeof model.stream !== 'boolean') throw new Error(`models.${alias}.stream must be a boolean`);
    if (model.maxTokens !== undefined && (!Number.isSafeInteger(model.maxTokens) || model.maxTokens < 1)) {
      throw new Error(`models.${alias}.maxTokens must be a positive integer`);
    }
    if (model.contextWindowTokens !== undefined && (!Number.isSafeInteger(model.contextWindowTokens) || model.contextWindowTokens < 1)) {
      throw new Error(`models.${alias}.contextWindowTokens must be a positive integer`);
    }
    if (model.thinkingLevel !== undefined && (typeof model.thinkingLevel !== 'string' || !model.thinkingLevel.trim())) throw new Error(`models.${alias}.thinkingLevel must be a nonempty string`);
    if (model.thinkingField !== undefined && (typeof model.thinkingField !== 'string' || !model.thinkingField.trim())) throw new Error(`models.${alias}.thinkingField must be a nonempty string`);
    if (model.requestOptions !== undefined && (!model.requestOptions || typeof model.requestOptions !== 'object' || Array.isArray(model.requestOptions))) throw new Error(`models.${alias}.requestOptions must be a JSON object`);
    for (const field of ['inputCostPerMillion', 'cachedInputCostPerMillion', 'cacheWriteCostPerMillion', 'outputCostPerMillion'] as const) {
      if (model[field] !== undefined && (!Number.isFinite(model[field]) || model[field]! < 0)) throw new Error(`models.${alias}.${field} must be nonnegative`);
    }
  }
  return models as Record<string, ModelConfig>;
}

export function validateLimitsObject(limits: unknown): RuntimeLimits {
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
    throw new Error('limits must be a JSON object');
  }
  for (const [name, value] of Object.entries(limits)) {
    if (!LIMIT_KEYS.has(name)) throw new Error(`Unknown limit: limits.${name}`);
    if (!Number.isSafeInteger(value) || Number(value) < (ZERO_ALLOWED.has(name) ? 0 : 1)) {
      throw new Error(`limits.${name} must be a ${ZERO_ALLOWED.has(name) ? 'nonnegative' : 'positive'} integer (0 = unlimited/disabled, maxConcurrent >= 1)`);
    }
  }
  return limits as RuntimeLimits;
}

/** Validate a standalone `limits.json` object (supports both nested `limits.{...}` and top-level limit keys). */
export function parseLimitsConfig(raw: unknown): ClawLimitsConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Limits configuration must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!LIMITS_FILE_KEYS.has(key)) throw new Error(`Unknown limits configuration key: ${key}`);
  }
  const out: ClawLimitsConfig = {};
  const mergedLimits: Record<string, unknown> = {};
  if (obj.limits !== undefined) {
    Object.assign(mergedLimits, validateLimitsObject(obj.limits));
  }
  for (const key of LIMIT_KEYS) {
    if (obj[key] !== undefined) mergedLimits[key] = obj[key];
  }
  if (Object.keys(mergedLimits).length) {
    out.limits = validateLimitsObject(mergedLimits);
  }
  for (const name of RUNTIME_EXEC_KEYS) {
    const value = obj[name];
    if (value !== undefined) {
      if (!Number.isSafeInteger(value) || Number(value) < (ZERO_ALLOWED.has(name) ? 0 : 1)) {
        throw new Error(`${name} must be a ${ZERO_ALLOWED.has(name) ? 'nonnegative' : 'positive'} integer`);
      }
      out[name] = value as number;
    }
  }
  if (obj.snapshot !== undefined) {
    if (typeof obj.snapshot !== 'string' || !obj.snapshot.trim()) {
      throw new Error('snapshot must be a nonempty string (e.g. "noop" or "git-shadow")');
    }
    out.snapshot = obj.snapshot.trim();
  }
  if (obj.snapshotExclude !== undefined) {
    if (!Array.isArray(obj.snapshotExclude) || obj.snapshotExclude.some(s => typeof s !== 'string' || !s.trim())) {
      throw new Error('snapshotExclude must be an array of nonempty strings');
    }
    out.snapshotExclude = obj.snapshotExclude as string[];
  }
  return out;
}

export function validateMcpServerEntry(name: string, srv: unknown): McpServerConfig {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error(`mcpServers.${name} key must match /^[a-zA-Z0-9_-]+$/`);
  if (!srv || typeof srv !== 'object' || Array.isArray(srv)) throw new Error(`mcpServers.${name} must be a JSON object`);
  const record = srv as Record<string, unknown>;
  for (const k of Object.keys(record)) {
    if (!MCP_KEYS.has(k)) throw new Error(`Unknown MCP server key: mcpServers.${name}.${k}`);
  }
  const hasCommand = typeof record.command === 'string' && Boolean(record.command.trim());
  const hasUrl = typeof record.url === 'string' && Boolean(record.url.trim());
  if (hasCommand === hasUrl) throw new Error(`mcpServers.${name} must specify exactly one of command or url`);
  if (typeof record.url === 'string' && record.url) {
    const parsed = new URL(record.url);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(`mcpServers.${name}.url must use HTTP(S)`);
  }
  if (record.args !== undefined && (!Array.isArray(record.args) || record.args.some(a => typeof a !== 'string'))) {
    throw new Error(`mcpServers.${name}.args must be an array of strings`);
  }
  if (record.env !== undefined) assertStringMap(record.env, `mcpServers.${name}.env`);
  if (record.headers !== undefined) assertStringMap(record.headers, `mcpServers.${name}.headers`);
  if (record.cwd !== undefined && (typeof record.cwd !== 'string' || !record.cwd.trim())) throw new Error(`mcpServers.${name}.cwd must be a nonempty string`);
  if (record.bundle !== undefined && (typeof record.bundle !== 'string' || !record.bundle.trim())) throw new Error(`mcpServers.${name}.bundle must be a nonempty string`);
  if (record.deferred !== undefined && typeof record.deferred !== 'boolean') throw new Error(`mcpServers.${name}.deferred must be a boolean`);
  if (record.description !== undefined && typeof record.description !== 'string') throw new Error(`mcpServers.${name}.description must be a string`);
  if (record.enabled !== undefined && typeof record.enabled !== 'boolean') throw new Error(`mcpServers.${name}.enabled must be a boolean`);
  if (record.timeoutMs !== undefined && (!Number.isSafeInteger(record.timeoutMs) || Number(record.timeoutMs) < 1)) {
    throw new Error(`mcpServers.${name}.timeoutMs must be a positive integer`);
  }
  return record as unknown as McpServerConfig;
}

export async function loadConfig(path: string): Promise<ClawConfig> {
  const raw: unknown = parseJsonc(await readFile(resolve(path), 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Configuration must be a JSON object');
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`Unknown configuration key: ${key}`);
  }
  const config = raw as ClawConfig;
  if (typeof config.defaultModel !== 'string' || !config.defaultModel) throw new Error('defaultModel must name a configured model alias');
  config.models = validateModelsMap(applyModelDefaults(config.models, raw as Record<string, unknown>), config.defaultModel);
  if (config.compact !== undefined) parseCompactConfig(config.compact);
  if (config.limits !== undefined) validateLimitsObject(config.limits);
  for (const name of RUNTIME_EXEC_KEYS) {
    const value = config[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < (ZERO_ALLOWED.has(name) ? 0 : 1))) {
      throw new Error(`${name} must be a ${ZERO_ALLOWED.has(name) ? 'nonnegative' : 'positive'} integer`);
    }
  }
  if (config.snapshot !== undefined && (typeof config.snapshot !== 'string' || !config.snapshot.trim())) {
    throw new Error('snapshot must be a nonempty string (e.g. "noop" or "git-shadow")');
  }
  if (config.plugins === undefined && config.snapshot !== undefined && config.snapshot !== 'noop' && config.snapshot !== 'git-shadow') {
    throw new Error('snapshot must be noop or git-shadow (or register custom mode via plugins)');
  }
  if (config.snapshotExclude !== undefined) {
    if (!Array.isArray(config.snapshotExclude) || config.snapshotExclude.some(s => typeof s !== 'string' || !s.trim())) {
      throw new Error('snapshotExclude must be an array of nonempty strings');
    }
  }
  if (config.promptFile !== undefined && (typeof config.promptFile !== 'string' || !config.promptFile.trim())) {
    throw new Error('promptFile must be a nonempty string');
  }
  if (config.plugins !== undefined) {
    if (!Array.isArray(config.plugins) || config.plugins.some(p => typeof p !== 'string' || !p.trim())) {
      throw new Error('plugins must be an array of nonempty module paths or package names');
    }
  }
  if (config.ui !== undefined && (!config.ui || typeof config.ui !== 'object' || Array.isArray(config.ui))) {
    throw new Error('ui must be a JSON object');
  }
  if (config.mcpServers !== undefined) {
    if (!config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)) {
      throw new Error('mcpServers must be a JSON object');
    }
    for (const [name, srv] of Object.entries(config.mcpServers)) {
      validateMcpServerEntry(name, srv);
    }
  }
  return config;
}
