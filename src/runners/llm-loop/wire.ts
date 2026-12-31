import type { ChatContentPart, ChatMessage, JsonObject, ToolCall } from '../../core/types/index.js';
import { attachmentHandle } from '../../shared/attachment.js';

export const MAX_TOOL_RESULT_CHARACTERS = 32_000;

export const WIRE_FOLD_THRESHOLD_CHARS = 200_000;
export const WIRE_FOLD_KEEP_RECENT = 6;
export const WIRE_FOLD_STRIDE = 16;
export const WIRE_FOLD_MIN_TOOL_CHARS = 1_200;
export const WIRE_MAX_ACTIVE_IMAGES = 6;
export const asciiCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
export function shortCacheKey(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  return `claw-${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
}

export function shellPreview(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const result = value as JsonObject;
  if (result.truncated !== true || typeof result.stdout !== 'string' || typeof result.stderr !== 'string') return undefined;
  const clip = (s: string) => s.length > 3200
    ? `${s.slice(0, 1500)}\n[... output truncated for budget; narrow the command output ...]\n${s.slice(-1500)}`
    : s;
  return toolText({ ...result, stdout: clip(result.stdout), stderr: clip(result.stderr) });
}

export function toolText(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? 'null';
  if (text.length <= MAX_TOOL_RESULT_CHARACTERS) return text;
  const half = MAX_TOOL_RESULT_CHARACTERS / 2;
  return `${text.slice(0, half)}\n\n[Tool result truncated: ${text.length} characters. Request a narrower range or write large results to a workspace file.]\n\n${text.slice(-half)}`;
}

export const MAX_EVENT_RESULT_PREVIEW = 2_400;
export function formatToolResultPreview(toolName: string, value: unknown, fallbackText: string): string {
  const clip = (s: string): string => s.length <= MAX_EVENT_RESULT_PREVIEW
    ? s
    : `${s.slice(0, 1500)}\n… (${s.length - 2200} chars omitted) …\n${s.slice(-700)}`;
  if ((toolName === 'shell' || toolName === 'workspace.shell') && value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as JsonObject;
    const parts: string[] = [];
    if (typeof obj.stdout === 'string' && obj.stdout.trim()) parts.push(obj.stdout.trimEnd());
    if (typeof obj.stderr === 'string' && obj.stderr.trim()) parts.push(`[stderr]\n${obj.stderr.trimEnd()}`);
    const exitNote = typeof obj.exitCode === 'number' ? `exit ${obj.exitCode}` : '';
    const body = parts.join('\n\n') || (exitNote ? `(${exitNote}, no output)` : '(no output)');
    return clip(body);
  }
  return clip(fallbackText);
}

export function nextNonWs(text: string, start: number): { ch: string; idx: number } {
  let idx = start;
  while (idx < text.length) {
    const c = text.charCodeAt(idx);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) return { ch: text[idx]!, idx };
    idx++;
  }
  return { ch: '', idx };
}

/**
 * Deterministic fallback repair for common LLM tool-argument JSON slips (unescaped quotes or raw
 * newlines/tabs inside long prose strings, or trailing commas before } / ]). Never called when JSON.parse succeeds.
 */
export function repairJsonArguments(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return undefined;
  const stack: Array<'{' | '['> = [];
  let expectKey = false;
  let inString = false;
  let isKey = false;
  let escaped = false;
  let out = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (!inString) {
      if (ch === '{') { stack.push('{'); expectKey = true; out += ch; }
      else if (ch === '[') { stack.push('['); expectKey = false; out += ch; }
      else if (ch === '}' || ch === ']') { stack.pop(); expectKey = false; out += ch; }
      else if (ch === ',') {
        const next = nextNonWs(trimmed, i + 1);
        if (next.ch === '}' || next.ch === ']') continue;
        expectKey = stack[stack.length - 1] === '{';
        out += ch;
      } else if (ch === ':') { expectKey = false; out += ch; }
      else if (ch === '"') { inString = true; isKey = expectKey; expectKey = false; out += ch; }
      else out += ch;
      continue;
    }
    if (escaped) { escaped = false; out += ch; continue; }
    if (ch === '\\') { escaped = true; out += ch; continue; }
    if (ch === '\n') { out += '\\n'; continue; }
    if (ch === '\r') { out += '\\r'; continue; }
    if (ch === '\t') { out += '\\t'; continue; }
    const code = ch.charCodeAt(0);
    if (code < 0x20) { out += `\\u${code.toString(16).padStart(4, '0')}`; continue; }
    if (ch === '"') {
      const next = nextNonWs(trimmed, i + 1);
      let closes = false;
      if (isKey) {
        closes = next.ch === ':';
      } else {
        const top = stack[stack.length - 1];
        if (next.ch === '') {
          closes = true;
        } else if ((next.ch === '}' && top === '{') || (next.ch === ']' && top === '[')) {
          const after = nextNonWs(trimmed, next.idx + 1).ch;
          closes = after === '' || after === ',' || after === '}' || after === ']';
        } else if (next.ch === ',') {
          const after = nextNonWs(trimmed, next.idx + 1).ch;
          closes = top === '{'
            ? (after === '"' || after === '}')
            : (after === '"' || after === '{' || after === '[' || after === ']' || after === '-' || (after >= '0' && after <= '9') || after === 't' || after === 'f' || after === 'n');
        }
      }
      if (closes) { inString = false; out += '"'; }
      else out += '\\"';
      continue;
    }
    out += ch;
  }
  return out;
}

export function argumentsObject(call: ToolCall, onRepaired?: () => void): JsonObject {
  let args: unknown;
  try {
    args = JSON.parse(call.arguments);
  } catch (error) {
    const truncHint = call.arguments.length > 2_000 && !/[}\]]\s*$/.test(call.arguments)
      ? ' Tool arguments appear truncated mid-stream (likely output token limit); write a more concise payload or split into smaller edit steps.'
      : ' Retry with a JSON object matching the tool schema.';
    const repaired = repairJsonArguments(call.arguments);
    if (repaired !== undefined) {
      try {
        args = JSON.parse(repaired);
        onRepaired?.();
      } catch {
        throw new Error(`Invalid JSON arguments for ${call.name}: ${errorText(error)}.${truncHint}`);
      }
    } else {
      throw new Error(`Invalid JSON arguments for ${call.name}: ${errorText(error)}.${truncHint}`);
    }
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error(`Arguments for ${call.name} must be a JSON object, not null, an array, or a primitive.`);
  }
  return args as JsonObject;
}

/** Same call regardless of whitespace in the model's JSON arguments. */
export function callKey(call: ToolCall): string {
  let args = call.arguments;
  try { args = JSON.stringify(JSON.parse(call.arguments)); } catch { /* keep raw text */ }
  return `${call.name}\u0000${args}`;
}

export function copyMessage(message: ChatMessage): ChatMessage {
  return {
    ...message,
    ...(message.source ? { source: structuredClone(message.source) } : {}),
    ...(message.contentParts ? { contentParts: structuredClone(message.contentParts) } : {}),
    ...(message.toolCalls ? { toolCalls: message.toolCalls.map(call => ({ ...call })) } : {}),
    ...(message.providerData ? { providerData: structuredClone(message.providerData) } : {}),
  };
}

export function messageWireChars(message: ChatMessage): number {
  let chars = 0;
  if (message.contentParts?.length) {
    for (const part of message.contentParts) if (part.type === 'text') chars += part.text.length;
  } else {
    chars += message.content?.length ?? 0;
  }
  if (message.toolCalls?.length) {
    for (const call of message.toolCalls) chars += call.arguments.length;
  }
  return chars;
}

function isMediaPart(part: ChatContentPart): boolean {
  return part.type === 'image_ref' || part.type === 'image_url';
}

function degradedMediaText(part: ChatContentPart, canRead: boolean): string {
  const hint = canRead ? '; read with force:true to view' : '';
  if (part.type === 'image_ref') {
    const dims = part.ref.width !== undefined && part.ref.height !== undefined
      ? ` (${part.ref.width}x${part.ref.height})`
      : '';
    return `[Image folded: ${attachmentHandle(part.ref)}${dims}${hint}]`;
  }
  return part.type === 'image_url' ? `[Image folded${hint}]` : part.text;
}

function foldMessageMedia(message: ChatMessage, canRead: boolean, keepIndices?: ReadonlySet<number>): ChatMessage {
  if (!message.contentParts?.length) return message;
  let changed = false;
  const contentParts = message.contentParts.map((part, idx) => {
    if (!isMediaPart(part) || keepIndices?.has(idx)) return part;
    changed = true;
    return { type: 'text' as const, text: degradedMediaText(part, canRead) };
  });
  return changed ? { ...message, contentParts } : message;
}

export function foldToolCallArguments(call: ToolCall): ToolCall {
  if (call.arguments.length <= WIRE_FOLD_MIN_TOOL_CHARS) return call;
  let parsed: unknown;
  try {
    parsed = JSON.parse(call.arguments);
  } catch {
    return call;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return call;
  const obj = parsed as Record<string, unknown>;
  let folded: Record<string, unknown> | undefined;
  if ((call.name === 'write' || call.name === 'workspace.write') && typeof obj.path === 'string' && typeof obj.content === 'string') {
    folded = {
      path: obj.path,
      content: `[earlier tool argument folded: ${obj.path} (${obj.content.length} chars folded); use read if needed]`,
    };
  } else if ((call.name === 'edit' || call.name === 'workspace.edit') && typeof obj.path === 'string') {
    folded = {
      path: obj.path,
      oldText: '[folded]',
      newText: `[earlier edit argument folded: ${obj.path} (${call.arguments.length} chars folded); use read if needed]`,
    };
  } else if (/^(?:org\.|org__)?spawn$/.test(call.name) && typeof obj.instructions === 'string' && obj.instructions.length > 500) {
    folded = {
      ...obj,
      instructions: `${obj.instructions.slice(0, 240)}… [folded ${obj.instructions.length} chars]`,
      ...(typeof obj.initialMessage === 'string' && obj.initialMessage.length > 350
        ? { initialMessage: `${obj.initialMessage.slice(0, 200)}… [folded ${obj.initialMessage.length} chars]` }
        : {}),
    };
  } else if (/^(?:org\.|org__)?(?:hire|spawn(?:_team)?)$/.test(call.name) && Array.isArray(obj.members)) {
    folded = {
      ...obj,
      ...(typeof obj.brief === 'string' && obj.brief.length > 500
        ? { brief: `${obj.brief.slice(0, 240)}… [folded ${obj.brief.length} chars]` }
        : {}),
      members: obj.members.map(raw => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
        const m = raw as Record<string, unknown>;
        return {
          ...m,
          ...(typeof m.instructions === 'string' && m.instructions.length > 400
            ? { instructions: `${m.instructions.slice(0, 200)}… [folded ${m.instructions.length} chars]` }
            : {}),
          ...(typeof m.initialMessage === 'string' && m.initialMessage.length > 300
            ? { initialMessage: `${m.initialMessage.slice(0, 160)}… [folded ${m.initialMessage.length} chars]` }
            : {}),
        };
      }),
    };
  }
  if (!folded) return call;
  const serialized = JSON.stringify(folded);
  return serialized.length + 120 < call.arguments.length ? { ...call, arguments: serialized } : call;
}
/** Deterministic wire-only folding of old bulky tool outputs, write/hire arguments, and active media window so consecutive steps keep an identical KV cache prefix. */
export function compactWireHistory(
  history: ChatMessage[],
  threshold = WIRE_FOLD_THRESHOLD_CHARS,
  options: { keepRecent?: number; aggressive?: boolean; maxActiveImages?: number; canRead?: boolean } = {},
): ChatMessage[] {
  const keepRecent = options.keepRecent ?? WIRE_FOLD_KEEP_RECENT;
  const canRead = options.canRead ?? true;
  const aggressive = options.aggressive === true;
  const maxActiveImages = options.maxActiveImages ?? (aggressive ? 2 : WIRE_MAX_ACTIVE_IMAGES);
  let totalChars = 0;
  let totalImages = 0;
  for (const m of history) {
    totalChars += messageWireChars(m);
    if (m.contentParts?.length) {
      for (const part of m.contentParts) if (isMediaPart(part)) totalImages++;
    }
  }
  const shouldFoldText = (aggressive || totalChars > threshold) && history.length > keepRecent;
  const shouldFoldImages = totalImages > maxActiveImages;
  if (!shouldFoldText && !shouldFoldImages) return history;

  let folded = history;
  if (shouldFoldText) {
    const rawCutoff = history.length - keepRecent;
    const cutoff = aggressive
      ? rawCutoff
      : rawCutoff >= WIRE_FOLD_STRIDE
        ? Math.floor(rawCutoff / WIRE_FOLD_STRIDE) * WIRE_FOLD_STRIDE
        : rawCutoff >= 6
          ? 6
          : rawCutoff >= 3
            ? 3
            : rawCutoff;
    folded = history.map((m, index) => {
      if (index >= cutoff) return m;
      let current = m;
      if (current.contentParts?.some(isMediaPart)) {
        current = foldMessageMedia(current, canRead);
      }
      if (current.role === 'tool' && current.content && current.content.length > WIRE_FOLD_MIN_TOOL_CHARS) {
        const omitted = current.content.length - 700;
        const hint = canRead ? '; pass force:true to re-read if needed' : '';
        return {
          ...current,
          content: `${current.content.slice(0, 400)}\n[... ${omitted} chars of earlier tool output folded${hint} ...]\n${current.content.slice(-300)}`,
        };
      }
      if (aggressive && current.role === 'user' && current.source && current.source.from !== 'user' && index > 0 && current.content && current.content.length > 2_400 && !current.contentParts?.length) {
        const omitted = current.content.length - 1_000;
        return {
          ...current,
          content: `${current.content.slice(0, 600)}\n[... ${omitted} chars of earlier message folded to fit context window ...]\n${current.content.slice(-400)}`,
        };
      }
      if (current.role === 'assistant' && current.toolCalls?.some(c => c.arguments.length > WIRE_FOLD_MIN_TOOL_CHARS)) {
        let changed = false;
        const nextCalls = current.toolCalls.map(c => {
          const next = foldToolCallArguments(c);
          if (next !== c) changed = true;
          return next;
        });
        return changed ? { ...current, toolCalls: nextCalls } : current;
      }
      return current;
    });
  }

  let activeImages = 0;
  for (const m of folded) {
    if (m.contentParts?.length) {
      for (const part of m.contentParts) if (isMediaPart(part)) activeImages++;
    }
  }
  if (activeImages <= maxActiveImages) return folded;

  const retainedByMsg = new Map<number, Set<number>>();
  let kept = 0;
  for (let i = folded.length - 1; i >= 0 && kept < maxActiveImages; i--) {
    const parts = folded[i]!.contentParts;
    if (!parts?.length) continue;
    for (let j = parts.length - 1; j >= 0 && kept < maxActiveImages; j--) {
      if (isMediaPart(parts[j]!)) {
        let set = retainedByMsg.get(i);
        if (!set) {
          set = new Set<number>();
          retainedByMsg.set(i, set);
        }
        set.add(j);
        kept++;
      }
    }
  }

  return folded.map((m, i) => (m.contentParts?.some(isMediaPart) ? foldMessageMedia(m, canRead, retainedByMsg.get(i)) : m));
}
