import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;

export function AttachmentLightbox({
  attachment,
  src,
  attachments,
  activeIndex = 0,
  routing,
  onSelectIndex,
  onClose,
}: {
  attachment: AttachmentView;
  src?: string;
  attachments?: AttachmentView[];
  activeIndex?: number;
  routing?: SessionRoutingOptions;
  onSelectIndex?: (index: number) => void;
  onClose: () => void;
}) {
  const list = attachments && attachments.length > 0 ? attachments : [attachment];
  const safeIndex = Math.max(0, Math.min(list.length - 1, activeIndex));
  const current = list[safeIndex] ?? attachment;
  const { url: resolvedUrl, failed } = useDesktopAttachmentUrl(current, routing);
  const displaySrc = (current === attachment && src) ? src : (resolvedUrl || src || '');

  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragStartRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeButtonRef.current?.focus({ preventScroll: true });
    return () => { if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);

  const canNavigate = list.length > 1 && Boolean(onSelectIndex);

  useEffect(() => {
    setScale(1);
    setPan({ x: 0, y: 0 });
    setDragging(false);
    dragStartRef.current = null;
  }, [current.id, current.uri, safeIndex]);

  const clampZoom = (next: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(next * 100) / 100));

  const adjustZoom = (delta: number) => {
    setScale((prev) => {
      const next = clampZoom(prev + delta);
      if (next <= 1) setPan({ x: 0, y: 0 });
      return next;
    });
  };

  const resetZoom = () => {
    setScale(1);
    setPan({ x: 0, y: 0 });
  };

  const goPrev = () => {
    if (!canNavigate || !onSelectIndex) return;
    onSelectIndex((safeIndex - 1 + list.length) % list.length);
  };

  const goNext = () => {
    if (!canNavigate || !onSelectIndex) return;
    onSelectIndex((safeIndex + 1) % list.length);
  };

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onClose();
      } else if (ev.key === 'ArrowLeft' && canNavigate) {
        ev.preventDefault();
        onSelectIndex?.((safeIndex - 1 + list.length) % list.length);
      } else if (ev.key === 'ArrowRight' && canNavigate) {
        ev.preventDefault();
        onSelectIndex?.((safeIndex + 1) % list.length);
      } else if (ev.key === '+' || ev.key === '=') {
        ev.preventDefault();
        adjustZoom(0.25);
      } else if (ev.key === '-') {
        ev.preventDefault();
        adjustZoom(-0.25);
      } else if (ev.key === '0') {
        ev.preventDefault();
        resetZoom();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canNavigate, list.length, onClose, onSelectIndex, safeIndex]);

  const label = current.name || current.uri.replace(/^attachment:\/\//, '');
  const dims = current.width && current.height ? `${current.width}×${current.height}` : '';
  const size = current.bytes > 0 ? formatAttachmentBytes(current.bytes) : '';
  const counter = list.length > 1 ? `${safeIndex + 1} / ${list.length}` : '';

  function handleWheel(e: React.WheelEvent<HTMLDivElement>) {
    e.preventDefault();
    const step = e.deltaY < 0 ? 0.2 : -0.2;
    adjustZoom(step);
  }

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (scale <= 1 || e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    dragStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      panX: pan.x,
      panY: pan.y,
    };
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const start = dragStartRef.current;
    if (!start) return;
    setPan({
      x: start.panX + (e.clientX - start.x),
      y: start.panY + (e.clientY - start.y),
    });
  }

  function handlePointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragStartRef.current) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    dragStartRef.current = null;
    setDragging(false);
  }

  // Escape chat history containment, clipping and transformed animation ancestors.
  return createPortal(
    <div
      className="att-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`预览图片 ${label}`}
      onClick={(event) => { event.stopPropagation(); onClose(); }}
    >
      <div className="att-lightbox-panel" onClick={(e) => e.stopPropagation()}>
        <div className="att-lightbox-head">
          <div className="att-lightbox-title">
            <strong>{label}</strong>
            {(counter || dims || size) && (
              <span>{[counter, dims, size].filter(Boolean).join(' · ')}</span>
            )}
          </div>
          <div className="att-lightbox-tools att-lightbox-controls" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {canNavigate && (
              <>
                <button
                  type="button"
                  className="att-lightbox-btn att-lightbox-close"
                  onClick={goPrev}
                  title="上一张 (←)"
                  aria-label="上一张图片"
                >
                  ←
                </button>
                <button
                  type="button"
                  className="att-lightbox-btn att-lightbox-close"
                  onClick={goNext}
                  title="下一张 (→)"
                  aria-label="下一张图片"
                >
                  →
                </button>
              </>
            )}
            <button
              type="button"
              className="att-lightbox-btn att-lightbox-close"
              onClick={() => adjustZoom(-0.25)}
              disabled={scale <= MIN_ZOOM}
              title="缩小 (-)"
              aria-label="缩小图片"
            >
              −
            </button>
            <button
              type="button"
              className="att-lightbox-btn att-lightbox-zoom-reset"
              onClick={resetZoom}
              title="适应窗口 (0)"
              aria-label="适应窗口"
              style={{ padding: '0 7px', height: 28, borderRadius: 7, fontSize: 11.5, fontFamily: 'var(--mono)', color: 'var(--mute)' }}
            >
              {scale === 1 ? '适应' : `${Math.round(scale * 100)}%`}
            </button>
            <button
              type="button"
              className="att-lightbox-btn att-lightbox-close"
              onClick={() => adjustZoom(0.25)}
              disabled={scale >= MAX_ZOOM}
              title="放大 (+)"
              aria-label="放大图片"
            >
              +
            </button>
            <button ref={closeButtonRef} type="button" className="att-lightbox-close" onClick={onClose} aria-label="关闭预览" title="关闭预览 (Esc)">
              <Icon name="x" />
            </button>
          </div>
        </div>
        <div
          className={`att-lightbox-body ${scale > 1 ? 'is-zoomed' : ''} ${dragging ? 'is-dragging' : ''}`}
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onDoubleClick={() => (scale > 1 ? resetZoom() : setScale(2))}
          style={{
            overflow: 'hidden',
            position: 'relative',
            cursor: scale > 1 ? (dragging ? 'grabbing' : 'grab') : 'zoom-in',
            userSelect: 'none',
          }}
        >
          {displaySrc ? (
            <img
              src={displaySrc}
              alt={label}
              draggable={false}
              style={{
                transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
                transformOrigin: 'center center',
                transition: dragging ? 'none' : 'transform 120ms ease-out',
              }}
            />
          ) : (
            <div className="d mono">{failed ? '无法加载图片预览' : '正在加载图片…'}</div>
          )}
        </div>
        {current.caption && <div className="att-lightbox-caption">{current.caption}</div>}
      </div>
    </div>,
    document.body,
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
  const hasAspect = Boolean(attachment.width && attachment.height && attachment.width > 0 && attachment.height > 0);
  const thumbStyle: React.CSSProperties | undefined = hasAspect
    ? {
        aspectRatio: `${attachment.width} / ${attachment.height}`,
        height: 'auto',
        minHeight: 72,
        maxHeight: 168,
      }
    : undefined;

  return (
    <button
      type="button"
      className={`msg-att-card ${!url && !failed ? 'is-loading-skeleton' : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        onOpen(attachment, url);
      }}
      title={`${label}${meta ? ` (${meta})` : ''} — 点击查看大图`}
    >
      <div className="msg-att-thumb" style={thumbStyle}>
        {url ? (
          <img
            src={url}
            alt={label}
            loading="lazy"
            width={attachment.width}
            height={attachment.height}
          />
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
  const [active, setActive] = useState<{ index: number; src: string } | null>(null);
  if (!attachments || attachments.length === 0) return null;

  const activeAtt = active ? attachments[active.index] : undefined;

  return (
    <>
      <div className="msg-att-grid">
        {attachments.map((att, idx) => (
          <AttachmentThumbCard
            key={`${att.id || att.uri}_${idx}`}
            attachment={att}
            routing={routing}
            onOpen={(_target, src) => setActive({ index: idx, src })}
          />
        ))}
      </div>
      {active && activeAtt && (
        <AttachmentLightbox
          attachment={activeAtt}
          src={active.src}
          attachments={attachments}
          activeIndex={active.index}
          routing={routing}
          onSelectIndex={(nextIndex) => setActive({ index: nextIndex, src: '' })}
          onClose={() => setActive(null)}
        />
      )}
    </>
  );
}

export const DesktopAttachmentCards = MessageAttachments;
