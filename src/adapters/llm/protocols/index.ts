import type {
  ChatContentPart, ChatMessage, JsonObject, ModelConfig, ModelProtocol, ModelRequest, ModelResponse, ModelStreamDelta,
} from '../../../core/types/index.js';
import type { ProtocolSseAccumulator } from './shared.js';
export { normalizeModelProtocol, SUPPORTED_MODEL_PROTOCOLS } from '../model-protocol.js';
export {
  ModelRequestError, NON_RETRYABLE_BODY, applyProtocolHeaders, assertNoProviderError, buildWireMaps,
  classifyHttpErrorKind, emptyResponseError, isObject, redactSecrets, resolveProtocolEndpoint, retryableStatus,
  type ProtocolSseAccumulator,
} from './shared.js';
import { buildOpenAIResponsesBody, createResponsesSseAccumulator, parseOpenAIResponsesPayload } from './responses.js';
import { anthropicOutputLimit, ANTHROPIC_MAX_BASE64_BYTES, buildAnthropicMessagesBody, createAnthropicSseAccumulator, parseAnthropicPayload } from './anthropic.js';
export { anthropicOutputLimit, ANTHROPIC_MAX_BASE64_BYTES };
import { buildGoogleGeminiBody, createGeminiSseAccumulator, parseGoogleGeminiPayload } from './gemini.js';
import { buildOpenAIChatBody, createOpenAIChatSseAccumulator, parseOpenAIChatPayload } from './openai-chat.js';

// ============================================================================
// Unified Protocol Codec Dispatch
// ============================================================================

export function buildProtocolRequestBody(
  protocol: ModelProtocol,
  config: ModelConfig,
  request: ModelRequest,
  toWire: Map<string, string>,
  lastUserIndex: number,
  useStream: boolean,
): JsonObject {
  // Keep history untouched. Empty assistant turns cannot be sent as whitespace prefills;
  // if the last image was folded or unavailable, the structured text (not the fallback
  // summary) contains the replacement notice. Keep the replay cutoff in projected coordinates.
  const messages: ChatMessage[] = [];
  let cutoff = -1;
  for (const [index, message] of request.messages.entries()) {
    if (message.role === 'tool' && message.contentParts?.length && message.contentParts.every(p => p.type === 'text')) {
      const { contentParts, ...tool } = message;
      messages.push({ ...tool, content: contentParts.map(p => p.text).join('\n') || tool.content });
    } else if (message.role !== 'assistant' || message.toolCalls?.length || message.content?.trim() || message.contentParts?.length) {
      messages.push(message);
    }
    if (index <= lastUserIndex) cutoff = messages.length - 1;
  }
  request = { ...request, messages };
  lastUserIndex = cutoff;
  const isSummary = request.summaryTokens !== undefined;
  const effectiveThinking = !isSummary && config.thinkingLevel !== undefined && config.thinkingLevel.trim().toLowerCase() !== 'none'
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
