import type {
  ChatContentPart, ChatMessage, JsonObject, ModelConfig, ModelProtocol, ModelRequest, ModelResponse, ModelStreamDelta,
} from '../../../core/types/index.js';
import type { ProtocolSseAccumulator } from './shared.js';
export { normalizeModelProtocol, SUPPORTED_MODEL_PROTOCOLS } from '../model-protocol.js';
export {
  ModelRequestError, NON_RETRYABLE_BODY, applyProtocolHeaders, assertNoProviderError, buildWireMaps,
  classifyHttpErrorKind, isObject, redactSecrets, resolveProtocolEndpoint, retryableStatus,
  type ProtocolSseAccumulator,
} from './shared.js';
import { buildOpenAIResponsesBody, createResponsesSseAccumulator, parseOpenAIResponsesPayload } from './responses.js';
import { anthropicOutputLimit, buildAnthropicMessagesBody, createAnthropicSseAccumulator, parseAnthropicPayload } from './anthropic.js';
export { anthropicOutputLimit };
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
  // Keep canonical multimodal tool results paired in history, but project media into a user
  // message after the complete tool batch for provider compatibility. Preserve the original
  // user boundary so signed reasoning from the tool turn remains eligible for replay.
  if (request.messages.some(message => message.role === 'tool' && message.contentParts?.length)) {
    const messages: ChatMessage[] = [];
    let parts: ChatContentPart[] = [];
    let projectedLastUser = -1;
    for (let i = 0; i < request.messages.length; i++) {
      const message = request.messages[i]!;
      if (i === lastUserIndex) projectedLastUser = messages.length;
      if (message.role === 'tool' && message.contentParts?.length) {
        const { contentParts, ...textResult } = message;
        messages.push(textResult);
        parts.push({ type: 'text', text: `Tool result ${message.toolCallId ?? ''}: ${message.content ?? ''}` }, ...contentParts);
      } else {
        messages.push(message);
      }
      if (parts.length && request.messages[i + 1]?.role !== 'tool') {
        messages.push({ role: 'user', content: '[Tool result media]', contentParts: parts });
        parts = [];
      }
    }
    request = { ...request, messages };
    lastUserIndex = projectedLastUser;
  }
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
