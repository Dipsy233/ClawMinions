import type {
  ChatContentPart, ChatMessage, JsonObject, ModelConfig, ModelRequest, ModelResponse, ModelStreamDelta,
} from '../../../core/types/index.js';
import type { ProtocolSseAccumulator } from './shared.js';
import type { ModelProtocol } from '../../../shared/model-protocol.js';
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

function nativeOutputLimit(protocol: ModelProtocol, options: JsonObject = {}): number | undefined {
  const generation = options.generationConfig as JsonObject | undefined;
  const limit = protocol === 'google-gemini' ? generation?.maxOutputTokens
    : protocol === 'openai-responses' ? options.max_output_tokens
    : protocol === 'openai-chat' ? options.max_completion_tokens ?? options.max_tokens
    : options.max_tokens;
  return typeof limit === 'number' ? limit : undefined;
}

/** Ordinary requests may reserve extra output for Anthropic thinking. */
export function protocolOutputLimit(protocol: ModelProtocol, config: ModelConfig): number | undefined {
  return protocol === 'anthropic-messages' ? anthropicOutputLimit(config)
    : nativeOutputLimit(protocol, config.requestOptions) ?? config.maxTokens;
}

function summaryConfig(protocol: ModelProtocol, config: ModelConfig, summaryTokens: number): ModelConfig {
  const options = { ...config.requestOptions };
  // The planner already reserved this budget in the context window. Only clamp down.
  const maxTokens = Math.min(summaryTokens, config.maxTokens ?? Infinity, nativeOutputLimit(protocol, options) ?? Infinity);
  const thinkingField = config.thinkingField?.trim();
  for (const field of ['max_tokens', 'max_output_tokens', 'max_completion_tokens', 'tool_choice', 'tools', 'thinking', 'reasoning', 'reasoning_effort', 'response_format']) delete options[field];
  if (thinkingField) delete options[thinkingField];
  if (options.generationConfig) {
    const generation = { ...options.generationConfig as JsonObject };
    delete generation.maxOutputTokens;
    delete generation.thinkingConfig;
    if (thinkingField) delete generation[thinkingField];
    options.generationConfig = generation;
  }
  if (protocol === 'anthropic-messages') options.cacheControl = false;
  if (protocol === 'openai-chat' && config.requestOptions?.max_completion_tokens !== undefined) options.max_completion_tokens = maxTokens;
  return { ...config, maxTokens, thinkingLevel: 'none', requestOptions: options };
}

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
  if (request.summaryTokens !== undefined) {
    config = summaryConfig(protocol, config, request.summaryTokens);
    request = { ...request, messages, capabilities: [] };
  } else {
    request = { ...request, messages };
  }
  lastUserIndex = cutoff;
  const effectiveThinking = config.thinkingLevel !== undefined && config.thinkingLevel.trim().toLowerCase() !== 'none'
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
