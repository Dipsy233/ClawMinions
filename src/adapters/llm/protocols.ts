import { createHash } from 'node:crypto';
import type {
  CapabilityDefinition, ChatContentPart, ChatMessage, JsonObject, ModelConfig, ModelErrorKind,
  ModelProtocol, ModelRequest, ModelResponse, ModelStreamDelta, ToolCall, Usage,
} from '../../core/types/index.js';

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const SUPPORTED_MODEL_PROTOCOLS: readonly ModelProtocol[] = [
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
  'google-gemini',
];

/**
 * Normalize compact or hyphenated protocol aliases from `models.*.protocol`.
 * Omitted protocol defaults to `'openai-chat'` for 100% backward compatibility.
 */
export function normalizeModelProtocol(raw?: string): ModelProtocol {
  if (raw === undefined) return 'openai-chat';
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Model protocol must be a nonempty string');
  }
  const key = raw.trim().toLowerCase().replace(/[\s_/-]+/g, '');
  switch (key) {
    case 'openaichat':
    case 'openaicompletions':
    case 'openaichatcompletions':
    case 'chatcompletions':
      return 'openai-chat';
    case 'openairesponses':
    case 'responses':
      return 'openai-responses';
    case 'anthropicmessages':
    case 'anthropic':
      return 'anthropic-messages';
    case 'googlegemini':
    case 'googlegenerativeai':
    case 'gemini':
    case 'google':
      return 'google-gemini';
    default:
      throw new Error(
        `Unsupported model protocol "${raw}". Supported protocols: openai-chat (openaichat), openai-responses (openairesponses), anthropic-messages (anthropicmessages), google-gemini (gemini)`,
      );
  }
}

/** Provider function names cannot contain dots (our capability names can). */
const SAFE_WIRE_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
function hashWireName(name: string): string {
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

function emptyResponseError(attempts: number, requestBytes?: number, usage?: Usage): ModelRequestError {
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

function defaultBaseUrl(protocol: ModelProtocol): string {
  switch (protocol) {
    case 'openai-chat':
    case 'openai-responses':
      return 'https://api.openai.com/v1';
    case 'anthropic-messages':
      return 'https://api.anthropic.com/v1';
    case 'google-gemini':
      return 'https://generativelanguage.googleapis.com/v1beta';
  }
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
function parseOpenAIResponsesUsage(value: unknown): Usage {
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
function parseAnthropicUsage(value: unknown): Usage {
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
function parseGeminiUsage(value: unknown): Usage {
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

function parseDataUrl(url: string): { mimeType: string; data: string } | undefined {
  const match = url.match(/^data:([a-zA-Z0-9/+.-]+);base64,([\s\S]+)$/);
  if (!match) return undefined;
  return { mimeType: match[1]!, data: match[2]!.trim() };
}

function safeParseArgsObject(raw: string): JsonObject {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isObject(parsed)) return parsed;
  } catch { /* fallback for folded or malformed historic arguments */ }
  return {};
}

// ============================================================================
// 1. OpenAI Responses (`/responses`)
// ============================================================================

function buildOpenAIResponsesBody(
  config: ModelConfig,
  request: ModelRequest,
  toWire: Map<string, string>,
  lastUserIndex: number,
  useStream: boolean,
  effectiveThinking?: string,
): JsonObject {
  const input: JsonObject[] = [];
  for (let i = 0; i < request.messages.length; i++) {
    const msg = request.messages[i]!;
    if (msg.role === 'system') {
      if (msg.content) input.push({ role: 'system', content: msg.content });
      continue;
    }
    if (msg.role === 'user') {
      if (msg.contentParts?.length) {
        input.push({
          role: 'user',
          content: msg.contentParts.map(part => part.type === 'text'
            ? { type: 'input_text', text: part.text }
            : {
                type: 'input_image',
                image_url: part.image_url.url,
                ...(part.image_url.detail ? { detail: part.image_url.detail } : {}),
              }),
        });
      } else {
        input.push({ role: 'user', content: msg.content ?? '' });
      }
      continue;
    }
    if (msg.role === 'assistant') {
      if (
        i > lastUserIndex
        && isObject(msg.providerData)
        && msg.providerData.protocol === 'openai-responses'
        && Array.isArray(msg.providerData.reasoningItems)
      ) {
        for (const item of msg.providerData.reasoningItems) {
          if (isObject(item)) input.push(item);
        }
      }
      if (msg.content !== null && msg.content !== '') {
        input.push({
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: msg.content }],
        });
      }
      for (const call of msg.toolCalls ?? []) {
        input.push({
          type: 'function_call',
          call_id: call.id,
          name: toWire.get(call.name) ?? preferredWireName(call.name),
          arguments: call.arguments,
          status: 'completed',
        });
      }
      continue;
    }
    if (msg.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: msg.toolCallId ?? '',
        output: msg.content ?? '',
      });
    }
  }

  const extra = isObject(config.requestOptions) ? config.requestOptions : {};
  const thinkingPatch: JsonObject = effectiveThinking !== undefined
    ? (config.thinkingField?.trim()
        ? { [config.thinkingField.trim()]: effectiveThinking }
        : { reasoning: { effort: effectiveThinking, summary: 'auto' } })
    : {};

  const body: JsonObject = {
    store: false,
    ...thinkingPatch,
    ...extra,
    model: config.model,
    input,
    stream: useStream,
  };
  if (request.cacheKey && body.prompt_cache_key === undefined) {
    body.prompt_cache_key = request.cacheKey;
  }
  if (config.maxTokens !== undefined && body.max_output_tokens === undefined) {
    body.max_output_tokens = config.maxTokens;
  }
  if (request.capabilities.length) {
    body.tools = request.capabilities.map((cap: CapabilityDefinition) => ({
      type: 'function',
      name: toWire.get(cap.name)!,
      description: cap.description,
      parameters: cap.parameters,
      strict: false,
    }));
    if (body.tool_choice === undefined) body.tool_choice = 'auto';
  }
  return body;
}

function extractResponsesReasoningText(item: JsonObject): string {
  const chunks: string[] = [];
  if (Array.isArray(item.summary)) {
    for (const part of item.summary) {
      if (isObject(part) && typeof part.text === 'string' && part.text) chunks.push(part.text);
    }
  }
  if (!chunks.length && Array.isArray(item.content)) {
    for (const part of item.content) {
      if (isObject(part) && typeof part.text === 'string' && part.text) chunks.push(part.text);
    }
  }
  return chunks.join('');
}

