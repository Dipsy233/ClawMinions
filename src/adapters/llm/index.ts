import { createHash } from 'node:crypto';
import type {
  ChatMessage, JsonObject, ModelAdapter, ModelConfig, ModelRequest, ModelResponse, ToolCall, Usage,
} from '../../core/types/index.js';

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Chat Completions function names cannot contain dots (our capability names can). */
function wireName(name: string): string {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(name)
    ? name
    : `claw_${createHash('sha256').update(name).digest('hex').slice(0, 56)}`;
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

async function responseText(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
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

function parseUsage(value: unknown): Usage {
  if (value === undefined || value === null) return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  if (!isObject(value)) throw new Error('Invalid model usage object');
  const inputTokens = tokenCount(value.prompt_tokens, 'prompt_tokens');
  const outputTokens = tokenCount(value.completion_tokens, 'completion_tokens');
  return {
    inputTokens,
    outputTokens,
    totalTokens: value.total_tokens === undefined ? inputTokens + outputTokens : tokenCount(value.total_tokens, 'total_tokens'),
  };
}

function toWireMessage(message: ChatMessage): JsonObject {
  const result: JsonObject = { role: message.role, content: message.content };
  if (message.toolCalls?.length) {
    result.tool_calls = message.toolCalls.map(call => ({
      id: call.id, type: 'function', function: { name: wireName(call.name), arguments: call.arguments },
    }));
  }
  if (message.toolCallId !== undefined) result.tool_call_id = message.toolCallId;
  return result;
}

/** Request-boundary failure with retry classification. Other adapter errors are never retried. */
export class ModelRequestError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly retryable: boolean,
    readonly attempts = 1,
    readonly retryAfterMs?: number,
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
}

// Account/quota exhaustion is not transient even when sent as HTTP 429.
const NON_RETRYABLE_BODY = /insufficient_quota|quota.?exceeded|out of budget|billing|usage.?limit.?(?:reached|exceeded)|account.?(?:suspended|deactivated)/i;
const TRANSIENT_BODY = /overloaded|server.?busy|at capacity|rate.?limit|too many requests|temporarily.?unavailable|service.?unavailable|internal.?(?:server.?)?error|upstream|timed? ?out|try again/i;

function retryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || (status >= 500 && status <= 599);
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
/** Dependency-free non-streaming adapter for configured OpenAI-compatible endpoints. */
export class OpenAIAdapter implements ModelAdapter {
  private readonly models: Record<string, ModelConfig>;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly requestTimeoutMs: number;

  constructor(models: Record<string, ModelConfig>, options: OpenAIAdapterOptions = {}) {
    this.models = Object.fromEntries(Object.entries(models).map(([alias, config]) => [
      alias, { ...config, ...(config.headers ? { headers: { ...config.headers } } : {}) },
    ]));
    this.maxRetries = integerOption(options.maxRetries, 2, 'maxRetries', 0);
    this.retryBaseDelayMs = integerOption(options.retryBaseDelayMs, 1000, 'retryBaseDelayMs', 1);
    this.maxRetryDelayMs = integerOption(options.maxRetryDelayMs, 30_000, 'maxRetryDelayMs', 1);
    this.requestTimeoutMs = integerOption(options.requestTimeoutMs, 300_000, 'requestTimeoutMs', 1);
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
    const names = new Map<string, string>();
    const register = (name: string): void => {
      const wire = wireName(name);
      if (names.has(wire) && names.get(wire) !== name) throw new Error(`Capability wire-name collision for ${name}`);
      names.set(wire, name);
    };
    for (const capability of request.capabilities) register(capability.name);
    for (const message of request.messages) for (const call of message.toolCalls ?? []) register(call.name);
    const body: JsonObject = { model: config.model, messages: request.messages.map(toWireMessage), stream: false };
    if (request.capabilities.length) {
      body.tools = request.capabilities.map(capability => ({
        type: 'function', function: {
          name: wireName(capability.name), description: capability.description, parameters: capability.parameters,
        },
      }));
      body.tool_choice = 'auto';
    }
    const url = endpoint(config.baseUrl);
    const wire = JSON.stringify(body);
    const requestBytes = Buffer.byteLength(wire);
    for (let attempt = 1; ; attempt++) {
      try {
        const payload = await this.send(url, headers, wire, request.signal);
        return { ...parseResponse(payload, names), attempts: attempt, requestBytes };
      } catch (error) {
        // Caller cancellation and non-transient failures (credentials, 4xx, invalid payloads) end immediately.
        if (request.signal?.aborted || !(error instanceof ModelRequestError)) throw error;
        const final = (message: string): ModelRequestError =>
          new ModelRequestError(`${message} [${attempt} attempt${attempt === 1 ? '' : 's'}]`, error.status, error.retryable, attempt);
        if (!error.retryable || attempt > this.maxRetries) throw final(error.message);
        const backoff = this.retryBaseDelayMs * 2 ** (attempt - 1) * (1 - Math.random() * 0.25);
        const delayMs = Math.round(error.retryAfterMs ?? backoff);
        // A long server-requested wait is refused rather than shortened (it would likely fail again).
        if (delayMs > this.maxRetryDelayMs) {
          throw final(`${error.message}; server asked to wait ${Math.ceil(delayMs / 1000)}s, above maxRetryDelayMs`);
        }
        request.onRetry?.({ attempt, maxRetries: this.maxRetries, delayMs, error: error.message.slice(0, 500), ...(error.status === undefined ? {} : { status: error.status }) });
        await sleep(delayMs, request.signal);
      }
    }
  }

  /** One HTTP attempt. Transport, timeout and transient-status failures become retryable ModelRequestErrors. */
  private async send(url: URL, headers: Headers, body: string, parent?: AbortSignal): Promise<JsonObject> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
    const transport = (error: unknown): never => {
      if (parent?.aborted) throw error;
      if (timeout.aborted) throw new ModelRequestError(`Model request timed out after ${this.requestTimeoutMs} ms`, undefined, true);
      throw new ModelRequestError(`Model transport error: ${causeText(error)}`, undefined, true);
    };
    let response: Response;
    try { response = await fetch(url, { method: 'POST', headers, body, signal }); } catch (error) { return transport(error); }
    let text: string;
    try { text = await responseText(response); } catch (error) {
      if (error instanceof ResponseTooLarge) throw error;
      return transport(error);
    }
    if (!response.ok) {
      const hint = response.headers.get('x-should-retry');
      const retryable = hint === 'true' || (hint !== 'false' && retryableStatus(response.status) && !NON_RETRYABLE_BODY.test(text));
      throw new ModelRequestError(`Model HTTP ${response.status} ${response.statusText}: ${text.slice(0, 2000)}`, response.status, retryable, 1, retryAfterMs(response.headers));
    }
    let payload: unknown;
    try { payload = JSON.parse(text); } catch { throw new Error('Model returned invalid JSON'); }
    if (!isObject(payload)) throw new Error('Model response must be an object');
    if (payload.error !== undefined) {
      // Some gateways report upstream failures as HTTP 200 with an error object.
      const detail = JSON.stringify(payload.error).slice(0, 2000);
      const code = isObject(payload.error) ? Number(payload.error.code) : Number.NaN;
      const status = Number.isInteger(code) ? code : undefined;
      const retryable = !NON_RETRYABLE_BODY.test(detail) && ((status !== undefined && retryableStatus(status)) || TRANSIENT_BODY.test(detail));
      throw new ModelRequestError(`Model provider error: ${detail}`, status, retryable);
    }
    return payload;
  }
}

function parseResponse(payload: JsonObject, names: Map<string, string>): ModelResponse {
  if (!Array.isArray(payload.choices) || !isObject(payload.choices[0])) throw new Error('Model response has no choices[0]');
  const choice = payload.choices[0];
  if (choice.finish_reason === 'length') throw new Error('Model output truncated (finish_reason=length); increase provider output limit or reduce context');
  if (choice.finish_reason === 'content_filter') throw new Error('Model output blocked by provider content filter');
  const message = choice.message;
  if (!isObject(message) || message.role !== 'assistant') throw new Error('Model choice must contain an assistant message');
  if (message.content !== null && message.content !== undefined && typeof message.content !== 'string') {
    throw new Error('Model assistant content must be a string or null');
  }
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
  const content = typeof message.content === 'string' ? message.content : null;
  if (content === null && !toolCalls.length) throw new Error('Model response has neither assistant content nor tool calls');
  return {
    message: { role: 'assistant', content, ...(toolCalls.length ? { toolCalls } : {}) },
    usage: parseUsage(payload.usage),
  };
}
