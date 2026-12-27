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
  parseAnthropicUsage,
  parseDataUrl,
  safeParseArgsObject,
  ProtocolSseAccumulator,
} from './shared.js';
// ============================================================================
// 2. Anthropic Messages (`/v1/messages`)
// ============================================================================

export const ANTHROPIC_MAX_BASE64_BYTES = Math.floor(4.5 * 1024 * 1024);

function serializeAnthropicPart(part: ChatContentPart): JsonObject | undefined {
  if (part.type === 'text') {
    return part.text ? { type: 'text', text: part.text } : undefined;
  }
  if (part.type === 'image_ref') {
    return { type: 'text', text: `[Unresolved image reference: ${part.ref.uri}]` };
  }
  const parsed = parseDataUrl(part.image_url.url);
  if (parsed) {
    if (parsed.data.length > ANTHROPIC_MAX_BASE64_BYTES) {
      throw new ModelRequestError(
        `Anthropic image base64 payload (${parsed.data.length} bytes) exceeds the safe ${ANTHROPIC_MAX_BASE64_BYTES}-byte ceiling (~5 MiB wire limit). Resize or compress the image before reading it.`,
        400,
        false,
        1,
        undefined,
        undefined,
        undefined,
        'image_too_large',
        'upstream',
      );
    }
    return {
      type: 'image',
      source: { type: 'base64', media_type: parsed.mimeType, data: parsed.data },
    };
  }
  return {
    type: 'image',
    source: { type: 'url', url: part.image_url.url },
  };
}

export function sanitizeAnthropicToolId(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return cleaned || 'toolu_call';
}

export function mapAnthropicThinking(level: string): JsonObject {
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

export function buildAnthropicMessagesBody(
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
      const prevLast = prev.content[prev.content.length - 1];
      const nextFirst = blocks[0];
      if (role === 'user' && prevLast?.type === 'text' && nextFirst?.type === 'text') {
        prevLast.text += `\n\n${nextFirst.text}`;
        blocks.shift();
      }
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
          const serialized = serializeAnthropicPart(part);
          if (serialized) blocks.push(serialized);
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
      if (msg.content?.trim()) {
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
      appendMessage('assistant', blocks);
      continue;
    }
    if (msg.role === 'tool') {
      const isError = isObject(msg.providerData) && msg.providerData.isError === true;
      let toolContent: string | JsonObject[] = msg.content ?? '';
      if (!isError && msg.contentParts?.length && msg.contentParts.some(p => p.type !== 'text')) {
        const blocks: JsonObject[] = [];
        for (const part of msg.contentParts) {
          const serialized = serializeAnthropicPart(part);
          if (serialized) blocks.push(serialized);
        }
        if (blocks.length) toolContent = blocks;
      }
      appendMessage('user', [{
        type: 'tool_result',
        tool_use_id: sanitizeAnthropicToolId(msg.toolCallId ?? 'toolu_call'),
        ...(isError ? { is_error: true } : {}),
        content: toolContent,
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

export function parseAnthropicPayload(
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
  assertCompleted('stop_reason', payload.stop_reason, ['end_turn', 'tool_use', 'stop_sequence', 'pause_turn'], () => parseAnthropicUsage(payload.usage));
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
  if (!toolCalls.length) assertCompleted('stop_reason', payload.stop_reason, ['end_turn', 'stop_sequence', 'pause_turn'], () => usage);
  const reasoningContent = thinkingTexts.join('') || undefined;
  return {
    ...(payload.stop_reason === 'pause_turn' ? { continuation: true } : {}),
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

export interface AnthropicBlockSlot {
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

export function createAnthropicSseAccumulator(
  secret?: string,
  onFirstToken?: () => void,
  onDelta?: (delta: ModelStreamDelta) => void,
): ProtocolSseAccumulator {
  let chunks = 0;
  let ended = false;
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
        if (cb.type === 'tool_use' && typeof cb.name === 'string' && cb.name) {
          markToken(); onDelta?.({ kind: 'tool', text: cb.name });
        }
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
        else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') { if (delta.partial_json) { markToken(); onDelta?.({ kind: 'tool', text: delta.partial_json }); } slot.partialJson += delta.partial_json; }
        blocks.set(idx, slot);
      } else if (type === 'message_delta') {
        if (isObject(chunk.delta) && typeof chunk.delta.stop_reason === 'string') {
          stopReason = chunk.delta.stop_reason;
        }
        mergeUsage(chunk.usage);
      } else if (type === 'message_stop') {
        ended = true;
        return true;
      }
      return false;
    },
    finalize(): JsonObject {
      if (chunks === 0) throw emptyResponseError(1);
      if (!ended) throw new ModelRequestError('Model stream ended before message_stop', undefined, true, 1, undefined, undefined, undefined, undefined, 'connection');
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