function parseOpenAIResponsesPayload(
  payload: JsonObject,
  names: Map<string, string>,
  attempts: number,
  requestBytes?: number,
  secret?: string,
): ModelResponse {
  assertNoProviderError(payload, secret);
  if (payload.status === 'failed') {
    const errPayload = payload.error !== undefined ? { error: payload.error } : { error: { message: 'Responses request failed' } };
    assertNoProviderError(errPayload, secret);
  }
  if (payload.status === 'incomplete') {
    const details = isObject(payload.incomplete_details) ? payload.incomplete_details : undefined;
    const reason = typeof details?.reason === 'string' ? details.reason : 'incomplete';
    if (reason === 'max_output_tokens' || reason === 'length') {
      let truncatedUsage: Usage | undefined;
      try { truncatedUsage = parseOpenAIResponsesUsage(payload.usage); } catch { /* ignore malformed usage */ }
      throw new ModelRequestError(
        'Model output truncated (finish_reason=length, incomplete: max_output_tokens); increase maxTokens or reduce context',
        undefined,
        false,
        attempts,
        undefined,
        truncatedUsage,
        requestBytes,
        'length',
        'length',
      );
    }
    if (reason === 'content_filter') {
      throw new Error('Model output blocked by provider content filter');
    }
  }
  if (!Array.isArray(payload.output)) throw new Error('Responses payload has no output array');

  const textParts: string[] = [];
  let hasText = false;
  const reasoningParts: string[] = [];
  const reasoningItems: JsonObject[] = [];
  const toolCalls: ToolCall[] = [];
  const ids = new Set<string>();
  let refusalText: string | undefined;

  for (const rawItem of payload.output) {
    if (!isObject(rawItem)) continue;
    if (rawItem.type === 'message') {
      if (Array.isArray(rawItem.content)) {
        for (const part of rawItem.content) {
          if (!isObject(part)) continue;
          if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
            textParts.push(part.text);
            hasText = true;
          } else if (part.type === 'refusal' && typeof part.refusal === 'string') {
            refusalText = part.refusal;
          }
        }
      } else if (typeof rawItem.content === 'string') {
        textParts.push(rawItem.content);
        hasText = true;
      }
    } else if (rawItem.type === 'function_call') {
      const callId = typeof rawItem.call_id === 'string' && rawItem.call_id
        ? rawItem.call_id
        : (typeof rawItem.id === 'string' && rawItem.id ? rawItem.id : '');
      const fnName = typeof rawItem.name === 'string' ? rawItem.name : '';
      const fnArgs = typeof rawItem.arguments === 'string'
        ? (rawItem.arguments.trim() ? rawItem.arguments : '{}')
        : (isObject(rawItem.arguments) ? JSON.stringify(rawItem.arguments) : '{}');
      if (!callId || !fnName) throw new Error('Malformed Responses function_call item');
      if (ids.has(callId)) throw new Error(`Duplicate model tool-call id: ${callId}`);
      ids.add(callId);
      toolCalls.push({ id: callId, name: names.get(fnName) ?? fnName, arguments: fnArgs });
    } else if (rawItem.type === 'reasoning') {
      const rText = extractResponsesReasoningText(rawItem);
      if (rText) reasoningParts.push(rText);
      const saved: JsonObject = {
        type: 'reasoning',
        summary: Array.isArray(rawItem.summary) ? rawItem.summary : [],
        ...(typeof rawItem.id === 'string' && rawItem.id ? { id: rawItem.id } : {}),
        ...(typeof rawItem.encrypted_content === 'string' && rawItem.encrypted_content ? { encrypted_content: rawItem.encrypted_content } : {}),
      };
      if (saved.encrypted_content || (Array.isArray(saved.summary) && saved.summary.length > 0)) {
        reasoningItems.push(saved);
      }
    }
  }

  if (!hasText && !toolCalls.length && refusalText) {
    throw new Error(`Model output blocked by provider refusal: ${refusalText}`);
  }
  const content = hasText ? textParts.join('') : null;
  const usage = parseOpenAIResponsesUsage(payload.usage);
  if (content === null && !toolCalls.length) {
    throw emptyResponseError(attempts, requestBytes, usage);
  }
  const reasoningContent = reasoningParts.join('') || undefined;
  return {
    message: {
      role: 'assistant',
      content,
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(reasoningContent ? { reasoningContent } : {}),
      ...(reasoningItems.length ? { providerData: { protocol: 'openai-responses', reasoningItems } } : {}),
    },
    usage,
  };
}

interface ResponsesSseState {
  chunks: number;
  text: string;
  hasText: boolean;
  reasoning: string;
  reasoningItems: Map<number, JsonObject>;
  calls: Map<number, { callId: string; itemId: string; name: string; arguments: string }>;
  indexByItemId: Map<string, number>;
  usage: unknown;
  completedResponse?: JsonObject;
}

