import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { McpServerConfig } from '../capabilities/mcp/index.js';
import type { JsonObject, ModelConfig, RuntimeLimits } from '../core/types/index.js';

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
  promptFile?: string;
  /** Optional MCP servers exposed as deferred capability bundles (0 schema tokens until activated or delegated). */
  mcpServers?: Record<string, McpServerConfig>;
  /** Optional plugin module paths or package names loaded into ClawPluginAPI at startup. */
  plugins?: string[];
  /** Optional free-form UI personalization object forwarded to TUI / presentation plugins. */
  ui?: JsonObject;
}

const CONFIG_KEYS = new Set([
  'defaultModel', 'models', 'limits', 'maxSteps', 'maxStalledSteps', 'maxOutputChars',
  'commandTimeoutMs', 'requestTimeoutMs', 'streamIdleTimeoutMs', 'maxRetries',
  'retryBaseDelayMs', 'maxRetryDelayMs', 'snapshot', 'snapshotMaxCount', 'snapshotExclude',
  'promptFile', 'mcpServers', 'plugins', 'ui',
]);
const MODEL_KEYS = new Set([
  'model', 'description', 'baseUrl', 'apiKey', 'apiKeyEnv',
  'inputCostPerMillion', 'cachedInputCostPerMillion', 'outputCostPerMillion',
  'headers', 'stream', 'thinkingLevel', 'thinkingField', 'requestOptions',
]);
const LIMIT_KEYS = new Set(['maxMinions', 'maxConcurrent', 'maxTurns', 'maxTokens', 'maxDeadlockWakeups', 'warnTokens']);
const MCP_KEYS = new Set(['command', 'args', 'env', 'cwd', 'url', 'headers', 'timeoutMs', 'bundle', 'deferred']);
const ZERO_ALLOWED = new Set(['maxDeadlockWakeups', 'warnTokens', 'maxRetries', 'snapshotMaxCount']);

