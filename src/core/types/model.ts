import type { CapabilityDefinition } from './capability.js';
import type { ChatMessage, JsonObject, Usage } from './common.js';

export interface ModelConfig {
  model: string;
  /** Wire API protocol for this alias (default 'openai-chat'; accepts 'openaichat', 'openairesponses', 'anthropicmessages', 'google-gemini', etc.). */
  protocol?: string;
  /** Optional short routing hint (e.g. speed, strength, cost tier) exposed to delegating minions. */
  description?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  inputCostPerMillion?: number;
  /** Optional discounted rate per 1M cloud KV-cached input tokens; unset unless configured in models JSON. */
  cachedInputCostPerMillion?: number;
  /** Optional rate per 1M cloud KV-cache write/creation tokens; defaults to inputCostPerMillion when omitted. */
  cacheWriteCostPerMillion?: number;
  outputCostPerMillion?: number;
  headers?: Record<string, string>;
  /** Use SSE streaming (default true) to avoid gateway idle timeouts on long responses. */
  stream?: boolean;
  /** Optional max output token cap per request (required by anthropic-messages, where omitted defaults to 8192). */
  maxTokens?: number;
  /** Optional model context window size in tokens; guides wire history folding threshold when configured. */
  contextWindowTokens?: number;
  /** Optional provider-defined thinking/reasoning level bound to this alias ("none" or omitted sends none). */
  thinkingLevel?: string;
  /** Request field receiving thinkingLevel (defaults per protocol when omitted, e.g. reasoning_effort on openai-chat). */
  thinkingField?: string;
  /** Provider-specific request fields merged into the wire request body. */
  requestOptions?: JsonObject;
}

export type ModelErrorKind =
  | 'rate_limit'
  | 'timeout'
  | 'stream_idle'
  | 'connection'
  | 'length'
  | 'context_length'
  | 'auth'
  | 'quota'
  | 'upstream';

export interface ModelRetryInfo {
  /** 1-based retry number (the first request is not a retry). */
  attempt: number;
  maxRetries: number;
  delayMs: number;
  error: string;
  status?: number;
  kind?: ModelErrorKind;
}
export interface ModelStreamDelta {
  kind: 'thinking' | 'text' | 'tool';
  text: string;
}
export interface ModelQueueInfo {
  /** 1-based FIFO position in the request queue when waiting began. */
  position: number;
  /** Number of currently in-flight model requests. */
  active: number;
  /** Active global request concurrency limit. */
  limit: number;
}
export interface ModelRequest {
  /** Optional output ceiling for a tool-free context summary. */
  summaryTokens?: number;
  model: string;
  messages: ChatMessage[];
  capabilities: CapabilityDefinition[];
  signal?: AbortSignal;
  /** Optional stable cache routing key forwarded to providers that support prompt_cache_key (e.g. OpenAI). */
  cacheKey?: string;
  /** First index in messages (including system) eligible for reasoning replay, inclusive. */
  replayFrom?: number;
  /** After acquiring a slot, before first serialization. May append to messages or throw to cancel without retry. */
  beforeDispatch?(): void;
  /** Synchronous cancellation/budget gate after queue acquisition, before every HTTP attempt (including retries). Must not mutate the request. */
  checkDispatch?(): void;
  /** Called if the request waits in the global FIFO concurrency queue before starting HTTP transmission. */
  onQueued?(info: ModelQueueInfo): void;
  /** Called once a concurrency slot is acquired and HTTP transmission is starting (after queueing). */
  onAcquired?(): void;
  /** Called before each backoff sleep when an adapter retries a transient failure. */
  onRetry?(info: ModelRetryInfo): void;
  /** Optional streaming callback for reasoning, text and generated tool name/argument chunks. */
  onDelta?(delta: ModelStreamDelta): void;
}
export interface ModelResponse {
  /** A provider pause still needs continuation. Its text cannot end a wake or become a draft. */
  continuation?: boolean;
  message: ChatMessage;
  usage: Usage;
  /** HTTP attempts used, including retries. */
  attempts?: number;
  /** UTF-8 size of the request body actually sent. */
  requestBytes?: number;
  /** Time to first response chunk/token in milliseconds (when streamed). */
  ttftMs?: number;
}
export interface ModelAdapter {
  complete(request: ModelRequest): Promise<ModelResponse>;
  /** Optional context window lookup per alias for adaptive wire-history folding. */
  contextWindowTokens?(model: string): number | undefined;
  outputReserveTokens?(model: string): number | undefined;
}
