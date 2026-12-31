import { createHash } from 'node:crypto';
import { defaultBaseUrl, type ModelProtocol } from '../../../shared/model-protocol.js';
import type {
  CapabilityDefinition, ChatContentPart, ChatMessage, JsonObject, ModelConfig, ModelErrorKind,
  ModelRequest, ModelResponse, ModelStreamDelta, ToolCall, Usage,
} from '../../../core/types/index.js';

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Provider function names cannot contain dots (our capability names can). */
export const SAFE_WIRE_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
export function hashWireName(name: string): string {
  return `claw_${createHash('sha256').update(name).digest('hex').slice(0, 56)}`;
}
export function preferredWireName(name: string): string {
  if (SAFE_WIRE_NAME.test(name)) return name;
  const readable = name.replace(/\./g, '__').replace(/[^a-zA-Z0-9_-]/g, '_');
  return SAFE_WIRE_NAME.test(readable) ? readable : hashWireName(name);
}
export function buildWireMaps(allNames: Iterable<string>): { toWire: Map<string, string>; fromWire: Map<string, string> } {
  const unique = [...new Set(allNames)];
  const counts = new Map<string, number>();
  for (const name of unique) {
    const pref = preferredWireName(name);
    counts.set(pref, (counts.get(pref) ?? 0) + 1);
  }
  const toWire = new Map<string, string>();
  const fromWire = new Map<string, string>();
  for (const name of unique) {
    const pref = preferredWireName(name);
    const wire = counts.get(pref) === 1 ? pref : (SAFE_WIRE_NAME.test(name) ? name : hashWireName(name));
    if (fromWire.has(wire) && fromWire.get(wire) !== name) throw new Error(`Capability wire-name collision for ${name}`);
    toWire.set(name, wire);
    fromWire.set(wire, name);
  }
  return { toWire, fromWire };
}

/** Mask echoed credentials/tokens in upstream HTTP or provider error diagnostics before logging or notifying managers. */
export function redactSecrets(text: string, literalSecret?: string): string {
  let out = text;
  if (literalSecret && literalSecret.length >= 4) {
    out = out.split(literalSecret).join('[REDACTED]');
  }
  return out
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,})\b/g, '[REDACTED]')
    .replace(/([?&](?:api[_-]?key|key|access_token|token)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/("(?:authorization|api[_-]?key|x-api-key|x-goog-api-key)"\s*:\s*")[^"]+"/gi, '$1[REDACTED]"');
}

/** Request-boundary failure with retry classification and optional partial/truncated usage accounting. */
export class ModelRequestError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly retryable: boolean,
    readonly attempts = 1,
    readonly retryAfterMs?: number,
    readonly usage?: Usage,
    readonly requestBytes?: number,
    readonly code?: string,
    readonly kind?: ModelErrorKind,
  ) {
    super(message);
    this.name = 'ModelRequestError';
  }
}

/** Some gateways omit stop/status fields. An explicit non-success must never authorize a partial tool call. */
export function assertCompleted(
  field: string, status: unknown, accepted: readonly string[], usage: () => Usage,
): void {
  if (status === undefined || (typeof status === 'string' && accepted.includes(status))) return;
  const label = typeof status === 'string' && /^[a-z_]{1,48}$/i.test(status) ? status : 'invalid';
  throw new ModelRequestError(
    `Model response not completed (${field}=${label})`, undefined, false, 1, undefined,
    usage(), undefined, 'incomplete', 'upstream',
  );
}

export function emptyResponseError(attempts: number, requestBytes?: number, usage?: Usage): ModelRequestError {
  return new ModelRequestError(
    'Model response has neither assistant content nor tool calls',
    undefined,
    true,
    attempts,
    undefined,
    usage,
    requestBytes,
    'empty_response',
    'upstream',
  );
}

// Account/quota exhaustion is not transient even when sent as HTTP 429.
export const NON_RETRYABLE_BODY = /insufficient_quota|quota.?exceeded|out of budget|billing|usage.?limit.?(?:reached|exceeded)|account.?(?:suspended|deactivated)/i;
export const CONTEXT_LENGTH_BODY = /context.?length.?exceeded|maximum context length|prompt is too long|too many tokens|exceeds the maximum number of tokens|input is too long|context window/i;
export const TRANSIENT_BODY = /overloaded|server.?busy|at capacity|rate.?limit|too many requests|temporarily.?unavailable|service.?unavailable|internal.?(?:server.?)?error|upstream|timed? ?out|try again/i;