function createResponsesSseAccumulator(
  secret?: string,
  onFirstToken?: () => void,
  onDelta?: (delta: ModelStreamDelta) => void,
): ProtocolSseAccumulator {
  let sawToken = false;
  const markToken = (): void => { if (!sawToken) { sawToken = true; onFirstToken?.(); } };
  const state: ResponsesSseState = {
    chunks: 0,
    text: '',
    hasText: false,
    reasoning: '',
    reasoningItems: new Map(),
    calls: new Map(),
    indexByItemId: new Map(),
    usage: undefined,
  };
  const resolveIndex = (chunk: JsonObject): number => {
    if (typeof chunk.output_index === 'number' && Number.isInteger(chunk.output_index) && chunk.output_index >= 0) {
      if (typeof chunk.item_id === 'string' && chunk.item_id) state.indexByItemId.set(chunk.item_id, chunk.output_index);
      return chunk.output_index;
    }
    if (typeof chunk.item_id === 'string' && state.indexByItemId.has(chunk.item_id)) {
      return state.indexByItemId.get(chunk.item_id)!;
    }
    return 0;
  };

  return {
    onData(data: string, eventName?: string): boolean {
      const trimmed = data.trim();
      if (!trimmed) return false;
      if (trimmed === '[DONE]') return true;
      let chunk: unknown;
      try { chunk = JSON.parse(trimmed); } catch { throw new Error('Model stream returned invalid JSON'); }
      if (!isObject(chunk)) throw new Error('Model stream chunk must be an object');
      const type = typeof chunk.type === 'string' ? chunk.type : (eventName ?? '');
      if (type === 'error' || chunk.error !== undefined) {
        assertNoProviderError(chunk, secret);
      }
      state.chunks++;
      if (type === 'response.failed' && isObject(chunk.response)) {
        assertNoProviderError(
          chunk.response.error !== undefined ? { error: chunk.response.error } : { error: { message: 'Responses stream failed' } },
          secret,
        );
      }
      if ((type === 'response.created' || type === 'response.in_progress') && isObject(chunk.response) && chunk.response.usage !== undefined) {
        state.usage = chunk.response.usage;
      } else if (type === 'response.output_item.added' && isObject(chunk.item)) {
        const idx = resolveIndex(chunk);
        const item = chunk.item;
        if (typeof item.id === 'string' && item.id) state.indexByItemId.set(item.id, idx);
        if (item.type === 'function_call') {
          state.calls.set(idx, {
            callId: typeof item.call_id === 'string' && item.call_id ? item.call_id : (typeof item.id === 'string' ? item.id : ''),
            itemId: typeof item.id === 'string' ? item.id : '',
            name: typeof item.name === 'string' ? item.name : '',
            arguments: typeof item.arguments === 'string' ? item.arguments : '',
          });
        } else if (item.type === 'reasoning') {
          state.reasoningItems.set(idx, item);
        }
      } else if (type === 'response.output_text.delta' && typeof chunk.delta === 'string') {
        if (chunk.delta) { markToken(); onDelta?.({ kind: 'text', text: chunk.delta }); }
        state.text += chunk.delta;
        state.hasText = true;
      } else if ((type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') && typeof chunk.delta === 'string') {
        if (chunk.delta) { markToken(); onDelta?.({ kind: 'thinking', text: chunk.delta }); }
        state.reasoning += chunk.delta;
      } else if (type === 'response.function_call_arguments.delta' && typeof chunk.delta === 'string') {
        if (chunk.delta) markToken();
        const idx = resolveIndex(chunk);
        const slot = state.calls.get(idx) ?? { callId: '', itemId: '', name: '', arguments: '' };
        slot.arguments += chunk.delta;
        state.calls.set(idx, slot);
      } else if (type === 'response.function_call_arguments.done' && typeof chunk.arguments === 'string') {
        const idx = resolveIndex(chunk);
        const slot = state.calls.get(idx);
        if (slot && chunk.arguments) slot.arguments = chunk.arguments;
      } else if (type === 'response.output_item.done' && isObject(chunk.item)) {
        const idx = resolveIndex(chunk);
        const item = chunk.item;
        if (item.type === 'function_call') {
          const prev = state.calls.get(idx);
          state.calls.set(idx, {
            callId: typeof item.call_id === 'string' && item.call_id ? item.call_id : (prev?.callId || (typeof item.id === 'string' ? item.id : '')),
            itemId: typeof item.id === 'string' ? item.id : (prev?.itemId ?? ''),
            name: typeof item.name === 'string' && item.name ? item.name : (prev?.name ?? ''),
            arguments: typeof item.arguments === 'string' && item.arguments ? item.arguments : (prev?.arguments || '{}'),
          });
        } else if (item.type === 'message' && !state.hasText && Array.isArray(item.content)) {
          for (const part of item.content) {
            if (isObject(part) && (part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
              state.text += part.text;
              state.hasText = true;
            }
          }
        } else if (item.type === 'reasoning') {
          state.reasoningItems.set(idx, item);
          if (!state.reasoning) state.reasoning = extractResponsesReasoningText(item);
        }
      } else if ((type === 'response.completed' || type === 'response.done' || type === 'response.incomplete') && isObject(chunk.response)) {
        state.completedResponse = chunk.response;
        if (chunk.response.usage !== undefined) state.usage = chunk.response.usage;
        return true;
      }
      return false;
    },
    finalize(): JsonObject {
      if (state.chunks === 0) throw new Error('Model stream ended without data');
      if (state.completedResponse && Array.isArray(state.completedResponse.output) && state.completedResponse.output.length > 0) {
        return state.completedResponse;
      }
      const output: JsonObject[] = [];
      for (const [, rItem] of [...state.reasoningItems.entries()].sort((a, b) => a[0] - b[0])) {
        output.push(rItem);
      }
      if (state.reasoning && output.length === 0) {
        output.push({ type: 'reasoning', summary: [{ type: 'summary_text', text: state.reasoning }] });
      }
      if (state.hasText) {
        output.push({
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: state.text }],
        });
      }
      for (const [, tc] of [...state.calls.entries()].sort((a, b) => a[0] - b[0])) {
        output.push({
          type: 'function_call',
          call_id: tc.callId || tc.itemId,
          name: tc.name,
          arguments: tc.arguments.trim() ? tc.arguments : '{}',
          status: 'completed',
        });
      }
      return {
        ...(state.completedResponse ?? { status: 'completed' }),
        output,
        ...(state.usage !== undefined ? { usage: state.usage } : {}),
      };
    },
  };
}

// ============================================================================
// 2. Anthropic Messages (`/v1/messages`)
// ============================================================================

function sanitizeAnthropicToolId(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return cleaned || 'toolu_call';
}

function mapAnthropicThinking(level: string): JsonObject {
  const normalized = level.trim().toLowerCase();
  if (normalized === 'adaptive') return { type: 'adaptive' };
  const numeric = Number(normalized);
  if (Number.isSafeInteger(numeric) && numeric >= 1024) {
    return { type: 'enabled', budget_tokens: numeric };
  }
  const budgetMap: Record<string, number> = {
    minimal: 1024,
    light: 2048,
    low: 2048,
    medium: 4096,
    high: 8192,
    xhigh: 16384,
    max: 16384,
  };
  return { type: 'enabled', budget_tokens: budgetMap[normalized] ?? 4096 };
}

export function anthropicOutputLimit(config: ModelConfig): number {
  const configured = config.requestOptions?.max_tokens;
  const limit = config.maxTokens ?? (typeof configured === 'number' ? configured : 8192);
  const level = config.thinkingLevel?.trim();
  const thinking = config.requestOptions?.thinking ?? (level && level.toLowerCase() !== 'none' && !config.thinkingField?.trim()
    ? mapAnthropicThinking(level) : undefined);
  if (isObject(thinking) && thinking.type === 'enabled' && typeof thinking.budget_tokens === 'number' && limit <= thinking.budget_tokens) {
    return thinking.budget_tokens + 4096;
  }
  return limit;
}

