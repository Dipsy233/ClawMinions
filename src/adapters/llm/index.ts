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
  emptyResponseError,
  isObject,
  ModelRequestError,
  NON_RETRYABLE_BODY,
  normalizeModelProtocol,
  parseProtocolPayload,
  redactSecrets,
  resolveProtocolEndpoint,
  retryableStatus,
  SUPPORTED_MODEL_PROTOCOLS,
} from './protocols/index.js';
import {
  ResponseTooLarge, assembleSseText, causeText, readSseResponse, responseText, retryAfterMs, sleep, summarizeErrorBody,
} from './transport.js';
import { RequestConcurrencyQueue } from './request-queue.js';
import {
  ConcurrencyModelAdapter,
  handlesDispatch,
  ProviderCooldownGate,
  type ConcurrencyModelAdapterOptions,
} from './concurrency-adapter.js';

export {
  ConcurrencyModelAdapter,
  ModelRequestError,
  ProviderCooldownGate,
  RequestConcurrencyQueue,
  SUPPORTED_MODEL_PROTOCOLS,
  normalizeModelProtocol,
  redactSecrets,
  resolveProtocolEndpoint,
  type ConcurrencyModelAdapterOptions,
};

export interface OpenAIAdapterOptions {
  /** Global max concurrently in-flight model requests across all minions (FIFO queue). Default 0 (unlimited). */
  maxConcurrent?: number;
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
  /** Optional custom HTTP fetch implementation (e.g. forward proxy transport injected by a plugin). Defaults to global `fetch`. */
  fetch?: typeof globalThis.fetch;
}

