export type JsonObject = Record<string, unknown>;
export interface AttachmentRef {
  /** Stable identifier: "<sha256>.<ext>" for staged attachments, or "<sha256>" / relative key for workspace attachments. */
  id: string;
  /** 'staged' lives in .clawminions/attachments/<sha2>/<sha256>.<ext>; 'workspace' references a relative workspace file zero-copy. */
  kind: 'workspace' | 'staged';
  /** 'attachment://<sha256>.<ext>' for staged attachments, or relative POSIX workspace path for workspace attachments. */
  uri: string;
  mime: string;
  bytes: number;
  sha256: string;
  width?: number;
  height?: number;
  name?: string;
  caption?: string;
}

/** A text fallback for sends that contain attachments but no message body. */
export function attachmentPlaceholder(refs: readonly { mime: string }[] = []): string {
  if (!refs.length) return '';
  return refs.every(ref => ref.mime.startsWith('image/')) ? '[Attached image]' : '[Attachments]';
}

export interface AttachmentResolver {
  /** Stage raw image bytes into content-addressed .clawminions/attachments/<sha2>/<sha256>.<ext>. */
  stageBytes?(bytes: Uint8Array, options?: { name?: string; caption?: string; mime?: string }): Promise<AttachmentRef>;
  /** Trusted host entry: stage an image path (including external paths) or reuse a staged attachment. */
  resolveInput?(inputPath: string, options?: { name?: string; caption?: string; signal?: AbortSignal }): Promise<AttachmentRef>;
  /** Snapshot a relative workspace image or UTF-8 file for delivery, or validate and reuse a staged URI / att: handle. */
  snapshot?(input: string, signal?: AbortSignal): Promise<AttachmentRef>;
  /** Read a staged URI or att: handle once, returning metadata and the exact validated bytes. */
  open?(input: string, signal?: AbortSignal): Promise<{ ref: AttachmentRef; bytes: Uint8Array }>;
  /** Inspect a workspace image without staging, or validate a staged image/text URI or att: handle. */
  inspect(uri: string, signal?: AbortSignal): Promise<AttachmentRef | undefined>;
  /** Lazily hydrate an image into a data URL (data:<mime>;base64,...) for LLM wire transmission (with LRU cache). */
  toDataUrl(ref: AttachmentRef, options?: { signal?: AbortSignal; maxBase64Bytes?: number }): Promise<string>;
  /** Read staged image/text bytes by URI, id or att: handle, or a workspace image by path. */
  readBytes?(idOrUri: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; mime: string; sha256: string; name?: string } | undefined>;
}
export interface Message {
  id: string;
  from: string;
  to: string;
  content: string;
  timestamp: string;
  metadata?: JsonObject;
  attachments?: AttachmentRef[];
}
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
  /** Optional provider cryptographic signature (e.g. Gemini thoughtSignature) replayed on multi-step tool turns. */
  thoughtSignature?: string;
}
export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } }
  | { type: 'image_ref'; ref: AttachmentRef; detail?: 'auto' | 'low' | 'high' };
export interface CompactConfig {
  enabled?: boolean;
  thresholdPercent?: number;
  maxRequests?: number;
}
export const DEFAULT_COMPACT = { enabled: true, thresholdPercent: 90, maxRequests: 0 } as const;
export interface CompactState {
  /** History length at the last successful compaction, including the retained tail. */
  requestStart?: number;
  version: 1;
  /** Exclusive boundary in the complete, append-only member history. */
  end: number;
  digest: string;
  summary: string;
}
export interface CapabilityContentResult {
  /** Structured content returned by a tool and projected into model history without flattening media into text. */
  kind: 'content';
  content: string;
  contentParts: ChatContentPart[];
}
export interface ChatMessage {
  /** Local inbox provenance, never a provider message field. */
  source?: { id: string; from: string; attachments?: AttachmentRef[] };
  /** Original length before the first appended runtime status. */
  bodyLength?: number;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  /** Optional structured multimodal parts (text + image_url) sent when present; content remains plain-text fallback/summary. */
  contentParts?: ChatContentPart[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  /** Optional model-emitted reasoning text preserved within a multi-step tool turn. */
  reasoningContent?: string;
  /** Optional protocol-tagged replay metadata (e.g. Anthropic signed thinking blocks, OpenAI Responses reasoning items). */
  providerData?: JsonObject;
}
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Prompt tokens served from provider cloud KV prefix cache (cache read/hit), when reported. */
  cachedInputTokens?: number;
  /** Prompt tokens written into provider cloud KV cache (cache creation/write), when reported. */
  cacheWriteInputTokens?: number;
  /** Internal reasoning tokens included in output, when reported. */
  reasoningTokens?: number;
}
