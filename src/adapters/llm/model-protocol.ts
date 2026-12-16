import type { ModelProtocol } from '../../core/types/index.js';

export const SUPPORTED_MODEL_PROTOCOLS: readonly ModelProtocol[] = [
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
  'google-gemini',
];

/**
 * Normalize compact or hyphenated protocol aliases from `models.*.protocol`.
 * Omitted protocol defaults to `'openai-chat'` for 100% backward compatibility.
 */
export function normalizeModelProtocol(raw?: string): ModelProtocol {
  if (raw === undefined) return 'openai-chat';
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Model protocol must be a nonempty string');
  }
  const key = raw.trim().toLowerCase().replace(/[\s_/-]+/g, '');
  switch (key) {
    case 'openaichat':
    case 'openaicompletions':
    case 'openaichatcompletions':
    case 'chatcompletions':
      return 'openai-chat';
    case 'openairesponses':
    case 'responses':
      return 'openai-responses';
    case 'anthropicmessages':
    case 'anthropic':
      return 'anthropic-messages';
    case 'googlegemini':
    case 'googlegenerativeai':
    case 'gemini':
    case 'google':
      return 'google-gemini';
    default:
      throw new Error(
        `Unsupported model protocol "${raw}". Supported protocols: openai-chat (openaichat), openai-responses (openairesponses), anthropic-messages (anthropicmessages), google-gemini (gemini)`,
      );
  }
}
