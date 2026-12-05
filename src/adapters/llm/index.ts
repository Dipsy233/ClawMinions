import { createHash } from 'node:crypto';
import type {
  ChatContentPart, ChatMessage, JsonObject, ModelAdapter, ModelConfig, ModelErrorKind, ModelRequest, ModelResponse, ToolCall, Usage,
} from '../../core/types/index.js';

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Chat Completions function names cannot contain dots (our capability names can). */
const SAFE_WIRE_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
function hashWireName(name: string): string {
  return `claw_${createHash('sha256').update(name).digest('hex').slice(0, 56)}`;
}
function preferredWireName(name: string): string {
  if (SAFE_WIRE_NAME.test(name)) return name;
  const readable = name.replace(/\./g, '__').replace(/[^a-zA-Z0-9_-]/g, '_');
  return SAFE_WIRE_NAME.test(readable) ? readable : hashWireName(name);
}
function buildWireMaps(allNames: Iterable<string>): { toWire: Map<string, string>; fromWire: Map<string, string> } {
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

function endpoint(baseUrl = 'https://api.openai.com/v1'): URL {
  const url = new URL(baseUrl);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Model baseUrl must be an HTTP(S) URL without embedded credentials');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  if (!url.pathname.endsWith('/chat/completions')) url.pathname += '/chat/completions';
  return url;
}

async function responseText(response: Response, onChunk?: () => void): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      onChunk?.();
      size += item.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new ResponseTooLarge();
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

class ResponseTooLarge extends Error {
  constructor() { super(`Model response exceeds ${MAX_RESPONSE_BYTES} byte limit`); }
}
function tokenCount(value: unknown, name: string): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid model usage.${name}: expected a nonnegative integer`);
  }
  return value;
}

function optionalTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseUsage(value: unknown): Usage {
  if (value === undefined || value === null) return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  if (!isObject(value)) throw new Error('Invalid model usage object');
  const promptDetails = isObject(value.prompt_tokens_details) ? value.prompt_tokens_details : undefined;
  const completionDetails = isObject(value.completion_tokens_details) ? value.completion_tokens_details : undefined;
  // Cloud KV cache read/hit tokens across OpenAI/OpenRouter, DeepSeek, Kimi/Moonshot/GLM, and Anthropic-compatible gateways.
  const cachedInputTokens = optionalTokenCount(promptDetails?.cached_tokens)
    ?? optionalTokenCount(promptDetails?.cache_read_tokens)
    ?? optionalTokenCount(value.prompt_cache_hit_tokens)
    ?? optionalTokenCount(value.cache_read_input_tokens)
    ?? optionalTokenCount(value.cached_tokens);
  // Cloud KV cache creation/write tokens across OpenRouter and Anthropic-compatible gateways.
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
    // Normalize gateways that report only uncached input in prompt_tokens / input_tokens alongside separate cache_read / cache_creation fields.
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

function serializeContentParts(parts: ChatContentPart[]): JsonObject[] {
  return parts.map(part => part.type === 'text'
    ? { type: 'text', text: part.text }
    : {
        type: 'image_url',
        image_url: { url: part.image_url.url, ...(part.image_url.detail ? { detail: part.image_url.detail } : {}) },
      });
}

function toWireMessage(message: ChatMessage, includeReasoning: boolean, toWire: Map<string, string>): JsonObject {
  const wireContent = message.contentParts?.length ? serializeContentParts(message.contentParts) : message.content;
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
    .replace(/("(?:authorization|api[_-]?key|x-api-key)"\s*:\s*")[^"]+"/gi, '$1[REDACTED]"');
}

/** Condense HTML error pages (e.g. CDN/gateway 524 pages) so error strings stay readable and cheap. */
function summarizeErrorBody(text: string, secret?: string): string {
  const safe = redactSecrets(text, secret);
  if (!/<(?:!doctype|html|head|body)\b/i.test(safe)) return safe.slice(0, 2000);
  const titleMatch = safe.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1]!.replace(/\s+/g, ' ').trim() : '';
  const stripped = safe
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const combined = title && stripped && !stripped.toLowerCase().startsWith(title.toLowerCase())
    ? `${title} — ${stripped}`
    : (title || stripped);
  return combined.slice(0, 400);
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

export interface OpenAIAdapterOptions {
  /** Retries after the first request for transient failures. Default 2; 0 disables. */
  maxRetries?: number;
  /** Exponential backoff base. Default 1000 ms (1s, 2s, 4s ... minus up to 25% jitter). */
  retryBaseDelayMs?: number;
  /** Longest wait accepted, including server Retry-After. Longer requested waits fail fast. Default 30000 ms. */
  maxRetryDelayMs?: number;
  /** Per-attempt timeout covering headers and body. Default 300000 ms. */
  requestTimeoutMs?: number;
  /** Max silence without receiving headers or body/SSE chunks before aborting and retrying. Default 90000 ms. */
  streamIdleTimeoutMs?: number;
}

// Account/quota exhaustion is not transient even when sent as HTTP 429.
const NON_RETRYABLE_BODY = /insufficient_quota|quota.?exceeded|out of budget|billing|usage.?limit.?(?:reached|exceeded)|account.?(?:suspended|deactivated)/i;
const TRANSIENT_BODY = /overloaded|server.?busy|at capacity|rate.?limit|too many requests|temporarily.?unavailable|service.?unavailable|internal.?(?:server.?)?error|upstream|timed? ?out|try again/i;

function retryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

function classifyHttpErrorKind(status: number | undefined, rawText: string): ModelErrorKind {
  if (NON_RETRYABLE_BODY.test(rawText)) return 'quota';
  if (status === 401 || status === 403 || /invalid.*api.?key|unauthorized|authentication/i.test(rawText)) return 'auth';
  if (status === 429 || /rate.?limit|too many requests/i.test(rawText)) return 'rate_limit';
  if (status === 408 || status === 504 || status === 524 || /timed? ?out/i.test(rawText)) return 'timeout';
  return 'upstream';
}

/** Server-requested delay from retry-after-ms / retry-after (seconds or HTTP date). */
function retryAfterMs(headers: Headers): number | undefined {
  const ms = Number.parseFloat(headers.get('retry-after-ms') ?? '');
  if (Number.isFinite(ms) && ms >= 0) return ms;
  const value = headers.get('retry-after');
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function causeText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as Error & { cause?: unknown }).cause;
  const code = cause && typeof cause === 'object' && 'code' in cause ? ` (${String((cause as { code: unknown }).code)})` : '';
  return `${error.message}${code}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const onAbort = (): void => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function integerOption(value: number | undefined, fallback: number, name: string, minimum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${name} must be an integer >= ${minimum}`);
  return value;
}
/** Dependency-free adapter for configured OpenAI-compatible endpoints (SSE streaming by default). */
export class OpenAIAdapter implements ModelAdapter {
  private models: Record<string, ModelConfig>;
  private maxRetries: number;
  private retryBaseDelayMs: number;
  private maxRetryDelayMs: number;
  private requestTimeoutMs: number;
  private streamIdleTimeoutMs: number;

  constructor(models: Record<string, ModelConfig>, options: OpenAIAdapterOptions = {}) {
    this.models = Object.fromEntries(Object.entries(models).map(([alias, config]) => [
      alias, { ...config, ...(config.headers ? { headers: { ...config.headers } } : {}) },
    ]));
    this.maxRetries = integerOption(options.maxRetries, 2, 'maxRetries', 0);
    this.retryBaseDelayMs = integerOption(options.retryBaseDelayMs, 1000, 'retryBaseDelayMs', 1);
    this.maxRetryDelayMs = integerOption(options.maxRetryDelayMs, 30_000, 'maxRetryDelayMs', 1);
    this.requestTimeoutMs = integerOption(options.requestTimeoutMs, 300_000, 'requestTimeoutMs', 1);
    this.streamIdleTimeoutMs = integerOption(options.streamIdleTimeoutMs, 90_000, 'streamIdleTimeoutMs', 1);
  }

  /** Replace configured model aliases and optional retry/timeout settings (e.g. interactive `/model` switch). */
  setModels(models: Record<string, ModelConfig>, options?: OpenAIAdapterOptions): void {
    this.models = Object.fromEntries(Object.entries(models).map(([alias, config]) => [
      alias, { ...config, ...(config.headers ? { headers: { ...config.headers } } : {}) },
    ]));
    if (options) {
      if (options.maxRetries !== undefined) this.maxRetries = integerOption(options.maxRetries, 2, 'maxRetries', 0);
      if (options.retryBaseDelayMs !== undefined) this.retryBaseDelayMs = integerOption(options.retryBaseDelayMs, 1000, 'retryBaseDelayMs', 1);
      if (options.maxRetryDelayMs !== undefined) this.maxRetryDelayMs = integerOption(options.maxRetryDelayMs, 30_000, 'maxRetryDelayMs', 1);
      if (options.requestTimeoutMs !== undefined) this.requestTimeoutMs = integerOption(options.requestTimeoutMs, 300_000, 'requestTimeoutMs', 1);
      if (options.streamIdleTimeoutMs !== undefined) this.streamIdleTimeoutMs = integerOption(options.streamIdleTimeoutMs, 90_000, 'streamIdleTimeoutMs', 1);
    }
  }

  /**
   * Static startup check of aliases: provider model, URL and credential presence. No network
   * access, so it proves only that a run will not fail later on a missing variable, not that a key is valid.
   */
  preflight(aliases: string[] = Object.keys(this.models)): string[] {
    const problems: string[] = [];
    for (const alias of aliases) {
      if (!Object.hasOwn(this.models, alias)) { problems.push(`${alias}: unknown model alias`); continue; }
      const config = this.models[alias]!;
      if (typeof config.model !== 'string' || !config.model.trim()) problems.push(`${alias}: no provider model`);
      try { endpoint(config.baseUrl); } catch (error) { problems.push(`${alias}: ${(error as Error).message}`); }
      if (config.apiKeyEnv && !config.apiKey && !process.env[config.apiKeyEnv]) {
        problems.push(`${alias}: environment variable ${config.apiKeyEnv} is not set`);
      }
    }
    return problems;
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    request.signal?.throwIfAborted();
    if (!Object.hasOwn(this.models, request.model)) throw new Error(`Unknown model alias: ${request.model}`);
    const config = this.models[request.model]!;
    if (typeof config.model !== 'string' || !config.model.trim()) throw new Error(`Model alias ${request.model} has no provider model`);
    const headers = new Headers(config.headers);
    headers.set('content-type', 'application/json');
    const key = config.apiKey ?? (config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined);
    if (config.apiKeyEnv && !key) throw new Error(`Missing model credential environment variable: ${config.apiKeyEnv}`);
    if (key) headers.set('authorization', `Bearer ${key}`);

    // Keep historical names decodable, even if a capability was revoked since that turn.
    const domainNames: string[] = [];
    for (const capability of request.capabilities) domainNames.push(capability.name);
    for (const message of request.messages) for (const call of message.toolCalls ?? []) domainNames.push(call.name);
    const { toWire, fromWire: names } = buildWireMaps(domainNames);
    const useStream = config.stream !== false;
    headers.set('accept', useStream ? 'text/event-stream, application/json' : 'application/json');
    // Preserve reasoning_content only for assistant steps within the current turn (after the latest user message).
    let lastUserIndex = -1;
    for (let i = request.messages.length - 1; i >= 0; i--) {
      if (request.messages[i]!.role === 'user') { lastUserIndex = i; break; }
    }
    const effectiveThinking = config.thinkingLevel !== undefined && config.thinkingLevel.trim().toLowerCase() !== 'none'
      ? config.thinkingLevel
      : undefined;
    const body: JsonObject = {
      ...(isObject(config.requestOptions) ? config.requestOptions : {}),
      model: config.model,
      messages: request.messages.map((message, index) => toWireMessage(message, index > lastUserIndex, toWire)),
      stream: useStream,
      ...(useStream ? { stream_options: { include_usage: true } } : {}),
      ...(effectiveThinking !== undefined
        ? { [config.thinkingField?.trim() || 'reasoning_effort']: effectiveThinking }
        : {}),
    };
    if (request.capabilities.length) {
      body.tools = request.capabilities.map(capability => ({
        type: 'function', function: {
          name: toWire.get(capability.name)!, description: capability.description, parameters: capability.parameters,
        },
      }));
      body.tool_choice = 'auto';
    }
    const url = endpoint(config.baseUrl);
    const wire = JSON.stringify(body);
    const requestBytes = Buffer.byteLength(wire);
    for (let attempt = 1; ; attempt++) {
      try {
        const payload = await this.send(url, headers, wire, request.signal, key);
        return { ...parseResponse(payload, names, attempt, requestBytes), attempts: attempt, requestBytes };
      } catch (error) {
        // Caller cancellation and non-transient failures (credentials, 4xx, invalid payloads) end immediately.
        if (request.signal?.aborted || !(error instanceof ModelRequestError)) throw error;
        const final = (message: string): ModelRequestError =>
          new ModelRequestError(
            `${redactSecrets(message, key)} [${attempt} attempt${attempt === 1 ? '' : 's'}]`,
            error.status,
            error.retryable,
            attempt,
            error.retryAfterMs,
            error.usage,
            error.requestBytes ?? requestBytes,
            error.code,
            error.kind,
          );
        if (!error.retryable || attempt > this.maxRetries) throw final(error.message);
        const backoff = this.retryBaseDelayMs * 2 ** (attempt - 1) * (1 - Math.random() * 0.25);
        const delayMs = Math.round(error.retryAfterMs ?? backoff);
        // A long server-requested wait is refused rather than shortened (it would likely fail again).
        if (delayMs > this.maxRetryDelayMs) {
          throw final(`${error.message}; server asked to wait ${Math.ceil(delayMs / 1000)}s, above maxRetryDelayMs`);
        }
        request.onRetry?.({
          attempt,
          maxRetries: this.maxRetries,
          delayMs,
          error: redactSecrets(error.message, key).slice(0, 500),
          ...(error.status === undefined ? {} : { status: error.status }),
          ...(error.kind === undefined ? {} : { kind: error.kind }),
        });
        await sleep(delayMs, request.signal);
      }
    }
  }

  /** One HTTP attempt. Transport, timeout and transient-status failures become retryable ModelRequestErrors. */
  private async send(url: URL, headers: Headers, body: string, parent?: AbortSignal, secret?: string): Promise<JsonObject> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const idleMs = Math.min(this.streamIdleTimeoutMs, this.requestTimeoutMs);
    const idle = new AbortController();
    let idleTimer = setTimeout(() => idle.abort(), idleMs);
    const touch = (): void => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => idle.abort(), idleMs);
    };
    const signal = parent ? AbortSignal.any([parent, timeout, idle.signal]) : AbortSignal.any([timeout, idle.signal]);
    const transport = (error: unknown): never => {
      if (parent?.aborted) throw error;
      if (idle.signal.aborted && !timeout.aborted) {
        throw new ModelRequestError(`Model stream stalled (${idleMs} ms without data)`, undefined, true, 1, undefined, undefined, undefined, undefined, 'stream_idle');
      }
      if (timeout.aborted) {
        throw new ModelRequestError(`Model request timed out after ${this.requestTimeoutMs} ms`, undefined, true, 1, undefined, undefined, undefined, undefined, 'timeout');
      }
      throw new ModelRequestError(`Model transport error: ${redactSecrets(causeText(error), secret)}`, undefined, true, 1, undefined, undefined, undefined, undefined, 'connection');
    };
    try {
      let response: Response;
      try { response = await fetch(url, { method: 'POST', headers, body, signal }); } catch (error) { return transport(error); }
      touch();
      if (!response.ok) {
        let text: string;
        try { text = await responseText(response, touch); } catch (error) {
          if (error instanceof ResponseTooLarge) throw error;
          return transport(error);
        }
        const hint = response.headers.get('x-should-retry');
        const retryable = hint === 'true' || (hint !== 'false' && retryableStatus(response.status) && !NON_RETRYABLE_BODY.test(text));
        const kind = classifyHttpErrorKind(response.status, text);
        throw new ModelRequestError(
          `Model HTTP ${response.status} ${response.statusText}: ${summarizeErrorBody(text, secret)}`,
          response.status,
          retryable,
          1,
          retryAfterMs(response.headers),
          undefined,
          undefined,
          undefined,
          kind,
        );
      }
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      if (contentType.includes('text/event-stream')) {
        try { return await readSseResponse(response, touch, secret); } catch (error) {
          if (error instanceof ResponseTooLarge || error instanceof ModelRequestError) throw error;
          if (error instanceof Error && error.message.startsWith('Model ')) throw error;
          return transport(error);
        }
      }
      let text: string;
      try { text = await responseText(response, touch); } catch (error) {
        if (error instanceof ResponseTooLarge) throw error;
        return transport(error);
      }
      if (text.trimStart().startsWith('data:')) {
        return assembleSseText(text, secret);
      }
      let payload: unknown;
      try { payload = JSON.parse(text); } catch {
        const detail = summarizeErrorBody(text, secret).slice(0, 300) || '(empty body)';
        throw new Error(`Model returned invalid JSON (HTTP ${response.status}, content-type: ${contentType || 'none'}): ${detail}`);
      }
      if (!isObject(payload)) throw new Error('Model response must be an object');
      assertNoProviderError(payload, secret);
      return payload;
    } finally {
      clearTimeout(idleTimer);
    }
  }
}

function assertNoProviderError(payload: JsonObject, secret?: string): void {
  if (payload.error === undefined) return;
  // Some gateways report upstream failures as HTTP 200 with an error object.
  const rawDetail = JSON.stringify(payload.error).slice(0, 2000);
  const detail = redactSecrets(rawDetail, secret);
  const code = isObject(payload.error) ? Number(payload.error.code) : Number.NaN;
  const status = Number.isInteger(code) ? code : undefined;
  const retryable = !NON_RETRYABLE_BODY.test(rawDetail) && ((status !== undefined && retryableStatus(status)) || TRANSIENT_BODY.test(rawDetail));
  const kind = classifyHttpErrorKind(status, rawDetail);
  throw new ModelRequestError(`Model provider error: ${detail}`, status, retryable, 1, undefined, undefined, undefined, undefined, kind);
}

interface SseAccumulator {
  role: string;
  content: string;
  hasContent: boolean;
  reasoningContent: string;
  finishReason: string | null;
  usage: unknown;
  toolCalls: Map<number, { id: string; type: string; function: { name: string; arguments: string } }>;
  chunks: number;
}

function createSseAccumulator(): SseAccumulator {
  return { role: 'assistant', content: '', hasContent: false, reasoningContent: '', finishReason: null, usage: undefined, toolCalls: new Map(), chunks: 0 };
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

function applySseData(acc: SseAccumulator, data: string, secret?: string): boolean {
  const trimmed = data.trim();
  if (!trimmed) return false;
  if (trimmed === '[DONE]') return true;
  let chunk: unknown;
  try { chunk = JSON.parse(trimmed); } catch { throw new Error('Model stream returned invalid JSON'); }
  if (!isObject(chunk)) throw new Error('Model stream chunk must be an object');
  assertNoProviderError(chunk, secret);
  acc.chunks++;
  if (chunk.usage !== undefined && chunk.usage !== null) acc.usage = chunk.usage;
  if (!Array.isArray(chunk.choices) || !isObject(chunk.choices[0])) return false;
  const choice = chunk.choices[0];
  // Some OpenAI-compatible streaming endpoints (e.g. Moonshot/Kimi) place final usage on choices[0].usage.
  if ((chunk.usage === undefined || chunk.usage === null) && choice.usage !== undefined && choice.usage !== null) {
    acc.usage = choice.usage;
  }
  if (typeof choice.finish_reason === 'string') acc.finishReason = choice.finish_reason;
  const delta = isObject(choice.delta) ? choice.delta : (isObject(choice.message) ? choice.message : null);
  if (!delta) return false;
  if (typeof delta.role === 'string' && delta.role) acc.role = delta.role;
  const reasoningDelta = typeof delta.reasoning_content === 'string' && delta.reasoning_content
    ? delta.reasoning_content
    : (typeof delta.reasoning === 'string' && delta.reasoning ? delta.reasoning : '');
  if (reasoningDelta) acc.reasoningContent += reasoningDelta;
  if (typeof delta.content === 'string' && delta.content) { acc.content += delta.content; acc.hasContent = true; }
  else if (Array.isArray(delta.content)) {
    const piece = extractAssistantText(delta.content);
    if (piece) { acc.content += piece; acc.hasContent = true; }
  }
  if (Array.isArray(delta.tool_calls)) {
    for (let i = 0; i < delta.tool_calls.length; i++) {
      const tc = delta.tool_calls[i];
      if (!isObject(tc)) continue;
      const idx = typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0 ? tc.index : i;
      const slot = acc.toolCalls.get(idx) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (typeof tc.id === 'string' && tc.id) slot.id = tc.id;
      if (typeof tc.type === 'string' && tc.type) slot.type = tc.type;
      if (isObject(tc.function)) {
        if (typeof tc.function.name === 'string') slot.function.name += tc.function.name;
        if (typeof tc.function.arguments === 'string') slot.function.arguments += tc.function.arguments;
      }
      acc.toolCalls.set(idx, slot);
    }
  }
  return false;
}

function finalizeSse(acc: SseAccumulator): JsonObject {
  if (acc.chunks === 0) throw new Error('Model stream ended without data');
  const calls = [...acc.toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, tc]) => tc);
  const message: JsonObject = {
    role: acc.role,
    content: acc.hasContent ? acc.content : null,
    ...(acc.reasoningContent ? { reasoning_content: acc.reasoningContent } : {}),
    ...(calls.length ? { tool_calls: calls } : {}),
  };
  return {
    choices: [{ message, ...(acc.finishReason ? { finish_reason: acc.finishReason } : {}) }],
    ...(acc.usage !== undefined ? { usage: acc.usage } : {}),
  };
}

function assembleSseText(text: string, secret?: string): JsonObject {
  const acc = createSseAccumulator();
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!line.startsWith('data:')) continue;
    if (applySseData(acc, line.slice(5), secret)) break;
  }
  return finalizeSse(acc);
}

async function readSseResponse(response: Response, onChunk?: () => void, secret?: string): Promise<JsonObject> {
  if (!response.body) throw new Error('Model stream ended without data');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const acc = createSseAccumulator();
  let size = 0;
  let buffer = '';
  let done = false;
  try {
    while (!done) {
      const item = await reader.read();
      if (item.done) break;
      onChunk?.();
      size += item.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new ResponseTooLarge();
      }
      buffer += decoder.decode(item.value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        if (applySseData(acc, line.slice(5), secret)) { done = true; break; }
      }
    }
    buffer += decoder.decode();
    const tail = buffer.replace(/\r$/, '');
    if (!done && tail.startsWith('data:')) applySseData(acc, tail.slice(5), secret);
    if (done) await reader.cancel().catch(() => {});
  } finally {
    reader.releaseLock();
  }
  return finalizeSse(acc);
}

function parseResponse(payload: JsonObject, names: Map<string, string>, attempts = 1, requestBytes?: number): ModelResponse {
  if (!Array.isArray(payload.choices) || !isObject(payload.choices[0])) throw new Error('Model response has no choices[0]');
  const choice = payload.choices[0];
  if (choice.finish_reason === 'length') {
    let truncatedUsage: Usage | undefined;
    try { truncatedUsage = parseUsage(payload.usage); } catch { /* ignore malformed usage on error */ }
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
  if (content === null && !toolCalls.length) throw new Error('Model response has neither assistant content nor tool calls');
  return {
    message: {
      role: 'assistant',
      content,
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(reasoningContent ? { reasoningContent } : {}),
    },
    usage: parseUsage(payload.usage),
  };
}