function assertStringMap(value: unknown, label: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object of string values`);
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string') throw new Error(`${label}.${k} must be a string`);
  }
}

export async function loadConfig(path: string): Promise<ClawConfig> {
  const raw: unknown = JSON.parse(await readFile(resolve(path), 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Configuration must be a JSON object');
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`Unknown configuration key: ${key}`);
  }
  const config = raw as ClawConfig;
  if (typeof config.defaultModel !== 'string' || !config.defaultModel) throw new Error('defaultModel must name a configured model alias');
  if (!config.models || typeof config.models !== 'object' || Array.isArray(config.models) || !config.models[config.defaultModel]) throw new Error('models must include defaultModel');
  for (const [alias, model] of Object.entries(config.models)) {
    if (!model || typeof model !== 'object' || Array.isArray(model) || typeof model.model !== 'string' || !model.model) {
      throw new Error(`models.${alias}.model must be a nonempty string`);
    }
    for (const key of Object.keys(model)) {
      if (!MODEL_KEYS.has(key)) throw new Error(`Unknown model configuration key: models.${alias}.${key}`);
    }
    if (model.baseUrl) { const url = new URL(model.baseUrl); if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`models.${alias}.baseUrl must use HTTP(S)`); }
    if (model.apiKey !== undefined && typeof model.apiKey !== 'string') throw new Error(`models.${alias}.apiKey must be a string`);
    if (model.apiKeyEnv !== undefined && (typeof model.apiKeyEnv !== 'string' || !model.apiKeyEnv)) throw new Error(`models.${alias}.apiKeyEnv must be a nonempty string`);
    if (model.description !== undefined && typeof model.description !== 'string') throw new Error(`models.${alias}.description must be a string`);
    if (model.headers !== undefined) assertStringMap(model.headers, `models.${alias}.headers`);
    if (model.stream !== undefined && typeof model.stream !== 'boolean') throw new Error(`models.${alias}.stream must be a boolean`);
    if (model.thinkingLevel !== undefined && (typeof model.thinkingLevel !== 'string' || !model.thinkingLevel.trim())) throw new Error(`models.${alias}.thinkingLevel must be a nonempty string`);
    if (model.thinkingField !== undefined && (typeof model.thinkingField !== 'string' || !model.thinkingField.trim())) throw new Error(`models.${alias}.thinkingField must be a nonempty string`);
    if (model.requestOptions !== undefined && (!model.requestOptions || typeof model.requestOptions !== 'object' || Array.isArray(model.requestOptions))) throw new Error(`models.${alias}.requestOptions must be a JSON object`);
    for (const field of ['inputCostPerMillion', 'cachedInputCostPerMillion', 'outputCostPerMillion'] as const) {
      if (model[field] !== undefined && (!Number.isFinite(model[field]) || model[field]! < 0)) throw new Error(`models.${alias}.${field} must be nonnegative`);
    }
  }
  if (config.limits !== undefined && (!config.limits || typeof config.limits !== 'object' || Array.isArray(config.limits))) {
    throw new Error('limits must be a JSON object');
  }
  for (const [name, value] of Object.entries(config.limits ?? {})) {
    if (!LIMIT_KEYS.has(name)) throw new Error(`Unknown limit: limits.${name}`);
    if (!Number.isSafeInteger(value) || Number(value) < (ZERO_ALLOWED.has(name) ? 0 : 1)) throw new Error(`limits.${name} must be a positive integer (maxDeadlockWakeups/warnTokens may be zero)`);
  }
  for (const name of ['maxSteps', 'maxStalledSteps', 'maxOutputChars', 'commandTimeoutMs', 'requestTimeoutMs', 'streamIdleTimeoutMs', 'maxRetries', 'retryBaseDelayMs', 'maxRetryDelayMs', 'snapshotMaxCount'] as const) {
    const value = config[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < (ZERO_ALLOWED.has(name) ? 0 : 1))) throw new Error(`${name} must be a ${ZERO_ALLOWED.has(name) ? 'nonnegative' : 'positive'} integer`);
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
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error(`mcpServers.${name} key must match /^[a-zA-Z0-9_-]+$/`);
      if (!srv || typeof srv !== 'object' || Array.isArray(srv)) throw new Error(`mcpServers.${name} must be a JSON object`);
      for (const k of Object.keys(srv)) {
        if (!MCP_KEYS.has(k)) throw new Error(`Unknown MCP server key: mcpServers.${name}.${k}`);
      }
      const hasCommand = typeof srv.command === 'string' && Boolean(srv.command.trim());
      const hasUrl = typeof srv.url === 'string' && Boolean(srv.url.trim());
      if (hasCommand === hasUrl) throw new Error(`mcpServers.${name} must specify exactly one of command or url`);
      if (srv.url) {
        const parsed = new URL(srv.url);
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(`mcpServers.${name}.url must use HTTP(S)`);
      }
      if (srv.args !== undefined && (!Array.isArray(srv.args) || srv.args.some(a => typeof a !== 'string'))) {
        throw new Error(`mcpServers.${name}.args must be an array of strings`);
      }
      if (srv.env !== undefined) assertStringMap(srv.env, `mcpServers.${name}.env`);
      if (srv.headers !== undefined) assertStringMap(srv.headers, `mcpServers.${name}.headers`);
      if (srv.cwd !== undefined && (typeof srv.cwd !== 'string' || !srv.cwd.trim())) throw new Error(`mcpServers.${name}.cwd must be a nonempty string`);
      if (srv.bundle !== undefined && (typeof srv.bundle !== 'string' || !srv.bundle.trim())) throw new Error(`mcpServers.${name}.bundle must be a nonempty string`);
      if (srv.deferred !== undefined && typeof srv.deferred !== 'boolean') throw new Error(`mcpServers.${name}.deferred must be a boolean`);
      if (srv.timeoutMs !== undefined && (!Number.isSafeInteger(srv.timeoutMs) || srv.timeoutMs < 1)) {
        throw new Error(`mcpServers.${name}.timeoutMs must be a positive integer`);
      }
    }
  }
  return config;
}
