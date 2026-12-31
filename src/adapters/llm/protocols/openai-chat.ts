import type {
  CapabilityDefinition, ChatContentPart, ChatMessage, JsonObject, ModelConfig, ModelRequest, ModelResponse, ModelStreamDelta, ToolCall, Usage,
} from '../../../core/types/index.js';
import {
  isObject,
  preferredWireName,
  ModelRequestError,
  assertCompleted,
  emptyResponseError,
  assertNoProviderError,
  parseOpenAIChatUsage,
  splitMediaToolText,
  ProtocolSseAccumulator,
} from './shared.js';
// ============================================================================
// 4. OpenAI Chat Completions (`/chat/completions`) & Unified Dispatch
// ============================================================================

export function serializeChatContentParts(parts: ChatContentPart[]): JsonObject[] {
  return parts.map(part => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    if (part.type === 'image_ref') return { type: 'text', text: `[Unresolved image reference: ${part.ref.uri}]` };
    return {
      type: 'image_url',
      image_url: { url: part.image_url.url, ...(part.image_url.detail ? { detail: part.image_url.detail } : {}) },
    };
  });
}

function projectOpenAIChatToolMedia(messages: ChatMessage[], lastUserIndex: number): { messages: ChatMessage[]; lastUserIndex: number } {
  if (!messages.some(message => message.role === 'tool' && message.contentParts?.length)) {
    return { messages, lastUserIndex };
  }
  const projected: ChatMessage[] = [];
  let parts: ChatContentPart[] = [];
  let projectedLastUser = -1;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (i === lastUserIndex) projectedLastUser = projected.length;
    if (message.role === 'tool' && message.contentParts?.length) {
      const { contentParts, ...textResult } = message;
      projected.push({ ...textResult, content: splitMediaToolText(message) });
      parts.push({ type: 'text', text: `Tool result ${message.toolCallId ?? ''}:` }, ...contentParts);
    } else {
      projected.push(message);
    }
    if (parts.length && messages[i + 1]?.role !== 'tool') {
      projected.push({ role: 'user', content: '[Tool result media]', contentParts: parts });
      parts = [];
    }
  }
  return { messages: projected, lastUserIndex: projectedLastUser };
}

export function toOpenAIChatWireMessage(message: ChatMessage, includeReasoning: boolean, toWire: Map<string, string>): JsonObject {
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

export function isOfficialOpenAIBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl) return true;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'api.openai.com' || host.endsWith('.openai.azure.com');
  } catch {
    return false;
  }
}

export function buildOpenAIChatBody(
  config: ModelConfig,
  request: ModelRequest,
  toWire: Map<string, string>,
  lastUserIndex: number,
  useStream: boolean,
  effectiveThinking?: string,
): JsonObject {
  const projected = projectOpenAIChatToolMedia(request.messages, lastUserIndex);
  const body: JsonObject = {
    ...(isObject(config.requestOptions) ? config.requestOptions : {}),
    model: config.model,
    messages: projected.messages.map((message, index) => toOpenAIChatWireMessage(message, index > projected.lastUserIndex, toWire)),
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

export function extractAssistantText(raw: unknown): string | null {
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

export function createOpenAIChatSseAccumulator(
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
  let ended = false;
  let sawToken = false;
  const markToken = (): void => { if (!sawToken) { sawToken = true; onFirstToken?.(); } };

  return {
    onData(data: string): boolean {
      const trimmed = data.trim();
      if (!trimmed) return false;
      if (trimmed === '[DONE]') { ended = true; return true; }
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
            if (typeof tc.function.name === 'string') { if (tc.function.name) { markToken(); onDelta?.({ kind: 'tool', text: tc.function.name }); } slot.function.name += tc.function.name; }
            if (typeof tc.function.arguments === 'string') { if (tc.function.arguments) { markToken(); onDelta?.({ kind: 'tool', text: tc.function.arguments }); } slot.function.arguments += tc.function.arguments; }
          }
          toolCalls.set(idx, slot);
        }
      }
      return false;
    },
    finalize(): JsonObject {
      if (chunks === 0) throw emptyResponseError(1);
      if (!ended && !finishReason) throw new ModelRequestError('Model stream ended before completion', undefined, true, 1, undefined, undefined, undefined, undefined, 'connection');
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

export function parseOpenAIChatPayload(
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
  assertCompleted('finish_reason', choice.finish_reason, ['stop', 'tool_calls', 'function_call'], () => parseOpenAIChatUsage(payload.usage));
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
  if (!toolCalls.length) assertCompleted('finish_reason', choice.finish_reason, ['stop'], () => usage);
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