export function retryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

export function classifyHttpErrorKind(status: number | undefined, rawText: string): ModelErrorKind {
  if (NON_RETRYABLE_BODY.test(rawText)) return 'quota';
  if ((status === 400 || status === 413 || status === undefined) && CONTEXT_LENGTH_BODY.test(rawText)) return 'context_length';
  if (status === 401 || status === 403 || /invalid.*api.?key|unauthorized|authentication/i.test(rawText)) return 'auth';
  if (status === 429 || /rate.?limit|too many requests/i.test(rawText)) return 'rate_limit';
  if (status === 408 || status === 504 || status === 524 || /timed? ?out/i.test(rawText)) return 'timeout';
  return 'upstream';
}

export function assertNoProviderError(payload: JsonObject, secret?: string): void {
  const errObj = payload.type === 'error' && payload.error !== undefined ? payload.error : payload.error;
  if (errObj === undefined || errObj === null) return;
  const rawDetail = JSON.stringify(errObj).slice(0, 2000);
  const detail = redactSecrets(rawDetail, secret);
  const code = isObject(errObj) ? Number(errObj.code ?? errObj.status) : Number.NaN;
  const status = Number.isInteger(code) ? code : undefined;
  const retryable = !NON_RETRYABLE_BODY.test(rawDetail)
    && !CONTEXT_LENGTH_BODY.test(rawDetail)
    && ((status !== undefined && retryableStatus(status)) || TRANSIENT_BODY.test(rawDetail));
  const kind = classifyHttpErrorKind(status, rawDetail);
  throw new ModelRequestError(`Model provider error: ${detail}`, status, retryable, 1, undefined, undefined, undefined, undefined, kind);
}

export function resolveProtocolEndpoint(
  protocol: ModelProtocol,
  baseUrl: string | undefined,
  model = 'model',
  useStream = true,
): URL {
  const url = new URL(baseUrl ?? defaultBaseUrl(protocol));
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Model baseUrl must be an HTTP(S) URL without embedded credentials');
  }
  const cleanPath = url.pathname.replace(/\/+$/, '');
  switch (protocol) {
    case 'openai-chat':
      if (cleanPath.endsWith('/chat/completions')) url.pathname = cleanPath;
      else if (!cleanPath && url.hostname === 'api.openai.com') url.pathname = '/v1/chat/completions';
      else url.pathname = `${cleanPath}/chat/completions`;
      return url;
    case 'openai-responses':
      if (cleanPath.endsWith('/responses')) url.pathname = cleanPath;
      else if (!cleanPath && url.hostname === 'api.openai.com') url.pathname = '/v1/responses';
      else url.pathname = `${cleanPath}/responses`;
      return url;
    case 'anthropic-messages':
      if (cleanPath.endsWith('/messages')) url.pathname = cleanPath;
      else url.pathname = cleanPath.endsWith('/v1') ? `${cleanPath}/messages` : `${cleanPath}/v1/messages`;
      return url;
    case 'google-gemini': {
      const cleanModel = model.trim().replace(/^models\//, '');
      if (!cleanModel) throw new Error('Gemini model identifier must not be empty');
      const prefix = !cleanPath && url.hostname === 'generativelanguage.googleapis.com' ? '/v1beta' : cleanPath;
      if (prefix.includes(':generateContent') || prefix.includes(':streamGenerateContent')) {
        url.pathname = prefix;
      } else {
        url.pathname = `${prefix}/models/${encodeURIComponent(cleanModel)}:${useStream ? 'streamGenerateContent' : 'generateContent'}`;
      }
      if (useStream && !url.searchParams.has('alt')) {
        url.searchParams.set('alt', 'sse');
      }
      return url;
    }
  }
}

