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
  /** Max retained snapshot directories in .clawminions/snapshots (default 20; 0 disables auto-GC). */
  snapshotMaxCount?: number;
  /** Max retained run directories in .clawminions/runs (default 0 = unlimited/disabled). */
  runsMaxCount?: number;
  /** Additional path segment names excluded from git-shadow snapshots. */
  snapshotExclude?: string[];
}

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

export interface RecentRunSummary {
  runId: string;
  directory: string;
  status: string;
  goal: string;
  createdAt?: string;
  updatedAt: string;
  totalTokens: number;
  minions?: number;
  lastPreview?: string;
}

export interface ListRecentRunsOptions {
  limit?: number;
  offset?: number;
  query?: string;
}
