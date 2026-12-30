import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { usePresence } from './usePresence';
import { Icon } from '@claw-web/components/Icons';

function DropdownMenu({
  id,
  state = 'open',
  anchorRef,
  menuRef,
  onKeyDown,
  children,
}: {
  id?: string;
  state?: 'open' | 'closed';
  anchorRef: React.RefObject<HTMLDivElement | null>;
  menuRef: React.RefObject<HTMLDivElement | null>;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  children: React.ReactNode;
}) {
  const [style, setStyle] = useState<React.CSSProperties>({ visibility: 'hidden' });
  const [placeAbove, setPlaceAbove] = useState(false);

  useLayoutEffect(() => {
    const updatePosition = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - 8;
      const above = rect.top - 8;
      const abovePreferred = below < 180 && above > below;
      const maxHeight = Math.max(80, Math.min(240, abovePreferred ? above : below));
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - rect.width - 8));
      setPlaceAbove(abovePreferred);
      setStyle({
        position: 'fixed',
        top: abovePreferred ? Math.max(8, rect.top - maxHeight - 4) : rect.bottom + 4,
        left,
        width: rect.width,
        maxHeight,
        zIndex: 110,
      });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    document.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      document.removeEventListener('scroll', updatePosition, true);
    };
  }, [anchorRef]);

  return createPortal(
    <div
      id={id}
      ref={menuRef}
      className="dd-menu"
      role="listbox"
      tabIndex={-1}
      style={style}
      data-side={placeAbove ? 'top' : 'bottom'}
      data-state={state}
      data-dropdown-popup
      onKeyDown={onKeyDown}
    >
      {children}
    </div>,
    document.body,
  );
}

export interface SelectOption<TMeta = unknown> {
  value: string;
  label: string;
  hint?: string;
  badge?: string;
  meta?: TMeta;
}