function buildAnthropicMessagesBody(
  config: ModelConfig,
  request: ModelRequest,
  toWire: Map<string, string>,
  lastUserIndex: number,
  useStream: boolean,
  effectiveThinking?: string,
): JsonObject {
  const rawOptions = isObject(config.requestOptions) ? { ...config.requestOptions } : {};
  const autoCache = rawOptions.cacheControl !== false;
  delete rawOptions.cacheControl;

  const systemTexts: string[] = [];
  const wireMessages: Array<{ role: 'user' | 'assistant'; content: JsonObject[] }> = [];
  const appendMessage = (role: 'user' | 'assistant', blocks: JsonObject[]): void => {
    if (!blocks.length) return;
    const prev = wireMessages[wireMessages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      wireMessages.push({ role, content: [...blocks] });
    }
  };

  for (let i = 0; i < request.messages.length; i++) {
    const msg = request.messages[i]!;
    if (msg.role === 'system') {
      if (msg.content?.trim()) {
        if (wireMessages.length === 0) systemTexts.push(msg.content);
        else appendMessage('user', [{ type: 'text', text: msg.content }]);
      }
      continue;
    }
    if (msg.role === 'user') {
      const blocks: JsonObject[] = [];
      if (msg.contentParts?.length) {
        for (const part of msg.contentParts) {
          if (part.type === 'text') {
            if (part.text) blocks.push({ type: 'text', text: part.text });
          } else {
            const parsed = parseDataUrl(part.image_url.url);
            if (parsed) {
              blocks.push({
                type: 'image',
                source: { type: 'base64', media_type: parsed.mimeType, data: parsed.data },
              });
            } else {
              blocks.push({
                type: 'image',
                source: { type: 'url', url: part.image_url.url },
              });
            }
          }
        }
      } else {
        blocks.push({ type: 'text', text: msg.content && msg.content.length > 0 ? msg.content : ' ' });
      }
      if (!blocks.length) blocks.push({ type: 'text', text: ' ' });
      appendMessage('user', blocks);
      continue;
    }
    if (msg.role === 'assistant') {
      const blocks: JsonObject[] = [];
      if (
        i > lastUserIndex
        && isObject(msg.providerData)
        && msg.providerData.protocol === 'anthropic-messages'
        && Array.isArray(msg.providerData.thinkingBlocks)
      ) {
        for (const tb of msg.providerData.thinkingBlocks) {
          if (isObject(tb) && ((tb.type === 'thinking' && typeof tb.signature === 'string') || (tb.type === 'redacted_thinking' && typeof tb.data === 'string'))) {
            blocks.push(tb);
          }
        }
      }
      if (msg.content !== null && msg.content !== '') {
        blocks.push({ type: 'text', text: msg.content });
      }
      for (const call of msg.toolCalls ?? []) {
        blocks.push({
          type: 'tool_use',
          id: sanitizeAnthropicToolId(call.id),
          name: toWire.get(call.name) ?? preferredWireName(call.name),
          input: safeParseArgsObject(call.arguments),
        });
      }
      if (!blocks.length) blocks.push({ type: 'text', text: ' ' });
      appendMessage('assistant', blocks);
      continue;
    }
    if (msg.role === 'tool') {
      appendMessage('user', [{
        type: 'tool_result',
        tool_use_id: sanitizeAnthropicToolId(msg.toolCallId ?? 'toolu_call'),
        content: msg.content ?? '',
      }]);
    }
  }

  if (!wireMessages.length) {
    wireMessages.push({ role: 'user', content: [{ type: 'text', text: ' ' }] });
  }

  const systemBlocks: JsonObject[] | undefined = systemTexts.length
    ? [{
        type: 'text',
        text: systemTexts.join('\n\n'),
        ...(autoCache ? { cache_control: { type: 'ephemeral' } } : {}),
      }]
    : undefined;

  const tools: JsonObject[] | undefined = request.capabilities.length
    ? request.capabilities.map((cap, idx) => ({
        name: toWire.get(cap.name)!,
        description: cap.description,
        input_schema: cap.parameters,
        ...(autoCache && idx === request.capabilities.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
      }))
    : undefined;

  if (autoCache) {
    for (let i = wireMessages.length - 1; i >= 0; i--) {
      if (wireMessages[i]!.role === 'user' && wireMessages[i]!.content.length > 0) {
        const lastBlock = wireMessages[i]!.content[wireMessages[i]!.content.length - 1]!;
        if (lastBlock.cache_control === undefined) {
          wireMessages[i]!.content[wireMessages[i]!.content.length - 1] = {
            ...lastBlock,
            cache_control: { type: 'ephemeral' },
          };
        }
        break;
      }
    }
  }

  const thinkingPatch: JsonObject = effectiveThinking !== undefined
    ? (config.thinkingField?.trim()
        ? { [config.thinkingField.trim()]: effectiveThinking }
        : { thinking: mapAnthropicThinking(effectiveThinking) })
    : {};

  const maxTokens = anthropicOutputLimit(config);

  return {
    ...thinkingPatch,
    ...rawOptions,
    model: config.model,
    max_tokens: maxTokens,
    ...(systemBlocks ? { system: systemBlocks } : {}),
    messages: wireMessages,
    ...(tools ? { tools } : {}),
    stream: useStream,
  };
}

function parseAnthropicPayload(
  payload: JsonObject,
  names: Map<string, string>,
  attempts: number,
  requestBytes?: number,
  secret?: string,
): ModelResponse {
  assertNoProviderError(payload, secret);
  if (payload.stop_reason === 'max_tokens') {
    let truncatedUsage: Usage | undefined;
    try { truncatedUsage = parseAnthropicUsage(payload.usage); } catch { /* ignore malformed usage */ }
    throw new ModelRequestError(
      'Model output truncated (finish_reason=length, stop_reason=max_tokens); increase maxTokens or reduce context',
      undefined,
      false,
      attempts,
      undefined,
      truncatedUsage,
      requestBytes,
      'length',
      'length',
    );
  }
  if (payload.stop_reason === 'refusal') {
    throw new Error('Model output blocked by provider refusal policy');
  }
  if (!Array.isArray(payload.content)) throw new Error('Anthropic response has no content array');

  const textParts: string[] = [];
  let hasText = false;
  const thinkingTexts: string[] = [];
  const thinkingBlocks: JsonObject[] = [];
  const toolCalls: ToolCall[] = [];
  const ids = new Set<string>();

  for (const block of payload.content) {
    if (!isObject(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text);
      hasText = true;
    } else if (block.type === 'thinking') {
      const thought = typeof block.thinking === 'string' ? block.thinking : '';
      if (thought) thinkingTexts.push(thought);
      if (typeof block.signature === 'string' && block.signature) {
        thinkingBlocks.push({ type: 'thinking', thinking: thought, signature: block.signature });
      }
    } else if (block.type === 'redacted_thinking' && typeof block.data === 'string' && block.data) {
      thinkingBlocks.push({ type: 'redacted_thinking', data: block.data });
    } else if (block.type === 'tool_use') {
      if (typeof block.id !== 'string' || !block.id || typeof block.name !== 'string' || !block.name) {
        throw new Error('Malformed Anthropic tool_use block');
      }
      if (ids.has(block.id)) throw new Error(`Duplicate model tool-call id: ${block.id}`);
      ids.add(block.id);
      const argsJson = typeof block._rawJson === 'string' && block._rawJson.trim()
        ? block._rawJson
        : JSON.stringify(isObject(block.input) ? block.input : {});
      toolCalls.push({
        id: block.id,
        name: names.get(block.name) ?? block.name,
        arguments: argsJson,
      });
    }
  }

  const content = hasText ? textParts.join('') : null;
  const usage = parseAnthropicUsage(payload.usage);
  if (content === null && !toolCalls.length) {
    throw emptyResponseError(attempts, requestBytes, usage);
  }
  const reasoningContent = thinkingTexts.join('') || undefined;
  return {
    message: {
      role: 'assistant',
      content,
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(reasoningContent ? { reasoningContent } : {}),
      ...(thinkingBlocks.length ? { providerData: { protocol: 'anthropic-messages', thinkingBlocks } } : {}),
    },
    usage,
  };
}

interface AnthropicBlockSlot {
  type: string;
  text: string;
  thinking: string;
  signature: string;
  data: string;
  id: string;
  name: string;
  initialInput: JsonObject;
  partialJson: string;
}

function createAnthropicSseAccumulator(
  secret?: string,
  onFirstToken?: () => void,
  onDelta?: (delta: ModelStreamDelta) => void,
): ProtocolSseAccumulator {
  let chunks = 0;
  let sawToken = false;
  const markToken = (): void => { if (!sawToken) { sawToken = true; onFirstToken?.(); } };
  let stopReason: string | null = null;
  const usage: JsonObject = {};
  const blocks = new Map<number, AnthropicBlockSlot>();

  const mergeUsage = (u: unknown): void => {
    if (!isObject(u)) return;
    for (const [k, v] of Object.entries(u)) {
      if (v !== undefined && v !== null) usage[k] = v;
    }
  };

  return {
    onData(data: string, eventName?: string): boolean {
      const trimmed = data.trim();
      if (!trimmed) return false;
      if (trimmed === '[DONE]') return true;
      let chunk: unknown;
      try { chunk = JSON.parse(trimmed); } catch { throw new Error('Model stream returned invalid JSON'); }
      if (!isObject(chunk)) throw new Error('Model stream chunk must be an object');
      const type = typeof chunk.type === 'string' ? chunk.type : (eventName ?? '');
      if (type === 'error' || chunk.error !== undefined) {
        assertNoProviderError(chunk, secret);
      }
      if (type === 'ping') return false;
      chunks++;
      if (type === 'message_start' && isObject(chunk.message)) {
        mergeUsage(chunk.message.usage);
        if (typeof chunk.message.stop_reason === 'string') stopReason = chunk.message.stop_reason;
      } else if (type === 'content_block_start' && isObject(chunk.content_block)) {
        const idx = typeof chunk.index === 'number' ? chunk.index : blocks.size;
        const cb = chunk.content_block;
        blocks.set(idx, {
          type: typeof cb.type === 'string' ? cb.type : 'text',
          text: typeof cb.text === 'string' ? cb.text : '',
          thinking: typeof cb.thinking === 'string' ? cb.thinking : '',
          signature: typeof cb.signature === 'string' ? cb.signature : '',
          data: typeof cb.data === 'string' ? cb.data : '',
          id: typeof cb.id === 'string' ? cb.id : '',
          name: typeof cb.name === 'string' ? cb.name : '',
          initialInput: isObject(cb.input) ? cb.input : {},
          partialJson: '',
        });
      } else if (type === 'content_block_delta' && isObject(chunk.delta)) {
        const idx = typeof chunk.index === 'number' ? chunk.index : 0;
        const delta = chunk.delta;
        const slot = blocks.get(idx) ?? {
          type: delta.type === 'input_json_delta' ? 'tool_use' : (delta.type === 'thinking_delta' ? 'thinking' : 'text'),
          text: '',
          thinking: '',
          signature: '',
          data: '',
          id: '',
          name: '',
          initialInput: {},
          partialJson: '',
        };
        if (delta.type === 'text_delta' && typeof delta.text === 'string') { if (delta.text) { markToken(); onDelta?.({ kind: 'text', text: delta.text }); } slot.text += delta.text; }
        else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') { if (delta.thinking) { markToken(); onDelta?.({ kind: 'thinking', text: delta.thinking }); } slot.thinking += delta.thinking; }
        else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') slot.signature += delta.signature;
        else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') { if (delta.partial_json) markToken(); slot.partialJson += delta.partial_json; }
        blocks.set(idx, slot);
      } else if (type === 'message_delta') {
        if (isObject(chunk.delta) && typeof chunk.delta.stop_reason === 'string') {
          stopReason = chunk.delta.stop_reason;
        }
        mergeUsage(chunk.usage);
      } else if (type === 'message_stop') {
        return true;
      }
      return false;
    },
    finalize(): JsonObject {
      if (chunks === 0) throw new Error('Model stream ended without data');
      const content: JsonObject[] = [];
      for (const [, b] of [...blocks.entries()].sort((a, b) => a[0] - b[0])) {
        if (b.type === 'text') {
          content.push({ type: 'text', text: b.text });
        } else if (b.type === 'thinking') {
          content.push({
            type: 'thinking',
            thinking: b.thinking,
            ...(b.signature ? { signature: b.signature } : {}),
          });
        } else if (b.type === 'redacted_thinking') {
          content.push({ type: 'redacted_thinking', data: b.data });
        } else if (b.type === 'tool_use') {
          content.push({
            type: 'tool_use',
            id: b.id,
            name: b.name,
            input: b.initialInput,
            ...(b.partialJson.trim() ? { _rawJson: b.partialJson } : {}),
          });
        }
      }
      return {
        type: 'message',
        role: 'assistant',
        content,
        ...(stopReason ? { stop_reason: stopReason } : {}),
        ...(Object.keys(usage).length ? { usage } : {}),
      };
    },
  };
}

// ============================================================================
// 3. Google Gemini (`generateContent` / `streamGenerateContent?alt=sse`)
// ============================================================================

function sanitizeGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);
  if (!isObject(schema)) return schema;
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$schema' || k === 'additionalProperties') continue;
    out[k] = sanitizeGeminiSchema(v);
  }
  return out;
}

