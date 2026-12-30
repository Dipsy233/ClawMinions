import { useLayoutEffect, useState } from 'react';

/** Width preferences are optional: restricted webviews must remain resizable. */
export function PaneGrip({ side }: { side: 'rail' | 'drawer' }) {
  const left = side === 'rail';
  const property = `--${side}-width`;
  const storageKey = `clawminions.desktop.${side}Width`;
  const min = left ? 220 : 320;
  const [width, setWidth] = useState(min);
  const [max, setMax] = useState(left ? 380 : 560);

  function bounds(element: HTMLElement) {
    const container = element.parentElement!;
    const other = container.querySelector<HTMLElement>(left ? '#work' : '.session-rail');
    const otherWidth = other && getComputedStyle(other).display !== 'none' && getComputedStyle(other).position !== 'absolute' ? other.clientWidth : 0;
    return Math.max(min, Math.min(left ? (innerWidth < 1400 ? 300 : 380) : 960, container.clientWidth - otherWidth - 420));
  }
  function measure(element: HTMLElement) {
    const pane = element.parentElement!.querySelector<HTMLElement>(left ? '.session-rail' : '#work');
    setWidth(Math.round(pane?.getBoundingClientRect().width ?? min));
    setMax(bounds(element));
  }
  function apply(element: HTMLElement, requested: number) {
    const limit = bounds(element);
    const value = Math.round(Math.max(min, Math.min(limit, requested)));
    document.documentElement.style.setProperty(property, `${value}px`);
    setWidth(value);
    setMax(limit);
  }
  function save() {
    try { localStorage.setItem(storageKey, document.documentElement.style.getPropertyValue(property).replace('px', '')); } catch { /* Session-only resizing remains available. */ }
  }
  useLayoutEffect(() => {
    const element = document.getElementById(left ? 'rail-divider' : 'divider')!;
    try {
      const stored = Number(localStorage.getItem(storageKey));
      if (Number.isFinite(stored) && stored > 0) apply(element, stored);
    } catch { /* Storage may be disabled. */ }
    measure(element);
    const observer = new ResizeObserver(() => measure(element));
    observer.observe(element.parentElement!);
    return () => { observer.disconnect(); document.body.classList.remove('resizing'); };
  }, [side]);

  return <div id={left ? 'rail-divider' : 'divider'} className="pane-grip" role="separator" aria-orientation="vertical"
    aria-label={left ? '调整会话栏宽度' : '调整工作区宽度'} aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
    tabIndex={0} title="拖动或方向键调整宽度 · Home/End 最小/最大 · 双击还原"
    onPointerDown={e => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      document.body.classList.add('resizing');
    }} onPointerMove={e => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
      const rect = e.currentTarget.parentElement!.getBoundingClientRect();
      apply(e.currentTarget, left ? e.clientX - rect.left : rect.right - e.clientX);
    }} onPointerUp={e => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    }} onLostPointerCapture={() => { document.body.classList.remove('resizing'); save(); }}
    onKeyDown={e => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const next = e.key === 'Home' ? min : e.key === 'End' ? bounds(e.currentTarget) : width + (left === (e.key === 'ArrowRight') ? 1 : -1) * (e.shiftKey ? 40 : 16);
      apply(e.currentTarget, next);
      save();
    }} onDoubleClick={e => {
      document.documentElement.style.removeProperty(property);
      try { localStorage.removeItem(storageKey); } catch { /* Session-only preference. */ }
      measure(e.currentTarget);
    }} />;
}
