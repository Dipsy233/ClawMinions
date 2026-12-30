import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface PreviewImage { src: string; name?: string }

/** Shared modal media primitive: focus trap, keyboard navigation, wheel/pinch zoom and pan. */
export function ImagePreview({ images, index = 0, onSelect, onClose }: {
  images: PreviewImage[]; index?: number; onSelect?: (index: number) => void; onClose: () => void;
}) {
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dialog = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<number | null>(null);
  const image = images[index];
  const zoom = (value: number) => setScale(previous => Math.max(0.25, Math.min(4, previous * value)));
  useEffect(() => { setScale(1); setPan({ x: 0, y: 0 }); }, [index]);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLButtonElement>('button')?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  if (!image) return null;
  return createPortal(<div ref={dialog} className="web-image-preview" role="dialog" aria-modal="true" aria-label="预览图片"
    style={{ position: 'fixed', inset: 0, zIndex: 10000, background: '#080b12f5', color: '#fff', display: 'flex', flexDirection: 'column' }}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Escape') onClose();
      if (event.key === 'ArrowLeft') onSelect?.((index - 1 + images.length) % images.length);
      if (event.key === 'ArrowRight') onSelect?.((index + 1) % images.length);
      if (event.key === '+' || event.key === '=') zoom(1.25);
      if (event.key === '-') zoom(0.8);
      if (event.key === '0') { setScale(1); setPan({ x: 0, y: 0 }); }
      if (event.key === 'Tab') {
        const buttons = Array.from(dialog.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        event.preventDefault();
        buttons[(current + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus();
      }
    }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: 'max(12px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right)) 12px max(16px, env(safe-area-inset-left))' }}>
      <button onClick={onClose} aria-label="关闭预览">×</button>
      <span style={{ flex: 1 }}>{image.name || '图片'} · {index + 1}/{images.length}</span>
      <button onClick={() => zoom(0.8)} aria-label="缩小">−</button>
      <button onClick={() => { setScale(1); setPan({ x: 0, y: 0 }); }}> {Math.round(scale * 100)}% </button>
      <button onClick={() => zoom(1.25)} aria-label="放大">＋</button>
    </div>
    <div style={{ flex: 1, minHeight: 0, overflow: 'hidden', touchAction: 'none', display: 'flex', justifyContent: 'center', alignItems: 'center', padding: '0 max(12px, env(safe-area-inset-right)) max(12px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left))' }}
      onWheel={event => { event.preventDefault(); zoom(event.deltaY < 0 ? 1.1 : 1 / 1.1); }}
      onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY }); pinch.current = null; }}
      onPointerMove={event => {
        const previous = pointers.current.get(event.pointerId);
        if (!previous) return;
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        const pair = [...pointers.current.values()];
        if (pair.length === 2) {
          const distance = Math.hypot(pair[0]!.x - pair[1]!.x, pair[0]!.y - pair[1]!.y);
          if (pinch.current) zoom(distance / pinch.current);
          pinch.current = distance;
        } else if (scale > 1) setPan(position => ({ x: position.x + event.clientX - previous.x, y: position.y + event.clientY - previous.y }));
      }}
      onPointerUp={event => { pointers.current.delete(event.pointerId); pinch.current = null; }}
      onPointerCancel={event => { pointers.current.delete(event.pointerId); pinch.current = null; }}>
      <img src={image.src} alt={image.name || '图片预览'} draggable={false} style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})` }} />
    </div>
    {images.length > 1 && <div style={{ display: 'flex', justifyContent: 'center', gap: 24, padding: 12 }}>
      <button onClick={() => onSelect?.((index - 1 + images.length) % images.length)}>←</button>
      <button onClick={() => onSelect?.((index + 1) % images.length)}>→</button>
    </div>}
  </div>, document.body);
}

export function MarkdownImage({ src, alt }: { src: string; alt: string }) {
  const [open, setOpen] = useState(false);
  return <>
    <img className="md-inline-img" src={src} alt={alt} loading="lazy" role="button" tabIndex={0}
      style={{ maxWidth: 'min(100%, 360px)', maxHeight: 240, borderRadius: 8, cursor: 'zoom-in' }}
      onClick={() => setOpen(true)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setOpen(true); } }} />
    {open && <ImagePreview images={[{ src, name: alt }]} onClose={() => setOpen(false)} />}
  </>;
}
