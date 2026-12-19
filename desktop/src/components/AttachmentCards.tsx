import React, { useEffect, useState } from 'react';
import type { AttachmentView } from '@claw-view';
import { formatAttachmentBytes } from '../lib/imageResize';
import { isTauriRuntime, transport, type SessionRoutingOptions } from '../lib/transport';
import { Icon } from './Icons';

const previewCache = new Map<string, string>();
const MAX_PREVIEW_CACHE = 48;

function cachePreview(key: string, url: string) {
  if (previewCache.has(key)) previewCache.delete(key);
  previewCache.set(key, url);
  while (previewCache.size > MAX_PREVIEW_CACHE) {
    const first = previewCache.keys().next().value;
    if (first === undefined) break;
    previewCache.delete(first);
  }
}

export function rememberDesktopAttachmentPreview(uriOrId: string, url: string, workspaceKey?: string | null) {
  if (!uriOrId || !url) return;
  const key = `${workspaceKey || 'default'}:${uriOrId}`;
  cachePreview(key, url);
}

function useDesktopAttachmentUrl(att: AttachmentView, routing?: SessionRoutingOptions) {
  const cacheKey = `${routing?.workspaceKey || routing?.sessionKey || 'default'}:${att.uri}`;
  const [url, setUrl] = useState<string>(() => previewCache.get(cacheKey) ?? '');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const cached = previewCache.get(cacheKey);
    if (cached) {
      setUrl(cached);
      setFailed(false);
      return;
    }
    if (!isTauriRuntime()) return;
    let cancelled = false;
    setFailed(false);
    void (async () => {
      try {
        const res = await transport.readAttachmentDataUrl(att.uri, routing);
        if (cancelled) return;
        cachePreview(cacheKey, res.dataUrl);
        if (att.id && att.id !== att.uri) {
          cachePreview(`${routing?.workspaceKey || routing?.sessionKey || 'default'}:${att.id}`, res.dataUrl);
        }
        setUrl(res.dataUrl);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [att.id, att.uri, cacheKey, routing?.sessionKey, routing?.workspaceKey]);

  return { url, failed };
}

export function AttachmentLightbox({
  attachment,
  src,
  onClose,
}: {
  attachment: AttachmentView;
  src: string;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const label = attachment.name || attachment.uri.replace(/^attachment:\/\//, '');
  const dims = attachment.width && attachment.height ? `${attachment.width}×${attachment.height}` : '';
  const size = attachment.bytes > 0 ? formatAttachmentBytes(attachment.bytes) : '';

  return (
    <div
      className="att-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`预览图片 ${label}`}
      onClick={onClose}
    >
      <div className="att-lightbox-panel" onClick={(e) => e.stopPropagation()}>
        <div className="att-lightbox-head">
          <div className="att-lightbox-title">
            <strong>{label}</strong>
            {(dims || size) && <span>{[dims, size].filter(Boolean).join(' · ')}</span>}
          </div>
          <button type="button" className="att-lightbox-close" onClick={onClose} aria-label="关闭预览">
            <Icon name="x" />
          </button>
        </div>
        <div className="att-lightbox-body">
          {src ? (
            <img src={src} alt={label} />
          ) : (
            <div className="d mono">无法加载图片预览</div>
          )}
        </div>
        {attachment.caption && <div className="att-lightbox-caption">{attachment.caption}</div>}
      </div>
    </div>
  );
}

function AttachmentThumbCard({
  attachment,
  routing,
  onOpen,
}: {
  attachment: AttachmentView;
  routing?: SessionRoutingOptions;
  onOpen: (att: AttachmentView, src: string) => void;
}) {
  const { url, failed } = useDesktopAttachmentUrl(attachment, routing);
  const label = attachment.name || attachment.uri.replace(/^attachment:\/\//, '').slice(0, 20);
  const dims = attachment.width && attachment.height ? `${attachment.width}×${attachment.height}` : '';
  const size = attachment.bytes > 0 ? formatAttachmentBytes(attachment.bytes) : '';
  const meta = [dims, size].filter(Boolean).join(' · ');

  return (
    <button
      type="button"
      className="msg-att-card"
      onClick={(e) => {
        e.stopPropagation();
        onOpen(attachment, url);
      }}
      title={`${label}${meta ? ` (${meta})` : ''} — 点击查看大图`}
    >
      <div className="msg-att-thumb">
        {url ? (
          <img src={url} alt={label} loading="lazy" />
        ) : (
          <div className="msg-att-placeholder">
            <Icon name="image" />
            <span>{failed ? '无预览' : '图片'}</span>
          </div>
        )}
      </div>
      <div className="msg-att-info">
        <span className="msg-att-name">{label}</span>
        {meta && <span className="msg-att-meta">{meta}</span>}
      </div>
    </button>
  );
}

export function MessageAttachments({
  attachments,
  routing,
}: {
  attachments?: AttachmentView[];
  routing?: SessionRoutingOptions;
}) {
  const [active, setActive] = useState<{ att: AttachmentView; src: string } | null>(null);
  if (!attachments || attachments.length === 0) return null;

  return (
    <>
      <div className="msg-att-grid">
        {attachments.map((att, idx) => (
          <AttachmentThumbCard
            key={`${att.id || att.uri}_${idx}`}
            attachment={att}
            routing={routing}
            onOpen={(target, src) => setActive({ att: target, src })}
          />
        ))}
      </div>
      {active && (
        <AttachmentLightbox
          attachment={active.att}
          src={active.src}
          onClose={() => setActive(null)}
        />
      )}
    </>
  );
}

export const DesktopAttachmentCards = MessageAttachments;
