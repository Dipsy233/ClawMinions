import type {
  JsonObject, ModelAdapter, ModelConfig, ModelProtocol, ModelRequest, ModelResponse, ModelStreamDelta,
} from '../../core/types/index.js';
import {
  applyProtocolHeaders,
  assertNoProviderError,
  anthropicOutputLimit,
  buildProtocolRequestBody,
  buildWireMaps,
  classifyHttpErrorKind,
  createProtocolSseAccumulator,
  isObject,
  ModelRequestError,
  NON_RETRYABLE_BODY,
  normalizeModelProtocol,
  parseProtocolPayload,
  redactSecrets,
  resolveProtocolEndpoint,
  retryableStatus,
  SUPPORTED_MODEL_PROTOCOLS,
} from './protocols.js';

export {
  ModelRequestError,
  normalizeModelProtocol,
  redactSecrets,
  resolveProtocolEndpoint,
  SUPPORTED_MODEL_PROTOCOLS,
};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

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

/** Condense HTML error pages (e.g. CDN/gateway 524 pages) so error strings stay readable and cheap. */
function summarizeErrorBody(text: string, secret?: string): string {
  const safe = redactSecrets(text, secret);
  if (!/<(?:!doctype|html|head|body)\b/i.test(safe)) return safe.slice(0, 2000);
  const titleMatch = safe.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1]!.replace(/\s+/g, ' ').trim() : '';
  const stripped = safe
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .trim();
  const combined = title && stripped && !stripped.toLowerCase().startsWith(title.toLowerCase())
    ? `${title} — ${stripped}`
    : (title || stripped);
  return combined.slice(0, 400);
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