function usesGeminiThinkingLevel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  const majorMatch = id.match(/gemini(?:-live)?-(\d+)/);
  const major = majorMatch ? Number.parseInt(majorMatch[1]!, 10) : 0;
  return /gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id)
    || major >= 3
    || id === 'gemini-flash-latest'
    || id === 'gemini-flash-lite-latest'
    || /gemma-?4/.test(id);
}

function requiresGeminiToolCallId(modelId: string): boolean {
  const id = modelId.toLowerCase();
  const majorMatch = id.match(/gemini(?:-live)?-(\d+)/);
  const major = majorMatch ? Number.parseInt(majorMatch[1]!, 10) : 0;
  return major >= 3 || id.startsWith('claude-') || id.startsWith('gpt-oss-');
}

function mapGeminiThinkingConfig(modelId: string, level: string): JsonObject {
  const normalized = level.trim().toLowerCase();
  const numeric = Number(normalized);
  if (Number.isSafeInteger(numeric) && numeric >= 0) {
    return { includeThoughts: numeric > 0, thinkingBudget: numeric };
  }
  if (usesGeminiThinkingLevel(modelId)) {
    const levelMap: Record<string, string> = {
      minimal: 'MINIMAL',
      light: 'LOW',
      low: 'LOW',
      medium: 'MEDIUM',
      high: 'HIGH',
      xhigh: 'HIGH',
      max: 'HIGH',
    };
    return { includeThoughts: true, thinkingLevel: levelMap[normalized] ?? normalized.toUpperCase() };
  }
  const budgetMap: Record<string, number> = {
    minimal: 256,
    light: 2048,
    low: 2048,
    medium: 8192,
    high: 24576,
    xhigh: 24576,
    max: 24576,
  };
  return { includeThoughts: true, thinkingBudget: budgetMap[normalized] ?? -1 };
}

