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
  parseGeminiUsage,
  parseDataUrl,
  safeParseArgsObject,
  ProtocolSseAccumulator,
} from './shared.js';
// ============================================================================
// 3. Google Gemini (`generateContent` / `streamGenerateContent?alt=sse`)
// ============================================================================

export function sanitizeGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);
  if (!isObject(schema)) return schema;
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$schema' || k === 'additionalProperties') continue;
    out[k] = sanitizeGeminiSchema(v);
  }
  return out;
}

export function usesGeminiThinkingLevel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  const majorMatch = id.match(/gemini(?:-live)?-(\d+)/);
  const major = majorMatch ? Number.parseInt(majorMatch[1]!, 10) : 0;
  return /gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id)
    || major >= 3
    || id === 'gemini-flash-latest'
    || id === 'gemini-flash-lite-latest'
    || /gemma-?4/.test(id);
}

export function requiresGeminiToolCallId(modelId: string): boolean {
  const id = modelId.toLowerCase();
  const majorMatch = id.match(/gemini(?:-live)?-(\d+)/);
  const major = majorMatch ? Number.parseInt(majorMatch[1]!, 10) : 0;
  return major >= 3 || id.startsWith('claude-') || id.startsWith('gpt-oss-');
}

export function mapGeminiThinkingConfig(modelId: string, level: string): JsonObject {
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

function isValidGeminiFileUri(url: string): boolean {
  return /^(?:https?:|gs:)\/\//i.test(url.trim());
}

function serializeGeminiPart(part: ChatContentPart): JsonObject | undefined {
  if (part.type === 'text') {
    return part.text ? { text: part.text } : undefined;
  }
  if (part.type === 'image_ref') {
    return { text: `[Unresolved image reference: ${part.ref.uri}]` };
  }
  const url = part.image_url.url;
  const parsed = parseDataUrl(url);
  if (parsed) {
    return { inlineData: { mimeType: parsed.mimeType, data: parsed.data } };
  }
  if (isValidGeminiFileUri(url)) {
    return { fileData: { fileUri: url } };
  }
  return { text: `[Unsupported Gemini image URI: ${url.slice(0, 120)}]` };
}

export function buildGoogleGeminiBody(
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

  const appendTurn = (role: 'user' | 'model', parts: JsonObject[], options?: { functionTurn?: boolean }): void => {
    if (!parts.length) return;
    const isFunctionTurn = options?.functionTurn === true;
    const prev = contents[contents.length - 1];
    const prevHasFunctionResponse = Boolean(prev && prev.role === 'user' && prev.parts.some(p => p.functionResponse !== undefined));
    if (prev && prev.role === role && (isFunctionTurn === prevHasFunctionResponse || role === 'model')) {
      const prevLast = prev.parts[prev.parts.length - 1];
      const nextFirst = parts[0];
      if (role === 'user' && !isFunctionTurn && typeof prevLast?.text === 'string' && typeof nextFirst?.text === 'string') {
        prev.parts.push({ text: '\n\n' });
      }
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
          const serialized = serializeGeminiPart(part);
          if (serialized) parts.push(serialized);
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
          ...(i > lastUserIndex && call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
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
      }], { functionTurn: true });
      if (request.messages[i + 1]?.role !== 'tool') {
        let batchStart = i;
        while (batchStart > 0 && request.messages[batchStart - 1]?.role === 'tool') batchStart--;
        const mediaBatch: JsonObject[] = [];
        for (let k = batchStart; k <= i; k++) {
          const tm = request.messages[k]!;
          if (!tm.contentParts?.some(p => p.type !== 'text')) continue;
          mediaBatch.push({ text: `Tool result ${tm.toolCallId ?? ''}:` });
          for (const part of tm.contentParts) {
            const serialized = serializeGeminiPart(part);
            if (serialized) mediaBatch.push(serialized);
          }
        }
        if (mediaBatch.length) {
          contents.push({ role: 'user', parts: mediaBatch });
        }
      }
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

export const GEMINI_BLOCK_REASONS = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII']);

export function parseGoogleGeminiPayload(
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

  assertCompleted('finishReason', candidate.finishReason, ['STOP'], () => parseGeminiUsage(payload.usageMetadata));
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

export function createGeminiSseAccumulator(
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
                const call = part.functionCall;
                onDelta?.({ kind: 'tool', text: `${typeof call.name === 'string' ? call.name : ''}${JSON.stringify(call.args ?? {})}` });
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
      if (!finishReason && !(isObject(promptFeedback) && typeof promptFeedback.blockReason === 'string' && promptFeedback.blockReason)) {
        throw new ModelRequestError('Model stream ended before finishReason', undefined, true, 1, undefined, undefined, undefined, undefined, 'connection');
      }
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

