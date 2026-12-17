import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icons';

function DropdownMenu({
  anchorRef,
  menuRef,
  children,
}: {
  anchorRef: React.RefObject<HTMLDivElement | null>;
  menuRef: React.RefObject<HTMLDivElement | null>;
  children: React.ReactNode;
}) {
  const [style, setStyle] = useState<React.CSSProperties>({ visibility: 'hidden' });

  useLayoutEffect(() => {
    const updatePosition = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - 8;
      const above = rect.top - 8;
      const placeAbove = below < 180 && above > below;
      const maxHeight = Math.max(80, Math.min(240, placeAbove ? above : below));
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - rect.width - 8));
      setStyle({
        position: 'fixed',
        top: placeAbove ? Math.max(8, rect.top - maxHeight - 4) : rect.bottom + 4,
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
    <div ref={menuRef} className="dd-menu" role="listbox" style={style} data-dropdown-popup>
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
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const current = options.find((o) => o.value === value);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (
        wrapRef.current && !wrapRef.current.contains(e.target as Node) &&
        menuRef.current && !menuRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  return (
    <div className="dd-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`dd-trigger ${open ? 'open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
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

      {open && (
        <DropdownMenu anchorRef={wrapRef} menuRef={menuRef}>
          {options.map((opt) => {
            const active = opt.value === value;
            return (
              <button
                type="button"
                key={opt.value}
                role="option"
                aria-selected={active}
                className={`dd-item ${active ? 'on' : ''}`}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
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
  const [filterMode, setFilterMode] = useState(false);
  const [hiIdx, setHiIdx] = useState(0);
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

  useEffect(() => {
    setHiIdx(0);
  }, [filtered.length, open]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (
        wrapRef.current && !wrapRef.current.contains(e.target as Node) &&
        menuRef.current && !menuRef.current.contains(e.target as Node)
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

  return (
    <div className="dd-wrap" ref={wrapRef}>
      <div className={`cb-box ${open ? 'open' : ''}`}>
        <input
          className={`cb-input ${mono ? 'mono' : ''}`}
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
              setHiIdx((i) => Math.min(Math.max(0, filtered.length - 1), i + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setHiIdx((i) => Math.max(0, i - 1));
            } else if (e.key === 'Enter' && filtered[hiIdx]) {
              e.preventDefault();
              pick(filtered[hiIdx]!);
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

      {open && (
        <DropdownMenu anchorRef={wrapRef} menuRef={menuRef}>
          {filtered.length === 0 ? (
            <div className="dd-empty">{emptyText}</div>
          ) : (
            filtered.slice(0, 80).map((opt, idx) => {
              const active = opt.value === value;
              return (
                <button
                  type="button"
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
