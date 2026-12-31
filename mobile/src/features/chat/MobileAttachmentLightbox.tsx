import { useEffect, useRef, useState, type TouchList } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@claw-web/components/Icons';
import { formatAttachmentBytes } from '@claw-web/lib/imageResize';
import type { AttachmentLoader } from '../../lib/attachments';
import { AttachmentImage, AttachmentTextPreview, type LightboxGalleryItem } from './MobileAttachmentCards';

function pinchDistance(touches: TouchList) {
  const first = touches[0]!;
  const second = touches[1]!;
  return Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
}

export function MobileAttachmentLightbox({ items, startIndex, loader, onClose }: {
  items: LightboxGalleryItem[];
  startIndex: number;
  loader: AttachmentLoader;
  onClose: () => void;
}) {
  const [index, setIndex] = useState(startIndex);
  const [zoom, setZoom] = useState(1);
  const pinchDistRef = useRef<number | null>(null);
  const lastTapAtRef = useRef(0);
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    // Move focus out of the composer so its virtual keyboard cannot cover the preview.
    closeButton.current?.focus({ preventScroll: true });
    const onBack = (e: Event) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onBack(e); };
    window.addEventListener('android-back', onBack, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('android-back', onBack, true);
      window.removeEventListener('keydown', onKey, true);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [onClose]);

  function toggleZoom() {
    setZoom(prev => prev > 1 ? 1 : 2);
  }

  function navigate(offset: -1 | 1) {
    setIndex(prev => Math.max(0, Math.min(items.length - 1, prev + offset)));
    setZoom(1);
  }

  const current = items[index];
  if (!current) return null;
  const { att, blob } = current;
  return createPortal(
    <div
      className="mobile-att-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={att.name || '附件预览'}
      onClick={event => { event.stopPropagation(); onClose(); }}
    >
      <div className="mobile-att-lightbox-head" onClick={e => e.stopPropagation()}>
        <div className="mobile-att-lightbox-title">
          <strong>
            {items.length > 1 ? `[${index + 1}/${items.length}] ` : ''}
            {att.name || att.uri}
          </strong>
          <span>
            {[
              att.width && att.height ? `${att.width}×${att.height}` : '',
              att.bytes > 0 ? formatAttachmentBytes(att.bytes) : '',
            ].filter(Boolean).join(' · ')}
          </span>
          {att.caption && <span className="mobile-att-lightbox-caption">{att.caption}</span>}
        </div>
        <div className="mobile-att-lightbox-tools">
          {blob && <button
            type="button"
            className="mobile-att-lightbox-tool"
            aria-label={zoom > 1 ? '还原 1x 缩放' : '放大 2x'}
            onClick={toggleZoom}
          >
            <Icon name={zoom > 1 ? 'zoomOut' : 'zoomIn'} className="ico-xs" />
            <span>{zoom}x</span>
          </button>}
          <button
            type="button"
            ref={closeButton}
            className="mobile-att-lightbox-close"
            aria-label="关闭预览"
            onClick={onClose}
          >
            <Icon name="x" className="ico-xs" />
          </button>
        </div>
      </div>

      <div
        className={`mobile-att-lightbox-body ${zoom > 1 ? 'is-zoomed' : ''}`}
        onTouchStart={e => {
          if (blob && e.touches.length === 2) pinchDistRef.current = pinchDistance(e.touches);
        }}
        onTouchMove={e => {
          if (blob && e.touches.length === 2 && pinchDistRef.current) {
            const nextDist = pinchDistance(e.touches);
            const ratio = nextDist / pinchDistRef.current;
            setZoom(prev => Math.min(3, Math.max(1, Math.round(prev * ratio * 10) / 10)));
            pinchDistRef.current = nextDist;
          }
        }}
        onTouchEnd={() => { pinchDistRef.current = null; }}
      >
        {items.length > 1 && (
          <button
            type="button"
            className="mobile-att-nav is-prev"
            aria-label="上一张图片"
            disabled={index <= 0}
            onClick={e => { e.stopPropagation(); navigate(-1); }}
          >
            <Icon name="back" className="ico" />
          </button>
        )}

        {blob ? <AttachmentImage
          key={index}
          blob={blob}
          alt={att.name || att.uri}
          style={zoom > 1 ? { width: `${zoom * 94}vw`, maxWidth: 'none', maxHeight: 'none' } : undefined}
          onClick={e => {
            e.stopPropagation();
            const now = Date.now();
            if (now - lastTapAtRef.current < 300) {
              toggleZoom();
              lastTapAtRef.current = 0;
            } else {
              lastTapAtRef.current = now;
            }
          }}
          onDoubleClick={e => { e.stopPropagation(); toggleZoom(); }}
        /> : <AttachmentTextPreview att={att} loader={loader} />}

        {items.length > 1 && (
          <button
            type="button"
            className="mobile-att-nav is-next"
            aria-label="下一张图片"
            disabled={index >= items.length - 1}
            onClick={e => { e.stopPropagation(); navigate(1); }}
          >
            <Icon name="right" className="ico" />
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}
