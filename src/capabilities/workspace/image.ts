import type { AttachmentRef, AttachmentResolver, CapabilityContentResult } from '../../core/types/index.js';
import {
  MAX_WORKSPACE_IMAGE_BYTES,
  createAttachmentStore,
  isAttachmentUri,
} from '../../adapters/attachments/index.js';

export { MAX_WORKSPACE_IMAGE_BYTES };

export function formatImageReadResult(ref: AttachmentRef, displayPath: string): CapabilityContentResult {
  const sizeKb = Math.max(1, Math.ceil(ref.bytes / 1024));
  const dims = ref.width !== undefined && ref.height !== undefined ? `, ${ref.width}x${ref.height}` : '';
  const summary = `Image read from ${displayPath} (${ref.mime}${dims}, ${sizeKb} KiB).`;
  const sourceLabel = ref.kind === 'staged' ? `staged attachment ${displayPath}` : `workspace file ${displayPath}`;
  return {
    kind: 'content',
    content: summary,
    contentParts: [
      { type: 'text', text: `Image content from ${sourceLabel} (${ref.mime}${dims}, ${sizeKb} KiB).` },
      { type: 'image_ref', ref: structuredClone(ref), detail: 'auto' },
    ],
  };
}

/**
 * Inspect a workspace image path or `attachment://<sha256>.<ext>` URI and return a lazy
 * `image_ref` CapabilityContentResult (zero inline base64 in tool result / history).
 * Returns `undefined` when a workspace path points to a non-image file (e.g. UTF-8 text).
 */
export async function readImageAttachment(
  workspace: string,
  uriOrPath: string,
  signal: AbortSignal,
  resolver?: AttachmentResolver,
): Promise<{ result: CapabilityContentResult; ref: AttachmentRef; digest: string } | undefined> {
  const store = resolver ?? createAttachmentStore(workspace);
  const ref = await store.inspect(uriOrPath, signal);
  if (!ref?.mime.startsWith('image/')) return undefined;
  return {
    ref,
    digest: ref.sha256,
    result: formatImageReadResult(ref, uriOrPath),
  };
}

export { isAttachmentUri };
