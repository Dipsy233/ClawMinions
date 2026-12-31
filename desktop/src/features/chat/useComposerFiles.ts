import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { DragDropEvent } from '@tauri-apps/api/webview';
import { prepareImageForUpload } from '@claw-web/lib/imageResize';
import { isTauriRuntime, transport, type SessionRoutingOptions } from '../../bridge/transport';
import type { StagedDraftAttachment } from '../../bridge/types';
import { attachmentVersion } from '@claw-web/lib/attachments';
import { previewKey, readPreview, rememberPreview, type AttachmentRouting } from '../../ui/attachmentPreview';

const IMAGE_PATH_RE = /\.(?:png|jpe?g|gif|webp)$/i;

export function releasePreview(attachment: StagedDraftAttachment) {
  if (attachment.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(attachment.previewUrl);
}

const ATTACHMENT_LIMIT = 12;

/** Append a complete batch or none. Preserve existing refs, including their preview URL ownership. */
export function mergeAttachments(
  existing: StagedDraftAttachment[] = [],
  batch: StagedDraftAttachment[],
  onError?: (message: string) => void,
): StagedDraftAttachment[] | undefined {
  const keys = new Set(existing.map(attachmentVersion));
  const merged = [...existing];
  for (const item of batch) {
    const key = attachmentVersion(item);
    if (keys.has(key)) releasePreview(item);
    else {
      keys.add(key);
      merged.push(item);
    }
  }
  if (merged.length <= ATTACHMENT_LIMIT) return merged;
  merged.slice(existing.length).forEach(releasePreview);
  onError?.(`每条消息最多 ${ATTACHMENT_LIMIT} 个附件，本次未添加。`);
  return undefined;
}

async function stageDesktopImageBlobs(
  blobs: Array<{ blob: Blob; name?: string }>,
  routing?: AttachmentRouting,
): Promise<StagedDraftAttachment[]> {
  if (!isTauriRuntime()) throw new Error('当前浏览器无法连接本机桥接，请打开桌面端上传附件。');
  const out: StagedDraftAttachment[] = [];
  try {
    for (const item of blobs) {
      const prepared = await prepareImageForUpload(item.blob, { name: item.name });
      const staged = await transport.stageAttachmentBlob(prepared.blob, { ...routing, name: prepared.name });
      rememberPreview(previewKey(staged, routing), prepared.blob);
      out.push({ ...staged, previewUrl: URL.createObjectURL(prepared.blob) });
    }
    return out;
  } catch (error) {
    out.forEach(releasePreview);
    throw error;
  }
}

async function stageDesktopImagePaths(paths: string[], routing?: AttachmentRouting) {
  const out: StagedDraftAttachment[] = [];
  try {
    for (const filePath of paths) {
      if (!IMAGE_PATH_RE.test(filePath)) continue;
      const staged = await transport.stageAttachmentPath(filePath, routing);
      let previewUrl: string | undefined;
      try {
        const loaded = await readPreview(staged, routing);
        previewUrl = URL.createObjectURL(loaded);
      } catch {
        /* optional preview */
      }
      out.push({ ...staged, previewUrl });
    }
    return out;
  } catch (error) {
    out.forEach(releasePreview);
    throw error;
  }
}

interface ComposerFiles {
  area?: RefObject<HTMLDivElement | null>;
  routing?: SessionRoutingOptions;
  workspacePath?: string;
  disabled: boolean;
  onReady: (images: StagedDraftAttachment[], paths: string[], drop: boolean) => void;
  onError?: (message: string) => void;
}

/** Only a deliberate drop inside this composer can send. Picker and paste always stage. */
export function useComposerFiles({ area, routing, workspacePath, disabled, onReady, onError }: ComposerFiles) {
  const [staging, setStaging] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const canAttach = !disabled && !staging;

  // A late file dialog or bridge reply belongs to the original room and workspace.
  useLayoutEffect(() => {
    setDragOver(false);
    setStaging(false);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [routing?.workspaceKey, routing?.sessionKey, workspacePath, disabled]);

  async function stage(source: 'picker' | string[] | File[], drop = false) {
    if (!canAttach || pending.current) return;
    pending.current = new AbortController();
    const { signal } = pending.current;
    setStaging(true);
    setDragOver(false);
    try {
      const files = source === 'picker' ? await transport.pickImageFiles(workspacePath) : source;
      if (signal.aborted || !files.length) return;
      const paths: string[] = [];
      const pictures: string[] = [];
      const blobs: File[] = [];
      for (const file of files) {
        if (typeof file === 'string') {
          (IMAGE_PATH_RE.test(file) ? pictures : paths).push(file);
        } else if (file.type.startsWith('image/') || IMAGE_PATH_RE.test(file.name)) {
          blobs.push(file);
        } else {
          throw new Error('请从系统文件管理器拖入文件。');
        }
      }
      if (files.length > ATTACHMENT_LIMIT) {
        throw new Error(`一次最多添加 ${ATTACHMENT_LIMIT} 个文件。`);
      }
      const references: string[] = [];
      for (const path of paths) {
        const file = await transport.stageDroppedFile(path, routing);
        if (signal.aborted) return;
        references.push(file.path);
      }
      const previewRouting = { ...routing, workspacePath };
      const images = blobs.length
        ? await stageDesktopImageBlobs(blobs.map(blob => ({ blob, name: blob.name })), previewRouting)
        : await stageDesktopImagePaths(pictures, previewRouting);
      if (signal.aborted) images.forEach(releasePreview);
      else onReady(images, references, drop);
    } catch (error) {
      if (!signal.aborted) onError?.(error instanceof Error ? error.message : String(error));
    } finally {
      if (!signal.aborted) {
        pending.current = null;
        setStaging(false);
      }
    }
  }

  // Suggestions are descendants too, but their popups are outside the drop zone.
  function insideComposer(x: number, y: number) {
    const shell = area?.current;
    if (!shell) return false;
    const rect = shell.getBoundingClientRect();
    return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
      && shell.contains(document.elementFromPoint(x, y));
  }

  // Native events cover the entire webview and use physical, not CSS, pixels.
  const handleNative = useRef<(payload: DragDropEvent) => void>(null);
  useLayoutEffect(() => {
    handleNative.current = payload => {
      if (!canAttach || payload.type === 'leave' || !area?.current) return setDragOver(false);
      const x = payload.position.x / window.devicePixelRatio;
      const y = payload.position.y / window.devicePixelRatio;
      const inside = insideComposer(x, y);
      setDragOver(inside && payload.type !== 'drop');
      if (inside && payload.type === 'drop') void stage(payload.paths, true);
    };
  });
  useEffect(() => {
    if (!area || !isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import('@tauri-apps/api/webview').then(async ({ getCurrentWebview }) => {
      if (disposed) return;
      const off = await getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (!disposed) handleNative.current?.(payload);
      });
      if (disposed) off();
      else unlisten = off;
    }).catch(() => { /* Webviews without native drag events use DOM drop. */ });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [area]);

  const dragHandlers: React.HTMLAttributes<HTMLDivElement> = {
    onDragOver(e) {
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      const inside = canAttach && insideComposer(e.clientX, e.clientY);
      e.dataTransfer.dropEffect = inside ? 'copy' : 'none';
      setDragOver(inside);
    },
    onDragLeave(e) {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false);
    },
    onDrop(e) {
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      setDragOver(false);
      if (insideComposer(e.clientX, e.clientY)) void stage(Array.from(e.dataTransfer.files), true);
    },
  };
  function onPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const images = Array.from(e.clipboardData.files).filter(file => file.type.startsWith('image/'));
    if (!canAttach || !images.length) return;
    e.preventDefault();
    void stage(images);
  }
  return { canAttach, dragOver, dragHandlers, onPaste, staging, pickImage: () => stage('picker') };
}
