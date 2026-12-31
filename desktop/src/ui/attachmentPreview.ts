import type { AttachmentView } from '@claw-view';
import { attachmentVersion, isSupportedAttachment } from '@claw-web/lib/attachments';
import { isTauriRuntime, transport, type SessionRoutingOptions } from '../bridge/transport';

/** Old single-workspace bridges lack keys; keep their local path out of RPC params. */
export type AttachmentRouting = SessionRoutingOptions & { workspacePath?: string };

const previews = new Map<string, Blob>();
const pending = new Map<string, Promise<Blob>>();
const MAX_PREVIEWS = 48;

export function previewKey(att: AttachmentView, routing?: AttachmentRouting): string {
  return JSON.stringify([routing?.workspaceKey || routing?.workspacePath || routing?.sessionKey, attachmentVersion(att)]);
}

export function rememberPreview(key: string, blob: Blob) {
  previews.delete(key);
  previews.set(key, blob);
  if (previews.size > MAX_PREVIEWS) previews.delete(previews.keys().next().value!);
}

/** The bridge checks the recorded digest, including for legacy relative workspace paths. */
export async function readPreview(att: AttachmentView, routing?: AttachmentRouting, retry = false): Promise<Blob> {
  if (!isSupportedAttachment(att)) throw new Error('不支持此附件或缺少文件版本。');
  const key = previewKey(att, routing);
  if (retry) previews.delete(key);
  const cached = previews.get(key);
  if (cached) return cached;
  const loading = pending.get(key);
  if (loading) return loading;
  if (!isTauriRuntime()) throw new Error('请在桌面端预览附件。');
  const request = transport.readAttachmentBlob(att.uri, { ...routing, sha256: att.sha256 })
    .then(blob => {
      if (att.mime !== 'text/plain') rememberPreview(key, blob);
      return blob;
    })
    .finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}