function buildGoogleGeminiBody(
  config: ModelConfig,
  request: ModelRequest,
  toWire: Map<string, string>,
  lastUserIndex: number,
  effectiveThinking?: string,
): JsonObject {
  const systemTexts: string[] = [];
  const contents: Array<{ role: 'user' | 'model'; parts: JsonObject[] }> = [];
  const callIdToWireName = new Map<string, string>();
  const includeIds = requiresGeminiToolCallId(config.model);

  const appendTurn = (role: 'user' | 'model', parts: JsonObject[]): void => {
    if (!parts.length) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts: [...parts] });
    }
  };

  for (let i = 0; i < request.messages.length; i++) {
    const msg = request.messages[i]!;
    if (msg.role === 'system') {
      if (msg.content?.trim()) {
        if (contents.length === 0) systemTexts.push(msg.content);
        else appendTurn('user', [{ text: msg.content }]);
      }
      continue;
    }
    if (msg.role === 'user') {
      const parts: JsonObject[] = [];
      if (msg.contentParts?.length) {
        for (const part of msg.contentParts) {
          if (part.type === 'text') {
            if (part.text) parts.push({ text: part.text });
          } else {
            const parsed = parseDataUrl(part.image_url.url);
            if (parsed) parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.data } });
            else parts.push({ fileData: { fileUri: part.image_url.url } });
          }
        }
      } else {
        parts.push({ text: msg.content ?? '' });
      }
      appendTurn('user', parts);
      continue;
    }
    if (msg.role === 'assistant') {
      const parts: JsonObject[] = [];
      if (
        i > lastUserIndex
        && isObject(msg.providerData)
        && msg.providerData.protocol === 'google-gemini'
        && Array.isArray(msg.providerData.thoughtParts)
      ) {
        for (const tp of msg.providerData.thoughtParts) {
          if (isObject(tp)) parts.push(tp);
        }
      }
      const textSig = i > lastUserIndex && isObject(msg.providerData) && msg.providerData.protocol === 'google-gemini' && typeof msg.providerData.textSignature === 'string'
        ? msg.providerData.textSignature
        : undefined;
      if ((msg.content !== null && msg.content !== '') || textSig) {
        parts.push({
          text: msg.content ?? '',
          ...(textSig ? { thoughtSignature: textSig } : {}),
        });
      }
      for (const call of msg.toolCalls ?? []) {
        const wireName = toWire.get(call.name) ?? preferredWireName(call.name);
        callIdToWireName.set(call.id, wireName);
        const sendId = includeIds || !call.id.startsWith('gemini_call_');
        parts.push({
          functionCall: {
            ...(sendId ? { id: call.id } : {}),
            name: wireName,
            args: safeParseArgsObject(call.arguments),
          },
          ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
        });
      }
      appendTurn('model', parts);
      continue;
    }
    if (msg.role === 'tool') {
      const callId = msg.toolCallId ?? '';
      const wireName = callIdToWireName.get(callId) ?? 'tool';
      const sendId = Boolean(callId) && (includeIds || !callId.startsWith('gemini_call_'));
      appendTurn('user', [{
        functionResponse: {
          ...(sendId ? { id: callId } : {}),
          name: wireName,
          response: { output: msg.content ?? '' },
        },
      }]);
    }
  }

  if (!contents.length) {
    contents.push({ role: 'user', parts: [{ text: ' ' }] });
  }

  const extra = isObject(config.requestOptions) ? config.requestOptions : {};
  const baseGenConfig = isObject(extra.generationConfig) ? { ...extra.generationConfig } : {};
  if (config.maxTokens !== undefined && baseGenConfig.maxOutputTokens === undefined) {
    baseGenConfig.maxOutputTokens = config.maxTokens;
  }
  if (effectiveThinking !== undefined) {
    if (config.thinkingField?.trim()) {
      baseGenConfig[config.thinkingField.trim()] = effectiveThinking;
    } else if (baseGenConfig.thinkingConfig === undefined) {
      baseGenConfig.thinkingConfig = mapGeminiThinkingConfig(config.model, effectiveThinking);
    }
  }

  return {
    ...extra,
    ...(systemTexts.length ? { systemInstruction: { parts: [{ text: systemTexts.join('\n\n') }] } } : {}),
    contents,
    ...(request.capabilities.length
      ? {
          tools: [{
            functionDeclarations: request.capabilities.map(cap => ({
              name: toWire.get(cap.name)!,
              description: cap.description,
              parameters: sanitizeGeminiSchema(cap.parameters),
            })),
          }],
        }
      : {}),
    ...(Object.keys(baseGenConfig).length ? { generationConfig: baseGenConfig } : {}),
  };
}

const GEMINI_BLOCK_REASONS = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII']);

function parseGoogleGeminiPayload(
  payload: JsonObject,
  names: Map<string, string>,
  attempts: number,
  requestBytes?: number,
  secret?: string,
): ModelResponse {
  assertNoProviderError(payload, secret);
  if (isObject(payload.promptFeedback) && typeof payload.promptFeedback.blockReason === 'string') {
    throw new Error(`Model prompt blocked by Gemini safety filter (${payload.promptFeedback.blockReason})`);
  }
  if (!Array.isArray(payload.candidates) || !isObject(payload.candidates[0])) {
    throw new Error('Gemini response has no candidates[0]');
  }
  const candidate = payload.candidates[0];
  const finishReason = typeof candidate.finishReason === 'string' ? candidate.finishReason : undefined;
  if (finishReason === 'MAX_TOKENS') {
    let truncatedUsage: Usage | undefined;
    try { truncatedUsage = parseGeminiUsage(payload.usageMetadata); } catch { /* ignore malformed usage */ }
    throw new ModelRequestError(
      'Model output truncated (finish_reason=length, finishReason=MAX_TOKENS); increase maxTokens or reduce context',
      undefined,
      false,
      attempts,
      undefined,
      truncatedUsage,
      requestBytes,
      'length',
      'length',
    );
  }
  if (finishReason && GEMINI_BLOCK_REASONS.has(finishReason)) {
    throw new Error(`Model output blocked by Gemini filter (${finishReason})`);
  }

  const contentObj = isObject(candidate.content) ? candidate.content : undefined;
  const parts = Array.isArray(contentObj?.parts) ? contentObj.parts : [];
  const textParts: string[] = [];
  let hasText = false;
  let textSignature: string | undefined;
  const thoughtTexts: string[] = [];
  const thoughtParts: JsonObject[] = [];
  const toolCalls: ToolCall[] = [];
  const ids = new Set<string>();
  let nextSyntheticId = 1;

  for (const part of parts) {
    if (!isObject(part)) continue;
    const sig = typeof part.thoughtSignature === 'string' && part.thoughtSignature ? part.thoughtSignature : undefined;
    if (part.thought === true) {
      const t = typeof part.text === 'string' ? part.text : '';
      if (t) thoughtTexts.push(t);
      if (t || sig) {
        thoughtParts.push({
          thought: true,
          text: t,
          ...(sig ? { thoughtSignature: sig } : {}),
        });
      }
    } else if (isObject(part.functionCall)) {
      const fc = part.functionCall;
      if (typeof fc.name !== 'string' || !fc.name) throw new Error('Malformed Gemini functionCall name');
      let callId = typeof fc.id === 'string' && fc.id ? fc.id : `gemini_call_${nextSyntheticId++}`;
      while (ids.has(callId)) callId = `gemini_call_${nextSyntheticId++}`;
      ids.add(callId);
      toolCalls.push({
        id: callId,
        name: names.get(fc.name) ?? fc.name,
        arguments: JSON.stringify(isObject(fc.args) ? fc.args : {}),
        ...(sig ? { thoughtSignature: sig } : {}),
      });
    } else if (typeof part.text === 'string') {
      textParts.push(part.text);
      hasText = true;
      if (sig) textSignature = sig;
    }
  }

  const content = hasText ? textParts.join('') : null;
  const usage = parseGeminiUsage(payload.usageMetadata);
  if (content === null && !toolCalls.length) {
    throw emptyResponseError(attempts, requestBytes, usage);
  }
  const reasoningContent = thoughtTexts.join('') || undefined;
  const hasProviderMeta = thoughtParts.length > 0 || textSignature !== undefined;
  return {
    message: {
      role: 'assistant',
      content,
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(reasoningContent ? { reasoningContent } : {}),
      ...(hasProviderMeta
        ? {
            providerData: {
              protocol: 'google-gemini',
              ...(thoughtParts.length ? { thoughtParts } : {}),
              ...(textSignature ? { textSignature } : {}),
            },
          }
        : {}),
    },
    usage: parseGeminiUsage(payload.usageMetadata),
  };
}

