import React, { useLayoutEffect, useRef } from 'react';

const controls = 'button,input,select,textarea,a[href],[tabindex],[contenteditable="true"]';
const topDialog = () => Array.from(document.querySelectorAll<HTMLElement>('[data-workbench-dialog]')).at(-1);

/** A single keyboard/focus boundary shared by every workbench sheet. */
export function Dialog({
  title,
  onClose,
  children,
  className = '',
  nested = false,
  state = 'open',
}: {
  title: string;
  onClose?: () => void;
  children: React.ReactNode;
  className?: string;
  nested?: boolean;
  state?: 'open' | 'closed';
}) {
  const card = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null | undefined>(undefined);
  const focusInside = (node: HTMLElement) => {
    (node.querySelector<HTMLElement>('[data-initial-focus]:not(:disabled)') ?? node).focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    const node = card.current!;
    // StrictMode replays effects after initial focus; keep the original opener.
    if (returnFocus.current === undefined) returnFocus.current = document.activeElement as HTMLElement | null;
    const previous = returnFocus.current;
    function contain(e: FocusEvent) {
      if (topDialog() === node && !node.contains(e.target as Node)) focusInside(node);
    }
    if (topDialog() === node) focusInside(node);
    document.addEventListener('focusin', contain);
    return () => {
      document.removeEventListener('focusin', contain);
      // Wait until React removes the sheet; its focus trap must no longer intercept restoration.
      queueMicrotask(() => {
        if (node.isConnected) return;
        const top = topDialog();
        if (previous?.isConnected && (!top || top.contains(previous))) previous.focus({ preventScroll: true });
        else if (top) focusInside(top);
      });
    };
  }, []);

  return (
    <div
      className={`modal-backdrop ${nested ? 'sub-modal' : ''}`}
      data-state={state}
      onClick={(e) => {
        if (e.target === e.currentTarget && topDialog() === card.current) onClose?.();
      }}
    >
      <div
        ref={card}
        data-workbench-dialog
        data-state={state}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className={`modal-card ${className}`}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.defaultPrevented || topDialog() !== card.current) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose?.();
          } else if (e.key === 'Tab') {
            const node = card.current!;
            const list = Array.from(node.querySelectorAll<HTMLElement>(controls)).filter(
              (el) =>
                el.tabIndex >= 0 &&
                !el.matches(':disabled') &&
                !el.closest('[inert]') &&
                el.getClientRects().length > 0,
            );
            const index = list.indexOf(document.activeElement as HTMLElement);
            if (!list.length || index === -1 || (e.shiftKey ? index === 0 : index === list.length - 1)) {
              e.preventDefault();
              (e.shiftKey ? list.at(-1) : list[0])?.focus();
            }
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}
