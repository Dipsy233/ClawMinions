import React, { useRef, useState } from 'react';

/** Touch-only horizontal reveal; vertical scrolling and all keyboard actions remain native. */
export function SwipeRow({ children, actions }: { children: React.ReactNode; actions: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const start = useRef<{ x: number; y: number } | null>(null);
  const moved = useRef(false);
  return <div style={{ position: 'relative', overflow: 'hidden', borderRadius: 12 }}
    onPointerDown={event => { if (event.pointerType === 'touch') { start.current = { x: event.clientX, y: event.clientY }; moved.current = false; } }}
    onPointerUp={event => {
      if (!start.current) return;
      const dx = event.clientX - start.current.x, dy = event.clientY - start.current.y;
      start.current = null;
      if (Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.5) { moved.current = true; setOpen(dx < 0); }
    }}
    onPointerCancel={() => { start.current = null; }}
    onClickCapture={event => { if (moved.current) { event.preventDefault(); event.stopPropagation(); moved.current = false; } }}>
    <div aria-hidden={!open} inert={!open} style={{ position: 'absolute', inset: '0 0 0 auto', width: 140, display: 'flex', alignItems: 'center', gap: 8 }}>{actions}</div>
    <div style={{ position: 'relative', transform: open ? 'translateX(-144px)' : undefined, transition: 'transform 140ms ease', touchAction: 'pan-y', background: 'var(--bg)' }}>
      {children}
    </div>
  </div>;
}