function createGeminiSseAccumulator(
  secret?: string,
  onFirstToken?: () => void,
  onDelta?: (delta: ModelStreamDelta) => void,
): ProtocolSseAccumulator {
  let chunks = 0;
  let sawToken = false;
  const markToken = (): void => { if (!sawToken) { sawToken = true; onFirstToken?.(); } };
  let finishReason: string | undefined;
  let usageMetadata: unknown;
  let promptFeedback: unknown;
  const parts: JsonObject[] = [];

  return {
    onData(data: string): boolean {
      const trimmed = data.trim();
      if (!trimmed) return false;
      if (trimmed === '[DONE]') return true;
      let chunk: unknown;
      try { chunk = JSON.parse(trimmed); } catch { throw new Error('Model stream returned invalid JSON'); }
      if (!isObject(chunk)) throw new Error('Model stream chunk must be an object');
      assertNoProviderError(chunk, secret);
      chunks++;
      if (chunk.usageMetadata !== undefined && chunk.usageMetadata !== null) {
        usageMetadata = chunk.usageMetadata;
      }
      if (chunk.promptFeedback !== undefined) {
        promptFeedback = chunk.promptFeedback;
      }
      if (Array.isArray(chunk.candidates) && isObject(chunk.candidates[0])) {
        const cand = chunk.candidates[0];
        if (typeof cand.finishReason === 'string' && cand.finishReason) {
          finishReason = cand.finishReason;
        }
        if (isObject(cand.content) && Array.isArray(cand.content.parts)) {
          for (const part of cand.content.parts) {
            if (isObject(part)) {
              if (typeof part.text === 'string' && part.text) {
                markToken();
                onDelta?.({ kind: part.thought === true ? 'thinking' : 'text', text: part.text });
              } else if (isObject(part.functionCall)) {
                markToken();
              }
              parts.push(part);
            }
          }
        }
      }
      return false;
    },
    finalize(): JsonObject {
      if (chunks === 0) throw new Error('Model stream ended without data');
      return {
        candidates: [{
          content: { role: 'model', parts },
          ...(finishReason ? { finishReason } : {}),
        }],
        ...(usageMetadata !== undefined ? { usageMetadata } : {}),
        ...(promptFeedback !== undefined ? { promptFeedback } : {}),
      };
    },
  };
}

// ============================================================================
// 4. OpenAI Chat Completions (`/chat/completions`) & Unified Dispatch
// ============================================================================

function serializeChatContentParts(parts: ChatContentPart[]): JsonObject[] {
  return parts.map(part => part.type === 'text'
    ? { type: 'text', text: part.text }
    : {
        type: 'image_url',
        image_url: { url: part.image_url.url, ...(part.image_url.detail ? { detail: part.image_url.detail } : {}) },
      });
}

function toOpenAIChatWireMessage(message: ChatMessage, includeReasoning: boolean, toWire: Map<string, string>): JsonObject {
  const wireContent = message.contentParts?.length ? serializeChatContentParts(message.contentParts) : message.content;
  const result: JsonObject = { role: message.role, content: wireContent };
  if (includeReasoning && message.role === 'assistant' && message.reasoningContent) {
    result.reasoning_content = message.reasoningContent;
  }
  if (message.toolCalls?.length) {
    result.tool_calls = message.toolCalls.map(call => ({
      id: call.id, type: 'function', function: { name: toWire.get(call.name) ?? preferredWireName(call.name), arguments: call.arguments },
    }));
  }
  if (message.toolCallId !== undefined) result.tool_call_id = message.toolCallId;
  return result;
}

function isOfficialOpenAIBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl) return true;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'api.openai.com' || host.endsWith('.openai.azure.com');
  } catch {
    return false;
  }
}

function buildOpenAIChatBody(
  config: ModelConfig,
  request: ModelRequest,
  toWire: Map<string, string>,
  lastUserIndex: number,
  useStream: boolean,
  effectiveThinking?: string,
): JsonObject {
  const body: JsonObject = {
    ...(isObject(config.requestOptions) ? config.requestOptions : {}),
    model: config.model,
    messages: request.messages.map((message, index) => toOpenAIChatWireMessage(message, index > lastUserIndex, toWire)),
    stream: useStream,
    ...(useStream ? { stream_options: { include_usage: true } } : {}),
    ...(effectiveThinking !== undefined
      ? { [config.thinkingField?.trim() || 'reasoning_effort']: effectiveThinking }
      : {}),
  };
  if (request.cacheKey && body.prompt_cache_key === undefined && isOfficialOpenAIBaseUrl(config.baseUrl)) {
    body.prompt_cache_key = request.cacheKey;
  }
  if (config.maxTokens !== undefined && body.max_tokens === undefined && body.max_completion_tokens === undefined) {
    body.max_tokens = config.maxTokens;
  }
  if (request.capabilities.length) {
    body.tools = request.capabilities.map(capability => ({
      type: 'function', function: {
        name: toWire.get(capability.name)!, description: capability.description, parameters: capability.parameters,
      },
    }));
    body.tool_choice = 'auto';
  }
  return body;
}

function extractAssistantText(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    const chunks: string[] = [];
    for (const part of raw) {
      if (!isObject(part)) throw new Error('Model assistant content parts must be objects');
      if (part.type === 'text' && typeof part.text === 'string') chunks.push(part.text);
      else if (typeof part.text === 'string' && part.type === undefined) chunks.push(part.text);
    }
    return chunks.join('');
  }
  throw new Error('Model assistant content must be a string, content-part array, or null');
}