export function DropdownSelect({
  value,
  options,
  placeholder = '请选择',
  onChange,
  disabled = false,
}: {
  value: string;
  options: ReadonlyArray<SelectOption>;
  placeholder?: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { mounted, state } = usePresence(open, 120);
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selectedIndex = options.findIndex((o) => o.value === value);
  const [hiIdx, setHiIdx] = useState(() => (selectedIndex >= 0 ? selectedIndex : 0));
  const current = selectedIndex >= 0 ? options[selectedIndex] : undefined;

  useEffect(() => {
    if (open) {
      const idx = options.findIndex((o) => o.value === value);
      setHiIdx(idx >= 0 ? idx : 0);
    }
  }, [open, options, value]);

  useLayoutEffect(() => {
    if (!open || !menuRef.current) return;
    const activeEl = menuRef.current.querySelector<HTMLElement>(`[data-opt-idx="${hiIdx}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [open, hiIdx]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (
        wrapRef.current &&
        !wrapRef.current.contains(e.target as Node) &&
        menuRef.current &&
        !menuRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const selectAt = (idx: number) => {
    const opt = options[idx];
    if (!opt) return;
    onChange(opt.value);
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  const handleNavKey = (e: React.KeyboardEvent<HTMLElement>) => {
    if (disabled || options.length === 0) return;
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const startIdx =
          selectedIndex >= 0
            ? selectedIndex
            : e.key === 'ArrowUp'
              ? options.length - 1
              : 0;
        setHiIdx(startIdx);
        setOpen(true);
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHiIdx((i) => (i + 1) % options.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHiIdx((i) => (i - 1 + options.length) % options.length);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setHiIdx(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setHiIdx(options.length - 1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      selectAt(hiIdx);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  };

  const activeDescendantId = open && options[hiIdx] ? `${baseId}-opt-${hiIdx}` : undefined;

  return (
    <div className="dd-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`dd-trigger ${open ? 'open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={activeDescendantId}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={handleNavKey}
      >
        <span className="dd-val">
          {current ? (
            <>
              <span>{current.label}</span>
              {current.badge && <span className="dd-badge">{current.badge}</span>}
            </>
          ) : (
            <span className="d">{placeholder}</span>
          )}
        </span>
        <Icon name={open ? 'up' : 'down'} className="ico dd-chev" />
      </button>

      {mounted && (
        <DropdownMenu
          id={listboxId}
          state={state}
          anchorRef={wrapRef}
          menuRef={menuRef}
          onKeyDown={handleNavKey}
        >
          {options.map((opt, idx) => {
            const active = opt.value === value;
            const highlighted = idx === hiIdx;
            return (
              <button
                id={`${baseId}-opt-${idx}`}
                data-opt-idx={idx}
                type="button"
                key={opt.value}
                role="option"
                tabIndex={-1}
                aria-selected={active}
                className={`dd-item ${active ? 'on' : ''} ${highlighted ? 'hi' : ''}`}
                onMouseEnter={() => setHiIdx(idx)}
                onMouseDown={(e) => {
                  // Prevent stealing focus from trigger before click settles
                  e.preventDefault();
                }}
                onClick={() => selectAt(idx)}
              >
                <div className="dd-item-main">
                  <span>{opt.label}</span>
                  {opt.hint && <span className="dd-item-hint">{opt.hint}</span>}
                </div>
                {opt.badge && <span className="dd-badge">{opt.badge}</span>}
                {active && <Icon name="check" className="ico y" />}
              </button>
            );
          })}
        </DropdownMenu>
      )}
    </div>
  );
}

export function ComboboxInput<TMeta = unknown>({
  value,
  options,
  placeholder,
  emptyText = '无匹配项，可直接输入自定义值',
  mono = false,
  onChange,
  onSelectOption,
}: {
  value: string;
  options: ReadonlyArray<SelectOption<TMeta>>;
  placeholder?: string;
  emptyText?: string;
  mono?: boolean;
  onChange: (value: string) => void;
  onSelectOption?: (option: SelectOption<TMeta>) => void;
}) {
  const [open, setOpen] = useState(false);
  const { mounted, state } = usePresence(open, 120);
  const [filterMode, setFilterMode] = useState(false);
  const [hiIdx, setHiIdx] = useState(0);
  const baseId = useId();
  const listboxId = `${baseId}-cb-listbox`;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const filtered = useMemo(() => {
    if (!filterMode) return options;
    const q = value.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (o) =>
        o.value.toLowerCase().includes(q) ||
        o.label.toLowerCase().includes(q) ||
        (o.hint && o.hint.toLowerCase().includes(q)),
    );
  }, [options, value, filterMode]);

  const visibleOptions = useMemo(() => filtered.slice(0, 80), [filtered]);

  useEffect(() => {
    setHiIdx(0);
  }, [visibleOptions.length, open]);

  useLayoutEffect(() => {
    if (!open || !menuRef.current) return;
    const activeEl = menuRef.current.querySelector<HTMLElement>(`[data-opt-idx="${hiIdx}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [open, hiIdx]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (
        wrapRef.current &&
        !wrapRef.current.contains(e.target as Node) &&
        menuRef.current &&
        !menuRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
        setFilterMode(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [open]);

  const pick = (opt: SelectOption<TMeta>) => {
    onChange(opt.value);
    onSelectOption?.(opt);
    setOpen(false);
    setFilterMode(false);
  };

  const activeDescendantId =
    open && visibleOptions[hiIdx] ? `${baseId}-cb-opt-${hiIdx}` : undefined;

  return (
    <div className="dd-wrap" ref={wrapRef}>
      <div className={`cb-box ${open ? 'open' : ''}`}>
        <input
          className={`cb-input ${mono ? 'mono' : ''}`}
          role="combobox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-activedescendant={activeDescendantId}
          aria-autocomplete="list"
          value={value}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          onFocus={() => {
            setOpen(true);
            setFilterMode(false);
          }}
          onChange={(e) => {
            onChange(e.target.value);
            setOpen(true);
            setFilterMode(true);
          }}
          onKeyDown={(e) => {
            if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
              e.preventDefault();
              setOpen(true);
              return;
            }
            if (!open) return;
            if (e.key === 'Escape') {
              e.stopPropagation();
              setOpen(false);
              setFilterMode(false);
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              setHiIdx((i) => Math.min(Math.max(0, visibleOptions.length - 1), i + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setHiIdx((i) => Math.max(0, i - 1));
            } else if (e.key === 'Home' && visibleOptions.length > 0) {
              e.preventDefault();
              setHiIdx(0);
            } else if (e.key === 'End' && visibleOptions.length > 0) {
              e.preventDefault();
              setHiIdx(visibleOptions.length - 1);
            } else if (e.key === 'Enter' && visibleOptions[hiIdx]) {
              e.preventDefault();
              pick(visibleOptions[hiIdx]!);
            }
          }}
        />
        <button
          type="button"
          className="cb-toggle"
          tabIndex={-1}
          aria-label="展开候选项"
          onClick={() => {
            setOpen((v) => !v);
            setFilterMode(false);
          }}
        >
          <Icon name={open ? 'up' : 'down'} className="ico dd-chev" />
        </button>
      </div>

      {mounted && (
        <DropdownMenu id={listboxId} state={state} anchorRef={wrapRef} menuRef={menuRef}>
          {visibleOptions.length === 0 ? (
            <div className="dd-empty">{emptyText}</div>
          ) : (
            visibleOptions.map((opt, idx) => {
              const active = opt.value === value;
              return (
                <button
                  id={`${baseId}-cb-opt-${idx}`}
                  data-opt-idx={idx}
                  type="button"
                  role="option"
                  aria-selected={active}
                  key={`${opt.value}-${idx}`}
                  className={`dd-item ${active ? 'on' : ''} ${idx === hiIdx ? 'hi' : ''}`}
                  onMouseEnter={() => setHiIdx(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(opt);
                  }}
                >
                  <div className="dd-item-main">
                    <span className={mono ? 'mono' : ''}>{opt.label}</span>
                    {opt.hint && <span className="dd-item-hint">{opt.hint}</span>}
                  </div>
                  {opt.badge && <span className="dd-badge">{opt.badge}</span>}
                  {active && <Icon name="check" className="ico y" />}
                </button>
              );
            })
          )}
        </DropdownMenu>
      )}
    </div>
  );
}
