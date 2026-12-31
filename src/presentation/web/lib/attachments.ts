import type { AttachmentView } from '@claw-view';
import { SUPPORTED_IMAGE_MIMES } from './imageResize';

export { attachmentOnlyText } from '@claw-view';

/** Content identity within one workspace. Captions and names belong to each message. */
export function attachmentVersion(ref: Pick<AttachmentView, 'uri' | 'sha256'>): string {
  return JSON.stringify([ref.uri, ref.sha256]);
}

export function isSupportedAttachment(ref: Pick<AttachmentView, 'kind' | 'mime' | 'sha256'>): boolean {
  if (ref.kind === 'workspace' && !ref.sha256) return false;
  return SUPPORTED_IMAGE_MIMES.has(ref.mime) || (ref.kind === 'staged' && ref.mime === 'text/plain');
}

/** Bound layout work. Don't flush an incomplete UTF-8 character at the preview boundary. */
export async function previewAttachmentText(blob: Blob): Promise<{ text: string; truncated: boolean }> {
  const limit = 256 * 1024;
  const truncated = blob.size > limit;
  const bytes = await blob.slice(0, limit).arrayBuffer();
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated });
  return { text, truncated };
}