export function applyProtocolHeaders(
  protocol: ModelProtocol,
  headers: Headers,
  key: string | undefined,
  useStream: boolean,
): void {
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  if (!headers.has('accept')) headers.set('accept', useStream ? 'text/event-stream, application/json' : 'application/json');
  switch (protocol) {
    case 'openai-chat':
    case 'openai-responses':
      if (key && !headers.has('authorization')) headers.set('authorization', `Bearer ${key}`);
      return;
    case 'anthropic-messages':
      if (!headers.has('anthropic-version')) headers.set('anthropic-version', '2023-06-01');
      if (key && !headers.has('x-api-key') && !headers.has('authorization')) {
        if (key.startsWith('sk-ant-oat')) headers.set('authorization', `Bearer ${key}`);
        else headers.set('x-api-key', key);
      }
      return;
    case 'google-gemini':
      if (key && !headers.has('x-goog-api-key') && !headers.has('authorization')) {
        headers.set('x-goog-api-key', key);
      }
      return;
  }
}

export function tokenCount(value: unknown, name: string): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid model usage.${name}: expected a nonnegative integer`);
  }
  return value;
}

export function optionalTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Parse usage for OpenAI Chat Completions and OpenAI-compatible gateways. */
export function parseOpenAIChatUsage(value: unknown): Usage {
  if (value === undefined || value === null) return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  if (!isObject(value)) throw new Error('Invalid model usage object');
  const promptDetails = isObject(value.prompt_tokens_details)
    ? value.prompt_tokens_details
    : (isObject(value.input_tokens_details) ? value.input_tokens_details : undefined);
  const completionDetails = isObject(value.completion_tokens_details)
    ? value.completion_tokens_details
    : (isObject(value.output_tokens_details) ? value.output_tokens_details : undefined);
  const cachedInputTokens = optionalTokenCount(promptDetails?.cached_tokens)
    ?? optionalTokenCount(promptDetails?.cache_read_tokens)
    ?? optionalTokenCount(value.prompt_cache_hit_tokens)
    ?? optionalTokenCount(value.cache_read_input_tokens)
    ?? optionalTokenCount(value.cached_tokens);
  const cacheWriteInputTokens = optionalTokenCount(promptDetails?.cache_write_tokens)
    ?? optionalTokenCount(promptDetails?.cache_creation_tokens)
    ?? optionalTokenCount(value.cache_creation_input_tokens)
    ?? optionalTokenCount(value.cache_write_input_tokens);
  const reasoningTokens = optionalTokenCount(completionDetails?.reasoning_tokens)
    ?? optionalTokenCount(value.reasoning_tokens);
  const rawPrompt = value.prompt_tokens !== undefined
    ? tokenCount(value.prompt_tokens, 'prompt_tokens')
    : (value.input_tokens !== undefined ? tokenCount(value.input_tokens, 'input_tokens') : undefined);
  const outputTokens = value.completion_tokens !== undefined
    ? tokenCount(value.completion_tokens, 'completion_tokens')
    : tokenCount(value.output_tokens, 'output_tokens');
  const explicitTotal = value.total_tokens !== undefined ? tokenCount(value.total_tokens, 'total_tokens') : undefined;
  const cacheMiss = optionalTokenCount(value.prompt_cache_miss_tokens);
  const cacheTotal = (cachedInputTokens ?? 0) + (cacheWriteInputTokens ?? 0);
  const hasSplitAnthropicFields = value.cache_read_input_tokens !== undefined
    || value.cache_creation_input_tokens !== undefined
    || value.input_tokens !== undefined;

  let inputTokens: number;
  if (rawPrompt === undefined) {
    inputTokens = cacheMiss !== undefined || cacheTotal > 0 ? (cacheMiss ?? 0) + cacheTotal : 0;
  } else if (
    rawPrompt < cacheTotal
    || (cacheTotal > 0 && hasSplitAnthropicFields && explicitTotal !== undefined && explicitTotal === rawPrompt + cacheTotal + outputTokens)
  ) {
    inputTokens = rawPrompt + cacheTotal;
  } else {
    inputTokens = rawPrompt;
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens: explicitTotal ?? inputTokens + outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

/** Parse usage for OpenAI Responses (`/responses`), where `input_tokens` already includes `input_tokens_details.cached_tokens`. */
export function parseOpenAIResponsesUsage(value: unknown): Usage {
  if (value === undefined || value === null) return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  if (!isObject(value)) throw new Error('Invalid Responses usage object');
  const inputDetails = isObject(value.input_tokens_details) ? value.input_tokens_details : undefined;
  const outputDetails = isObject(value.output_tokens_details) ? value.output_tokens_details : undefined;
  const inputTokens = value.input_tokens !== undefined
    ? tokenCount(value.input_tokens, 'input_tokens')
    : tokenCount(value.prompt_tokens, 'prompt_tokens');
  const outputTokens = value.output_tokens !== undefined
    ? tokenCount(value.output_tokens, 'output_tokens')
    : tokenCount(value.completion_tokens, 'completion_tokens');
  const cachedInputTokens = optionalTokenCount(inputDetails?.cached_tokens)
    ?? optionalTokenCount(value.cached_tokens);
  const cacheWriteInputTokens = optionalTokenCount(inputDetails?.cache_write_tokens)
    ?? optionalTokenCount(value.cache_creation_input_tokens);
  const reasoningTokens = optionalTokenCount(outputDetails?.reasoning_tokens)
    ?? optionalTokenCount(value.reasoning_tokens);
  const explicitTotal = optionalTokenCount(value.total_tokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens: explicitTotal ?? inputTokens + outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

/**
 * Parse usage for Anthropic Messages (`/v1/messages`), where `input_tokens` reports only uncached
 * tokens after the last cache breakpoint alongside `cache_read_input_tokens` and `cache_creation_input_tokens`.
 */
export function parseAnthropicUsage(value: unknown): Usage {
  if (value === undefined || value === null) return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  if (!isObject(value)) throw new Error('Invalid Anthropic usage object');
  const uncachedInput = tokenCount(value.input_tokens, 'input_tokens');
  const cachedInputTokens = optionalTokenCount(value.cache_read_input_tokens);
  const cacheWriteInputTokens = optionalTokenCount(value.cache_creation_input_tokens);
  const outputDetails = isObject(value.output_tokens_details) ? value.output_tokens_details : undefined;
  const reasoningTokens = optionalTokenCount(outputDetails?.thinking_tokens)
    ?? optionalTokenCount(outputDetails?.reasoning_tokens)
    ?? optionalTokenCount(value.thinking_tokens);
  const inputTokens = uncachedInput + (cachedInputTokens ?? 0) + (cacheWriteInputTokens ?? 0);
  const outputTokens = tokenCount(value.output_tokens, 'output_tokens');
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

/** Parse usage for Google Gemini (`usageMetadata`). */
export function parseGeminiUsage(value: unknown): Usage {
  if (value === undefined || value === null) return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  if (!isObject(value)) throw new Error('Invalid Gemini usageMetadata object');
  const inputTokens = tokenCount(value.promptTokenCount, 'promptTokenCount');
  const candidatesTokens = tokenCount(value.candidatesTokenCount, 'candidatesTokenCount');
  const reasoningTokens = optionalTokenCount(value.thoughtsTokenCount);
  const cachedInputTokens = optionalTokenCount(value.cachedContentTokenCount);
  const outputTokens = candidatesTokens + (reasoningTokens ?? 0);
  const explicitTotal = optionalTokenCount(value.totalTokenCount);
  return {
    inputTokens,
    outputTokens,
    totalTokens: explicitTotal ?? inputTokens + outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

/** Chat and Gemini send tool media separately. Keep the runtime status only after the image. */
export function splitMediaToolText(message: ChatMessage): string {
  const text = message.content ?? '';
  return message.contentParts?.length && message.bodyLength !== undefined ? text.slice(0, message.bodyLength) : text;
}

export function parseDataUrl(url: string): { mimeType: string; data: string } | undefined {
  const match = url.match(/^data:([a-zA-Z0-9/+.-]+);base64,([\s\S]+)$/);
  if (!match) return undefined;
  return { mimeType: match[1]!, data: match[2]!.trim() };
}

export function safeParseArgsObject(raw: string): JsonObject {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isObject(parsed)) return parsed;
  } catch { /* fallback for folded or malformed historic arguments */ }
  return {};
}


export interface ProtocolSseAccumulator {
  /** Returns true when stream reached an explicit terminal frame (`[DONE]`, `message_stop`, `response.completed`). */
  onData(data: string, eventName?: string): boolean;
  finalize(): JsonObject;
}
