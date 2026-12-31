import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AttachmentView } from '@claw-view';
import { formatAttachmentBytes } from '@claw-web/lib/imageResize';
import { isSupportedAttachment, previewAttachmentText } from '@claw-web/lib/attachments';
import { previewKey, readPreview, type AttachmentRouting } from './attachmentPreview';
import { Icon } from '@claw-web/components/Icons';

interface Preview {
  key: string;
  url?: string;
  text?: string;
  truncated?: boolean;
  failed?: boolean;
}

/** Keep object URLs local to the mounted preview, not in the shared cache. */
function useAttachmentPreview(att: AttachmentView, routing?: AttachmentRouting, enabled = true) {
  const key = previewKey(att, routing);
  const [preview, setPreview] = useState<Preview>();
  const [attempt, setAttempt] = useState(0);
  const fail = () => setPreview({ key, failed: true });
  const retry = () => {
    setPreview(undefined);
    setAttempt(n => n + 1);
  };

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let ownedUrl: string | undefined;
    void (async () => {
      try {
        const blob = await readPreview(att, routing, attempt > 0);
        if (cancelled) return;
        if (att.mime === 'text/plain') {
          const { text, truncated } = await previewAttachmentText(blob);
          if (!cancelled) setPreview({ key, text, truncated });
        } else {
          ownedUrl = URL.createObjectURL(blob);
          setPreview({ key, url: ownedUrl });
        }
      } catch {
        if (!cancelled) fail();
      }
    })();
    return () => {
      cancelled = true;
      if (ownedUrl) URL.revokeObjectURL(ownedUrl);
    };
  }, [key, att.mime, routing?.sessionKey, enabled, attempt]);

  return { ...(preview?.key === key ? preview : {}), fail, retry };
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;

export function AttachmentLightbox({
  attachment,
  attachments,
  activeIndex = 0,
  routing,
  onSelectIndex,
  onClose,
}: {
  attachment: AttachmentView;
  attachments?: AttachmentView[];
  activeIndex?: number;
  routing?: AttachmentRouting;
  onSelectIndex?: (index: number) => void;
  onClose: () => void;
}) {
  const list = attachments && attachments.length > 0 ? attachments : [attachment];
  const safeIndex = Math.max(0, Math.min(list.length - 1, activeIndex));
  const current = list[safeIndex] ?? attachment;
  const isText = current.mime === 'text/plain';
  const preview = useAttachmentPreview(current, routing);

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
      } else if (isText) {
        return;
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
  }, [canNavigate, list.length, onClose, onSelectIndex, safeIndex, isText]);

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
      aria-label={`预览${isText ? '文本文件' : '图片'} ${label}`}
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
                  title="上一个附件 (←)"
                  aria-label="上一个附件"
                >
                  ←
                </button>
                <button
                  type="button"
                  className="att-lightbox-btn att-lightbox-close"
                  onClick={goNext}
                  title="下一个附件 (→)"
                  aria-label="下一个附件"
                >
                  →
                </button>
              </>
            )}
            {!isText && <>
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
                style={{ padding: '0 7px', height: 28, borderRadius: 'var(--r-m)', fontSize: 'var(--text-xs)', fontFamily: 'var(--mono)', color: 'var(--mute)' }}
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
            </>}
            <button ref={closeButtonRef} type="button" className="att-lightbox-close" onClick={onClose} aria-label="关闭预览" title="关闭预览 (Esc)">
              <Icon name="x" />
            </button>
          </div>
        </div>
        {preview.failed ? (
          <div className="att-lightbox-body">
            <div role="alert">附件不可用或版本已变。 <button type="button" className="att-lightbox-btn" onClick={preview.retry}>重试</button></div>
          </div>
        ) : isText ? (
          <div className="att-text-body">
            {preview.text === undefined ? <span role="status">正在加载文本…</span> : (
              <>
                {preview.truncated && <div role="note">仅预览前 256 KiB</div>}
                <pre>{preview.text || '（空文件）'}</pre>
              </>
            )}
          </div>
        ) : (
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
            {preview.url ? (
              <img
                src={preview.url}
                onError={preview.fail}
                alt={label}
                draggable={false}
                style={{
                  transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
                  transformOrigin: 'center center',
                  transition: dragging ? 'none' : 'transform 120ms ease-out',
                }}
              />
            ) : (
              <div className="d mono">正在加载图片…</div>
            )}
          </div>
        )}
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
  routing?: AttachmentRouting;
  onOpen: () => void;
}) {
  const supported = isSupportedAttachment(attachment);
  const isFile = !supported || attachment.mime === 'text/plain';
  const card = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  // A drawer may contain the entire history. Do not read those images up front.
  useEffect(() => {
    if (isFile || !card.current) return;
    if (typeof IntersectionObserver === 'undefined') return setVisible(true);
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(card.current);
    return () => observer.disconnect();
  }, [isFile]);
  const { url, failed, retry, fail } = useAttachmentPreview(attachment, routing, visible && !isFile);
  const label = attachment.name || attachment.uri.replace(/^attachment:\/\//, '').slice(0, 20);
  const dims = attachment.width && attachment.height ? `${attachment.width}×${attachment.height}` : '';
  const size = attachment.bytes > 0 ? formatAttachmentBytes(attachment.bytes) : '';
  const meta = supported ? [isFile ? '文本文件' : dims, size].filter(Boolean).join(' · ') : '不支持此格式或缺少版本';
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
      ref={card}
      disabled={!supported}
      className={`msg-att-card ${isFile ? 'is-file' : !url && !failed ? 'is-loading-skeleton' : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        if (failed) retry();
        else onOpen();
      }}
      title={supported ? `${label}${meta ? ` (${meta})` : ''} — ${failed ? '点击重试' : isFile ? '预览文本' : '点击查看大图'}` : `${label} — ${meta}`}
    >
      {isFile ? <Icon name="file" /> : (
        <div className="msg-att-thumb" style={thumbStyle}>
          {url ? (
            <img
              src={url}
              onError={fail}
              alt={label}
              loading="lazy"
              width={attachment.width}
              height={attachment.height}
            />
          ) : (
            <div className="msg-att-placeholder">
              <Icon name="image" />
              <span>{failed ? '加载失败，点击重试' : '图片'}</span>
            </div>
          )}
        </div>
      )}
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
  routing?: AttachmentRouting;
}) {
  const [active, setActive] = useState<string>();
  if (!attachments || attachments.length === 0) return null;

  const gallery = active ? attachments.filter(isSupportedAttachment) : [];
  const activeIndex = gallery.findIndex(att => previewKey(att, routing) === active);
  const activeAtt = gallery[activeIndex];

  return (
    <>
      <div className="msg-att-grid">
        {attachments.map((att, idx) => (
          <AttachmentThumbCard
            key={`${previewKey(att, routing)}_${idx}`}
            attachment={att}
            routing={routing}
            onOpen={() => setActive(previewKey(att, routing))}
          />
        ))}
      </div>
      {active && activeAtt && (
        <AttachmentLightbox
          attachment={activeAtt}
          key={active}
          attachments={gallery}
          activeIndex={activeIndex}
          routing={routing}
          onSelectIndex={(nextIndex) => setActive(previewKey(gallery[nextIndex]!, routing))}
          onClose={() => setActive(undefined)}
        />
      )}
    </>
  );
}

export const DesktopAttachmentCards = MessageAttachments;
