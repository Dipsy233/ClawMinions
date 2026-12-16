import type { JsonObject } from '../core/types/index.js';

/**
 * Parse JSON or JSONC (JSON with `//` line comments, `/* ... *\/` block comments, and trailing commas).
 * String literals (including URLs like `https://...`) are preserved verbatim.
 */
export function parseJsonc(text: string): unknown {
  const src = text.startsWith('\uFEFF') ? text.slice(1) : text;
  let stripped = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (inString) {
      stripped += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      stripped += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i++;
      if (i < src.length) stripped += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') stripped += '\n';
        i++;
      }
      i++; // skip closing '/'
      continue;
    }
    stripped += ch;
  }

  // Remove trailing commas before `}` or `]` outside strings
  let out = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < stripped.length && /\s/.test(stripped[j]!)) j++;
      if (stripped[j] === '}' || stripped[j] === ']') continue;
    }
    out += ch;
  }
  return JSON.parse(out);
}

/** Shared global model defaults declared at profile or config root and inherited by every alias in `models`. */
export interface ModelDefaults {
  model?: string;
  protocol?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  contextWindowTokens?: number;
  maxTokens?: number;
  stream?: boolean;
  thinkingLevel?: string;
  thinkingField?: string;
  requestOptions?: JsonObject;
  inputCostPerMillion?: number;
  cachedInputCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  outputCostPerMillion?: number;
}

export const MODEL_DEFAULT_KEYS = [
  'model', 'protocol', 'baseUrl', 'apiKey', 'apiKeyEnv', 'headers',
  'contextWindowTokens', 'maxTokens', 'stream', 'thinkingLevel', 'thinkingField', 'requestOptions',
  'inputCostPerMillion', 'cachedInputCostPerMillion', 'cacheWriteCostPerMillion', 'outputCostPerMillion',
] as const;