/**
 * Dependency-free multi-protocol LLM adapter (`openai-chat`, `openai-responses`, `anthropic-messages`, `google-gemini`).
 * Dispatches per configured model alias so mixed-protocol teams run seamlessly in one session.
 */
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

  /** Optional context window lookup per alias for adaptive wire-history folding. */
  outputReserveTokens(model: string): number | undefined {
    const config = this.models[model];
    if (!config) return undefined;
    const protocol = normalizeModelProtocol(config.protocol);
    if (protocol === 'anthropic-messages') return anthropicOutputLimit(config);
    const options = config.requestOptions;
    const generation = options?.generationConfig as JsonObject | undefined;
    const limit = protocol === 'google-gemini' ? generation?.maxOutputTokens : protocol === 'openai-responses'
      ? options?.max_output_tokens : options?.max_completion_tokens ?? options?.max_tokens;
    return typeof limit === 'number' ? limit : config.maxTokens;
  }

  contextWindowTokens(model: string): number | undefined {
    return this.models[model]?.contextWindowTokens;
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
   * Static startup check of aliases: provider model, protocol, URL and credential presence. No network
   * access, so it proves only that a run will not fail later on a missing variable, not that a key is valid.
   */
  preflight(aliases: string[] = Object.keys(this.models)): string[] {
    const problems: string[] = [];
    for (const alias of aliases) {
      if (!Object.hasOwn(this.models, alias)) { problems.push(`${alias}: unknown model alias`); continue; }
      const config = this.models[alias]!;
      const hasModel = typeof config.model === 'string' && Boolean(config.model.trim());
      if (!hasModel) problems.push(`${alias}: no provider model`);
      let protocol: ModelProtocol = 'openai-chat';
      try {
        protocol = normalizeModelProtocol(config.protocol);
      } catch (error) {
        problems.push(`${alias}: ${(error as Error).message}`);
        continue;
      }
      try {
        resolveProtocolEndpoint(protocol, config.baseUrl, hasModel ? config.model : 'model', config.stream !== false);
      } catch (error) {
        problems.push(`${alias}: ${(error as Error).message}`);
      }
      if (config.apiKeyEnv && !config.apiKey && !process.env[config.apiKeyEnv]) {
        problems.push(`${alias}: environment variable ${config.apiKeyEnv} is not set`);
      }
    }
    return problems;
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    request.signal?.throwIfAborted();
    if (!Object.hasOwn(this.models, request.model)) throw new Error(`Unknown model alias: ${request.model}`);
    const alias = this.models[request.model]!;
    // Summary requests have no tools or reasoning budget. Keep provider routing options.
    let config = alias;
    if (request.summaryTokens !== undefined) {
      const options = { ...alias.requestOptions };
      for (const field of ['max_tokens', 'max_output_tokens', 'max_completion_tokens', 'tool_choice', 'tools', 'thinking', 'reasoning', 'reasoning_effort', 'response_format']) delete options[field];
      if (options.generationConfig) {
        const generation = { ...options.generationConfig as JsonObject };
        delete generation.maxOutputTokens;
        delete generation.thinkingConfig;
        options.generationConfig = generation;
      }
      if (normalizeModelProtocol(alias.protocol) === 'anthropic-messages') options.cacheControl = false;
      const maxTokens = Math.min(request.summaryTokens, this.outputReserveTokens(request.model) ?? Infinity);
      if (alias.requestOptions?.max_completion_tokens !== undefined) options.max_completion_tokens = maxTokens;
      config = { ...alias, maxTokens, thinkingLevel: 'none', requestOptions: options };
    }
    if (typeof config.model !== 'string' || !config.model.trim()) throw new Error(`Model alias ${request.model} has no provider model`);
    const protocol = normalizeModelProtocol(config.protocol);
    const useStream = config.stream !== false;
    const headers = new Headers(config.headers);
    const key = config.apiKey || (config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined);
    if (config.apiKeyEnv && !key) throw new Error(`Missing model credential environment variable: ${config.apiKeyEnv}`);
    applyProtocolHeaders(protocol, headers, key, useStream);

    // Keep historical names decodable, even if a capability was revoked since that turn.
    const domainNames: string[] = [];
    for (const capability of request.capabilities) domainNames.push(capability.name);
    for (const message of request.messages) for (const call of message.toolCalls ?? []) domainNames.push(call.name);
    const { toWire, fromWire: names } = buildWireMaps(domainNames);

    // Preserve reasoning/thinking replay metadata for assistant steps within the active wake turn.
    // Skip mid-wake user notices injected immediately after a tool result (e.g. drainMessages) so previously
    // sent reasoning/thinking blocks stay byte-identical and do not invalidate cloud KV prefix caches mid-wake.
    let lastUserIndex = -1;
    for (let i = request.messages.length - 1; i >= 0; i--) {
      if (request.messages[i]!.role !== 'user') continue;
      let prev = i - 1;
      while (prev >= 0 && request.messages[prev]!.role === 'user') prev--;
      if (prev >= 0 && request.messages[prev]!.role === 'tool') continue;
      lastUserIndex = i;
      break;
    }

    const body = buildProtocolRequestBody(protocol, config, request, toWire, lastUserIndex, useStream);
    const url = resolveProtocolEndpoint(protocol, config.baseUrl, config.model, useStream);
    const wire = JSON.stringify(body);
    const requestBytes = Buffer.byteLength(wire);
    for (let attempt = 1; ; attempt++) {
      try {
        const { payload, ttftMs } = await this.send(url, headers, wire, protocol, request.signal, key, request.onDelta);
        return {
          ...parseProtocolPayload(protocol, payload, names, attempt, requestBytes, key),
          attempts: attempt,
          requestBytes,
          ...(ttftMs === undefined ? {} : { ttftMs }),
        };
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
  private async send(
    url: URL,
    headers: Headers,
    body: string,
    protocol: ModelProtocol,
    parent?: AbortSignal,
    secret?: string,
    onDelta?: (delta: ModelStreamDelta) => void,
  ): Promise<{ payload: JsonObject; ttftMs?: number }> {
    const started = performance.now();
    let ttftMs: number | undefined;
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const idleMs = Math.min(this.streamIdleTimeoutMs, this.requestTimeoutMs);
    const idle = new AbortController();
    let idleTimer = setTimeout(() => idle.abort(), idleMs);
    const touch = (): void => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => idle.abort(), idleMs);
    };
    const onFirstToken = (): void => {
      if (ttftMs === undefined) ttftMs = Math.max(0, Math.round(performance.now() - started));
    };
    const onBodyChunk = (): void => {
      onFirstToken();
      touch();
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
        try {
          const payload = await readSseResponse(response, protocol, touch, secret, onFirstToken, onDelta);
          return { payload, ttftMs };
        } catch (error) {
          if (error instanceof ResponseTooLarge || error instanceof ModelRequestError) throw error;
          if (error instanceof Error && error.message.startsWith('Model ')) throw error;
          return transport(error);
        }
      }
      let text: string;
      try { text = await responseText(response, onBodyChunk); } catch (error) {
        if (error instanceof ResponseTooLarge) throw error;
        return transport(error);
      }
      const trimmedStart = text.trimStart();
      if (trimmedStart.startsWith('data:') || trimmedStart.startsWith('event:')) {
        return { payload: assembleSseText(text, protocol, secret), ttftMs };
      }
      let payload: unknown;
      try { payload = JSON.parse(text); } catch {
        const detail = summarizeErrorBody(text, secret).slice(0, 300) || '(empty body)';
        throw new Error(`Model returned invalid JSON (HTTP ${response.status}, content-type: ${contentType || 'none'}): ${detail}`);
      }
      if (!isObject(payload)) throw new Error('Model response must be an object');
      assertNoProviderError(payload, secret);
      return { payload, ttftMs };
    } finally {
      clearTimeout(idleTimer);
    }
  }
}

export const MultiProtocolAdapter = OpenAIAdapter;

function assembleSseText(text: string, protocol: ModelProtocol, secret?: string): JsonObject {
  const acc = createProtocolSseAccumulator(protocol, secret);
  let eventName: string | undefined;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!line) { eventName = undefined; continue; }
    if (line.startsWith('event:')) { eventName = line.slice(6).trim(); continue; }
    if (!line.startsWith('data:')) continue;
    if (acc.onData(line.slice(5), eventName)) break;
  }
  return acc.finalize();
}

async function readSseResponse(
  response: Response,
  protocol: ModelProtocol,
  onChunk?: () => void,
  secret?: string,
  onFirstToken?: () => void,
  onDelta?: (delta: ModelStreamDelta) => void,
): Promise<JsonObject> {
  if (!response.body) throw new Error('Model stream ended without data');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const acc = createProtocolSseAccumulator(protocol, secret, onFirstToken, onDelta);
  let size = 0;
  let buffer = '';
  let eventName: string | undefined;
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
        if (!line) { eventName = undefined; continue; }
        if (line.startsWith('event:')) { eventName = line.slice(6).trim(); continue; }
        if (!line.startsWith('data:')) continue;
        if (acc.onData(line.slice(5), eventName)) { done = true; break; }
      }
    }
    buffer += decoder.decode();
    const tail = buffer.replace(/\r$/, '');
    if (!done && tail.startsWith('data:')) acc.onData(tail.slice(5), eventName);
    if (done) await reader.cancel().catch(() => {});
  } finally {
    reader.releaseLock();
  }
  return acc.finalize();
}
