import type {
  CapabilityDefinition, ChatContentPart, ChatMessage, JsonObject, ModelConfig, ModelProtocol, ModelRequest, ModelResponse, ModelStreamDelta, ToolCall, Usage,
} from '../../../core/types/index.js';
import {
  isObject,
  preferredWireName,
  ModelRequestError,
  assertCompleted,
  emptyResponseError,
  assertNoProviderError,
  parseOpenAIResponsesUsage,
  ProtocolSseAccumulator,
} from './shared.js';
// ============================================================================
// 1. OpenAI Responses (`/responses`)
// ============================================================================

function serializeResponsesContentParts(parts: ChatContentPart[]): JsonObject[] {
  return parts.map(part => {
    if (part.type === 'text') return { type: 'input_text', text: part.text };
    if (part.type === 'image_ref') return { type: 'input_text', text: `[Unresolved image reference: ${part.ref.uri}]` };
    return {
      type: 'input_image',
      image_url: part.image_url.url,
      ...(part.image_url.detail ? { detail: part.image_url.detail } : {}),
    };
  });
}

export function buildOpenAIResponsesBody(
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
          content: serializeResponsesContentParts(msg.contentParts),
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
      const hasMedia = msg.contentParts?.some(p => p.type === 'image_url' || p.type === 'image_ref');
      input.push({
        type: 'function_call_output',
        call_id: msg.toolCallId ?? '',
        output: hasMedia && msg.contentParts?.length
          ? serializeResponsesContentParts(msg.contentParts)
          : (msg.content ?? ''),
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

export function extractResponsesReasoningText(item: JsonObject): string {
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

export function parseOpenAIResponsesPayload(
  payload: JsonObject,
  names: Map<string, string>,
  attempts: number,
  requestBytes?: number,
  secret?: string,
): ModelResponse {
  assertNoProviderError(payload, secret);
  const details = isObject(payload.incomplete_details) ? payload.incomplete_details : undefined;
  const status = payload.status === undefined && details?.reason ? 'incomplete' : payload.status;
  if (status === 'incomplete') {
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
  const readUsage = () => parseOpenAIResponsesUsage(payload.usage);
  assertCompleted('status', status, ['completed'], readUsage);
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
    assertCompleted('output.status', rawItem.status, ['completed'], readUsage);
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
  const usage = readUsage();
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

export interface ResponsesSseState {
  chunks: number;
  text: string;
  hasText: boolean;
  reasoning: string;
  reasoningItems: Map<number, JsonObject>;
  calls: Map<number, { callId: string; itemId: string; name: string; arguments: string; completed?: boolean }>;
  indexByItemId: Map<string, number>;
  usage: unknown;
  completedResponse?: JsonObject;
  invalidItemStatus?: unknown;
}

export function createResponsesSseAccumulator(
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
      // Native Responses errors carry code/message directly; gateways may nest them under error.
      const errorFrame = type === 'error' || eventName === 'error';
      assertNoProviderError(errorFrame ? { error: chunk.error ?? chunk } : chunk, secret);
      state.chunks++;
      if (type === 'response.failed' || type === 'response.cancelled' || type === 'response.canceled') {
        const response = isObject(chunk.response) ? chunk.response : {};
        assertNoProviderError(response, secret);
        throw new ModelRequestError(`Model stream ${type}`, undefined, false, 1, undefined,
          parseOpenAIResponsesUsage(response.usage ?? state.usage), undefined, 'incomplete', 'upstream');
      }
      if ((type === 'response.created' || type === 'response.in_progress') && isObject(chunk.response) && chunk.response.usage !== undefined) {
        state.usage = chunk.response.usage;
      } else if (type === 'response.output_item.added' && isObject(chunk.item)) {
        const idx = resolveIndex(chunk);
        const item = chunk.item;
        if (typeof item.id === 'string' && item.id) state.indexByItemId.set(item.id, idx);
        if (item.type === 'function_call') {
          if (typeof item.name === 'string' && item.name) { markToken(); onDelta?.({ kind: 'tool', text: item.name }); }
          if (typeof item.arguments === 'string' && item.arguments) { markToken(); onDelta?.({ kind: 'tool', text: item.arguments }); }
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
        if (chunk.delta) { markToken(); onDelta?.({ kind: 'tool', text: chunk.delta }); }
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
        if (item.status !== undefined && item.status !== 'completed') state.invalidItemStatus = item.status;
        if (item.type === 'function_call') {
          const prev = state.calls.get(idx);
          state.calls.set(idx, {
            callId: typeof item.call_id === 'string' && item.call_id ? item.call_id : (prev?.callId || (typeof item.id === 'string' ? item.id : '')),
            itemId: typeof item.id === 'string' ? item.id : (prev?.itemId ?? ''),
            name: typeof item.name === 'string' && item.name ? item.name : (prev?.name ?? ''),
            arguments: typeof item.arguments === 'string' && item.arguments ? item.arguments : (prev?.arguments || '{}'),
            completed: true,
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
      } else if (type === 'response.incomplete' || ((type === 'response.completed' || type === 'response.done') && isObject(chunk.response))) {
        const response = isObject(chunk.response) ? chunk.response : {};
        state.completedResponse = type === 'response.incomplete' ? { ...response, status: 'incomplete' } : response;
        if (response.usage !== undefined) state.usage = response.usage;
        return true;
      }
      return false;
    },
    finalize(): JsonObject {
      if (state.chunks === 0) throw emptyResponseError(1);
      if (!state.completedResponse) throw new ModelRequestError('Model stream ended before response completion', undefined, true, 1, undefined, undefined, undefined, undefined, 'connection');
      // Let response-level incomplete_details (especially max_output_tokens) take precedence.
      if (state.completedResponse.status !== undefined && state.completedResponse.status !== 'completed') {
        return { ...state.completedResponse, usage: state.usage };
      }
      assertCompleted('output.status', state.invalidItemStatus, ['completed'], () => parseOpenAIResponsesUsage(state.usage));
      if (Array.isArray(state.completedResponse.output) && state.completedResponse.output.length > 0) {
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
          // Deltas and output_item.added alone do not confirm a complete call.
          status: tc.completed ? 'completed' : 'in_progress',
        });
      }
      return {
        ...state.completedResponse,
        output,
        ...(state.usage !== undefined ? { usage: state.usage } : {}),
      };
    },
  };
}

