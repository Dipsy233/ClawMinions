import { attachmentVersion, isSupportedAttachment } from '@claw-web/lib/attachments';
import type { AttachmentRef } from '../types/lan';

export function attachmentScope(state: {
  address: string; activeWorkspaceKey: string; activeSessionKey: string; activeRunId: string;
}): string {
  // Older, single-workspace gateways may expose only the run ID.
  return JSON.stringify([state.address, state.activeWorkspaceKey, state.activeSessionKey || state.activeRunId]);
}

/** One loader per connection scope. Late responses cannot populate another project's cache. */
export function createAttachmentLoader(scope: string, fetchBlob: (ref: AttachmentRef, scope: string) => Promise<Blob>) {
  // Cache blobs, not URLs: eviction must not revoke a still-mounted card or lightbox.
  const images = new Map<string, Blob>();
  const inFlight = new Map<string, Promise<Blob>>();
  return {
    scope,
    async load(ref: AttachmentRef): Promise<Blob> {
      if (!isSupportedAttachment(ref)) throw new Error('不支持的附件或缺少版本信息');
      const key = attachmentVersion(ref);
      const cached = images.get(key);
      if (cached) return cached;
      let pending = inFlight.get(key);
      if (!pending) {
        pending = fetchBlob(ref, scope).then(blob => {
          if (ref.mime !== 'text/plain') {
            images.set(key, blob);
            if (images.size > 48) images.delete(images.keys().next().value!);
          }
          return blob;
        }).finally(() => inFlight.delete(key));
        inFlight.set(key, pending);
      }
      return pending;
    },
    discard(ref: AttachmentRef, blob: Blob) {
      const key = attachmentVersion(ref);
      if (images.get(key) === blob) images.delete(key);
    },
  };
}

export type AttachmentLoader = ReturnType<typeof createAttachmentLoader>;