function integerOption(value: number | undefined, fallback: number, name: string, minimum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${name} must be an integer >= ${minimum}`);
  return value;
}

function encodeRequest(protocol: ModelProtocol, config: ModelConfig, request: ModelRequest, useStream: boolean) {
  // Keep historical names decodable, even if a capability was revoked since that turn.
  const domainNames: string[] = [];
  for (const capability of request.capabilities) domainNames.push(capability.name);
  for (const message of request.messages) for (const call of message.toolCalls ?? []) domainNames.push(call.name);
  const { toWire, fromWire: names } = buildWireMaps(domainNames);

  // Runner supplies the exact wake boundary. Keep the tool-adjacency heuristic only for legacy callers.
  let lastUserIndex = (request.replayFrom ?? 0) - 1;
  if (request.replayFrom === undefined) {
    for (let i = request.messages.length - 1; i >= 0; i--) {
      if (request.messages[i]!.role !== 'user') continue;
      let prev = i - 1;
      while (prev >= 0 && request.messages[prev]!.role === 'user') prev--;
      if (prev >= 0 && request.messages[prev]!.role === 'tool') continue;
      lastUserIndex = i;
      break;
    }
  }
  const body = buildProtocolRequestBody(protocol, config, request, toWire, lastUserIndex, useStream);
  const wire = JSON.stringify(body);
  return { wire, names, requestBytes: Buffer.byteLength(wire) };
}

/**
 * Dependency-free multi-protocol LLM adapter (`openai-chat`, `openai-responses`, `anthropic-messages`, `google-gemini`).
 * Dispatches per configured model alias so mixed-protocol teams run seamlessly in one session.
 */
export class OpenAIAdapter implements ModelAdapter {
  readonly [handlesDispatch] = true;
  private models: Record<string, ModelConfig>;
  private readonly requestQueue: RequestConcurrencyQueue;
  private maxRetries: number;
  private retryBaseDelayMs: number;
  private maxRetryDelayMs: number;
  private requestTimeoutMs: number;
  private streamIdleTimeoutMs: number;
  private fetchImpl: typeof globalThis.fetch;

  constructor(models: Record<string, ModelConfig>, options: OpenAIAdapterOptions = {}) {
    this.models = Object.fromEntries(Object.entries(models).map(([alias, config]) => [
      alias, { ...config, ...(config.headers ? { headers: { ...config.headers } } : {}) },
    ]));
    this.requestQueue = new RequestConcurrencyQueue(integerOption(options.maxConcurrent, 0, 'maxConcurrent', 0));
    this.maxRetries = integerOption(options.maxRetries, 2, 'maxRetries', 0);
    this.retryBaseDelayMs = integerOption(options.retryBaseDelayMs, 1000, 'retryBaseDelayMs', 1);
    this.maxRetryDelayMs = integerOption(options.maxRetryDelayMs, 30_000, 'maxRetryDelayMs', 1);
    this.requestTimeoutMs = integerOption(options.requestTimeoutMs, 300_000, 'requestTimeoutMs', 1);
    this.streamIdleTimeoutMs = integerOption(options.streamIdleTimeoutMs, 90_000, 'streamIdleTimeoutMs', 1);
    this.fetchImpl = options.fetch ?? globalThis.fetch;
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

  /** Update the global FIFO request concurrency limit (0 = unlimited). Immediately drains queued requests when raised. */
  setMaxConcurrent(limit: number): void {
    this.requestQueue.setLimit(integerOption(limit, 0, 'maxConcurrent', 0));
  }

  /** Replace configured model aliases and optional retry/timeout/concurrency settings (e.g. interactive `/model` switch). */
  setModels(models: Record<string, ModelConfig>, options?: OpenAIAdapterOptions): void {
    this.models = Object.fromEntries(Object.entries(models).map(([alias, config]) => [
      alias, { ...config, ...(config.headers ? { headers: { ...config.headers } } : {}) },
    ]));
    if (options) {
      if (options.maxConcurrent !== undefined) this.setMaxConcurrent(options.maxConcurrent);
      if (options.maxRetries !== undefined) this.maxRetries = integerOption(options.maxRetries, 2, 'maxRetries', 0);
      if (options.retryBaseDelayMs !== undefined) this.retryBaseDelayMs = integerOption(options.retryBaseDelayMs, 1000, 'retryBaseDelayMs', 1);
      if (options.maxRetryDelayMs !== undefined) this.maxRetryDelayMs = integerOption(options.maxRetryDelayMs, 30_000, 'maxRetryDelayMs', 1);
      if (options.requestTimeoutMs !== undefined) this.requestTimeoutMs = integerOption(options.requestTimeoutMs, 300_000, 'requestTimeoutMs', 1);
      if (options.streamIdleTimeoutMs !== undefined) this.streamIdleTimeoutMs = integerOption(options.streamIdleTimeoutMs, 90_000, 'streamIdleTimeoutMs', 1);
      if (options.fetch !== undefined) this.fetchImpl = options.fetch;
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
      // Strip custom thinkingField as well so summary requests never invoke deep thinking.
      if (alias.thinkingField?.trim()) delete options[alias.thinkingField.trim()];
      if (options.generationConfig) {
        const generation = { ...options.generationConfig as JsonObject };
        delete generation.maxOutputTokens;
        delete generation.thinkingConfig;
        options.generationConfig = generation;
      }
      if (normalizeModelProtocol(alias.protocol) === 'anthropic-messages') options.cacheControl = false;
      const maxTokens = Math.min(Math.max(request.summaryTokens, 4096), this.outputReserveTokens(request.model) ?? Infinity);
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

    const url = resolveProtocolEndpoint(protocol, config.baseUrl, config.model, useStream);
    let encoded: ReturnType<typeof encodeRequest> | undefined;
    for (let attempt = 1; ; attempt++) {
      try {
        let wasQueued = false;
        const release = await this.requestQueue.acquire(request.signal, info => {
          wasQueued = true;
          request.onQueued?.(info);
        });
        let sent: { payload: JsonObject; ttftMs?: number };
        try {
          if (wasQueued) request.onAcquired?.();
          request.signal?.throwIfAborted();
          if (!encoded) {
            request.beforeDispatch?.();
            request.signal?.throwIfAborted();
            encoded = encodeRequest(protocol, config, request, useStream);
          }
          sent = await this.send(url, headers, encoded.wire, protocol, request.signal, key, request.onDelta);
        } finally {
          release();
        }
        const { payload, ttftMs } = sent;
        const { names, requestBytes } = encoded;
        return {
          ...parseProtocolPayload(protocol, payload, names, attempt, requestBytes, key),
          attempts: attempt,
          requestBytes,
          ...(ttftMs === undefined ? {} : { ttftMs }),
        };
      } catch (error) {
        // Caller cancellation and non-transient failures (credentials, 4xx, invalid payloads) end immediately.
        if (!encoded || request.signal?.aborted || !(error instanceof ModelRequestError)) throw error;
        const { requestBytes } = encoded;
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
        // Only abort early when the server explicitly requested a wait longer than maxRetryDelayMs;
        // our own exponential backoff is capped at maxRetryDelayMs so all configured retries still run.
        if (error.retryAfterMs !== undefined && Math.round(error.retryAfterMs) > this.maxRetryDelayMs) {
          throw final(`${error.message}; server asked to wait ${Math.ceil(error.retryAfterMs / 1000)}s, above maxRetryDelayMs`);
        }
        const delayMs = error.retryAfterMs !== undefined
          ? Math.max(0, Math.round(error.retryAfterMs))
          : Math.min(Math.round(backoff), this.maxRetryDelayMs);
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
      try { response = await this.fetchImpl(url, { method: 'POST', headers, body, signal }); } catch (error) { return transport(error); }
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
      if (!trimmedStart) throw emptyResponseError(1);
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
