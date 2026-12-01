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
        throw new Error(`Model response exceeds ${MAX_RESPONSE_BYTES} byte limit`);
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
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

/** Dependency-free non-streaming adapter for configured OpenAI-compatible endpoints. */
export class OpenAIAdapter implements ModelAdapter {
  private readonly models: Record<string, ModelConfig>;

  constructor(models: Record<string, ModelConfig>) {
    this.models = Object.fromEntries(Object.entries(models).map(([alias, config]) => [
      alias, { ...config, ...(config.headers ? { headers: { ...config.headers } } : {}) },
    ]));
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
    const response = await fetch(endpoint(config.baseUrl), {
      method: 'POST', headers, body: JSON.stringify(body), signal: request.signal,
    });
    const text = await responseText(response);
    if (!response.ok) throw new Error(`Model HTTP ${response.status} ${response.statusText}: ${text.slice(0, 2000)}`);
    let payload: unknown;
    try { payload = JSON.parse(text); } catch { throw new Error('Model returned invalid JSON'); }
    if (!isObject(payload)) throw new Error('Model response must be an object');
    if (payload.error !== undefined) throw new Error(`Model provider error: ${JSON.stringify(payload.error).slice(0, 2000)}`);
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
}