function createOpenAIChatSseAccumulator(
  secret?: string,
  onFirstToken?: () => void,
  onDelta?: (delta: ModelStreamDelta) => void,
): ProtocolSseAccumulator {
  let role = 'assistant';
  let content = '';
  let hasContent = false;
  let reasoningContent = '';
  let finishReason: string | null = null;
  let usage: unknown;
  const toolCalls = new Map<number, { id: string; type: string; function: { name: string; arguments: string } }>();
  let chunks = 0;
  let sawToken = false;
  const markToken = (): void => { if (!sawToken) { sawToken = true; onFirstToken?.(); } };

  return {
    onData(data: string): boolean {
      const trimmed = data.trim();
      if (!trimmed) return false;
      if (trimmed === '[DONE]') return true;
      let chunk: unknown;
      try { chunk = JSON.parse(trimmed); } catch { throw new Error('Model stream returned invalid JSON'); }
      if (!isObject(chunk)) throw new Error('Model stream chunk must be an object');
      assertNoProviderError(chunk, secret);
      chunks++;
      if (chunk.usage !== undefined && chunk.usage !== null) usage = chunk.usage;
      if (!Array.isArray(chunk.choices) || !isObject(chunk.choices[0])) return false;
      const choice = chunk.choices[0];
      if ((chunk.usage === undefined || chunk.usage === null) && choice.usage !== undefined && choice.usage !== null) {
        usage = choice.usage;
      }
      if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
      const delta = isObject(choice.delta) ? choice.delta : (isObject(choice.message) ? choice.message : null);
      if (!delta) return false;
      if (typeof delta.role === 'string' && delta.role) role = delta.role;
      const reasoningDelta = typeof delta.reasoning_content === 'string' && delta.reasoning_content
        ? delta.reasoning_content
        : (typeof delta.reasoning === 'string' && delta.reasoning ? delta.reasoning : '');
      if (reasoningDelta) { markToken(); onDelta?.({ kind: 'thinking', text: reasoningDelta }); reasoningContent += reasoningDelta; }
      if (typeof delta.content === 'string' && delta.content) { markToken(); onDelta?.({ kind: 'text', text: delta.content }); content += delta.content; hasContent = true; }
      else if (Array.isArray(delta.content)) {
        const piece = extractAssistantText(delta.content);
        if (piece) { markToken(); onDelta?.({ kind: 'text', text: piece }); content += piece; hasContent = true; }
      }
      if (Array.isArray(delta.tool_calls)) {
        for (let i = 0; i < delta.tool_calls.length; i++) {
          const tc = delta.tool_calls[i];
          if (!isObject(tc)) continue;
          const idx = typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0 ? tc.index : i;
          const slot = toolCalls.get(idx) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
          if (typeof tc.id === 'string' && tc.id) { markToken(); slot.id = tc.id; }
          if (typeof tc.type === 'string' && tc.type) slot.type = tc.type;
          if (isObject(tc.function)) {
            if (typeof tc.function.name === 'string') { if (tc.function.name) markToken(); slot.function.name += tc.function.name; }
            if (typeof tc.function.arguments === 'string') { if (tc.function.arguments) markToken(); slot.function.arguments += tc.function.arguments; }
          }
          toolCalls.set(idx, slot);
        }
      }
      return false;
    },
    finalize(): JsonObject {
      if (chunks === 0) throw new Error('Model stream ended without data');
      const calls = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, tc]) => tc);
      const message: JsonObject = {
        role,
        content: hasContent ? content : null,
        ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
        ...(calls.length ? { tool_calls: calls } : {}),
      };
      return {
        choices: [{ message, ...(finishReason ? { finish_reason: finishReason } : {}) }],
        ...(usage !== undefined ? { usage } : {}),
      };
    },
  };
}

function parseOpenAIChatPayload(
  payload: JsonObject,
  names: Map<string, string>,
  attempts = 1,
  requestBytes?: number,
): ModelResponse {
  if (!Array.isArray(payload.choices) || !isObject(payload.choices[0])) throw new Error('Model response has no choices[0]');
  const choice = payload.choices[0];
  if (choice.finish_reason === 'length') {
    let truncatedUsage: Usage | undefined;
    try { truncatedUsage = parseOpenAIChatUsage(payload.usage); } catch { /* ignore malformed usage on error */ }
    throw new ModelRequestError(
      'Model output truncated (finish_reason=length); increase provider output limit or reduce context',
      undefined,
      false,
      attempts,
      undefined,
      truncatedUsage,
      requestBytes,
      'length',
      'length',
    );
  }
  if (choice.finish_reason === 'content_filter') throw new Error('Model output blocked by provider content filter');
  const message = choice.message;
  if (!isObject(message) || message.role !== 'assistant') throw new Error('Model choice must contain an assistant message');
  const content = extractAssistantText(message.content);
  const toolCalls: ToolCall[] = [];
  if (message.tool_calls !== undefined) {
    if (!Array.isArray(message.tool_calls)) throw new Error('Model tool_calls must be an array');
    const ids = new Set<string>();
    for (const value of message.tool_calls) {
      if (!isObject(value) || typeof value.id !== 'string' || !value.id || value.type !== 'function' || !isObject(value.function)) {
        throw new Error('Malformed model function tool call');
      }
      const fn = value.function;
      if (typeof fn.name !== 'string' || !fn.name || typeof fn.arguments !== 'string') throw new Error('Malformed tool function name/arguments');
      if (ids.has(value.id)) throw new Error(`Duplicate model tool-call id: ${value.id}`);
      ids.add(value.id);
      toolCalls.push({ id: value.id, name: names.get(fn.name) ?? fn.name, arguments: fn.arguments });
    }
  }
  const reasoningContent = typeof message.reasoning_content === 'string' && message.reasoning_content
    ? message.reasoning_content
    : (typeof message.reasoning === 'string' && message.reasoning ? message.reasoning : undefined);
  const usage = parseOpenAIChatUsage(payload.usage);
  if (content === null && !toolCalls.length) throw emptyResponseError(attempts, requestBytes, usage);
  return {
    message: {
      role: 'assistant',
      content,
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(reasoningContent ? { reasoningContent } : {}),
    },
    usage,
  };
}

// ============================================================================
// Unified Protocol Codec Dispatch
// ============================================================================

export interface ProtocolSseAccumulator {
  /** Returns true when stream reached an explicit terminal frame (`[DONE]`, `message_stop`, `response.completed`). */
  onData(data: string, eventName?: string): boolean;
  finalize(): JsonObject;
}

export function buildProtocolRequestBody(
  protocol: ModelProtocol,
  config: ModelConfig,
  request: ModelRequest,
  toWire: Map<string, string>,
  lastUserIndex: number,
  useStream: boolean,
): JsonObject {
  const effectiveThinking = config.thinkingLevel !== undefined && config.thinkingLevel.trim().toLowerCase() !== 'none'
    ? config.thinkingLevel
    : undefined;
  switch (protocol) {
    case 'openai-chat':
      return buildOpenAIChatBody(config, request, toWire, lastUserIndex, useStream, effectiveThinking);
    case 'openai-responses':
      return buildOpenAIResponsesBody(config, request, toWire, lastUserIndex, useStream, effectiveThinking);
    case 'anthropic-messages':
      return buildAnthropicMessagesBody(config, request, toWire, lastUserIndex, useStream, effectiveThinking);
    case 'google-gemini':
      return buildGoogleGeminiBody(config, request, toWire, lastUserIndex, effectiveThinking);
  }
}

export function createProtocolSseAccumulator(
  protocol: ModelProtocol,
  secret?: string,
  onFirstToken?: () => void,
  onDelta?: (delta: ModelStreamDelta) => void,
): ProtocolSseAccumulator {
  switch (protocol) {
    case 'openai-chat':
      return createOpenAIChatSseAccumulator(secret, onFirstToken, onDelta);
    case 'openai-responses':
      return createResponsesSseAccumulator(secret, onFirstToken, onDelta);
    case 'anthropic-messages':
      return createAnthropicSseAccumulator(secret, onFirstToken, onDelta);
    case 'google-gemini':
      return createGeminiSseAccumulator(secret, onFirstToken, onDelta);
  }
}

export function parseProtocolPayload(
  protocol: ModelProtocol,
  payload: JsonObject,
  names: Map<string, string>,
  attempts: number,
  requestBytes?: number,
  secret?: string,
): ModelResponse {
  switch (protocol) {
    case 'openai-chat':
      return parseOpenAIChatPayload(payload, names, attempts, requestBytes);
    case 'openai-responses':
      return parseOpenAIResponsesPayload(payload, names, attempts, requestBytes, secret);
    case 'anthropic-messages':
      return parseAnthropicPayload(payload, names, attempts, requestBytes, secret);
    case 'google-gemini':
      return parseGoogleGeminiPayload(payload, names, attempts, requestBytes, secret);
  }
}
