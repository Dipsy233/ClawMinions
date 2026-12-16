import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Icon, type IconName } from './Icons';
import { readStoredTheme, saveTheme, THEMES, type ThemeId, APPEARANCES, readStoredAppearance, saveAppearance, type Appearance } from '../lib/theme';
import type { AppMode, ModalKind } from '../types/bridge';

export interface NavDockProps {
  mode: AppMode;
  tauriAvailable: boolean;
  railOpen: boolean;
  sessionsOpen: boolean;
  unreadTotal: number;
  hasPendingAsk: boolean;
  soundEnabled: boolean;
  onToggleSound: () => void;
  onToggleRail: () => void;
  onToggleSessions: () => void;
  onOpenModal: (kind: Exclude<ModalKind, null>) => void;
  onSwitchMode: (mode: AppMode) => void;
}

interface DockButtonProps {
  icon: IconName;
  label: string;
  active?: boolean;
  className?: string;
  expanded?: boolean;
  badge?: number;
  attention?: boolean;
  onClick: () => void;
}

function DockButton({
  icon,
  label,
  active = false,
  className = '',
  expanded,
  badge = 0,
  attention = false,
  onClick,
}: DockButtonProps) {
  return (
    <button
      type="button"
      className={`dock-btn ${active ? 'on' : ''} ${attention ? 'is-attention' : ''} ${className}`}
      data-tip={label}
      aria-label={label}
      aria-pressed={expanded === undefined ? active : undefined}
      aria-expanded={expanded}
      onClick={onClick}
    >
      <Icon name={icon} />
      {badge > 0 ? (
        <span className="dock-badge" aria-hidden="true">
          {badge > 99 ? '99+' : badge}
        </span>
      ) : attention ? (
        <span className="dock-dot" aria-hidden="true" />
      ) : null}
    </button>
  );
}

/** Far-left vertical navigation dock (IM app rail): room list, workspace history, settings, sound, and theme picker. */
export function NavDock({
  mode,
  tauriAvailable,
  railOpen,
  sessionsOpen,
  unreadTotal,
  hasPendingAsk,
  soundEnabled,
  onToggleSound,
  onToggleRail,
  onToggleSessions,
  onOpenModal,
  onSwitchMode,
}: NavDockProps) {
  const [theme, setTheme] = useState<ThemeId>(readStoredTheme);
  const [themeOpen, setThemeOpen] = useState(false);
  const [appearance, setAppearance] = useState<Appearance>(readStoredAppearance);
  const themeRef = useRef<HTMLDivElement>(null);
  const live = mode === 'live';

  useEffect(() => {
    if (!themeOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (!themeRef.current?.contains(event.target as Node)) setThemeOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setThemeOpen(false);
        themeRef.current?.querySelector<HTMLButtonElement>('.dock-btn')?.focus();
      }
    };
    themeRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')?.focus();
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [themeOpen]);

  function pickTheme(next: ThemeId) {
    setTheme(next);
    saveTheme(next);
  }

  return (
    <nav className="nav-dock" aria-label="主导航" data-tauri-drag-region>
      <div className="dock-logo" data-tauri-drag-region aria-hidden="true">
        <svg viewBox="0 0 28 28">
          {/* Mast & top Jolly Roger pennant */}
          <path fill="currentColor" d="M12.6 2.8h1.8v15.4h-1.8z" />
          <path fill="currentColor" d="M14.2 3.1h7.2l-1.9 1.9 1.9 1.9h-7.2z" />
          {/* Billowing square mainsail */}
          <path fill="currentColor" d="M6.4 8.6q7.6-1.9 14.8 0-2 3.9 0 7.7-7.2-1.7-14.8 0 2.2-3.9 0-7.7z" />
          {/* Minimalist skull emblem carved on the sail */}
          <circle cx="13.8" cy="11.7" r="1.55" fill="var(--accent-ink)" />
          <path fill="none" stroke="var(--accent-ink)" strokeWidth="1.25" strokeLinecap="round" d="m11.5 14.2 4.6-1.3m-4.6 0 4.6 1.3" />
          {/* Pirate galleon hull with bowsprit */}
          <path fill="currentColor" d="M3.2 17.7h2.4l1 1.1h14.6l1.7-2.2 2.4.7-2.1 2.7-1.6 3.2a2.4 2.4 0 0 1-2.2 1.3H8.2A2.4 2.4 0 0 1 6 23.1l-2.8-5.4z" />
          {/* Hull portholes */}
          <circle cx="10.2" cy="21.4" r="1" fill="var(--accent-ink)" />
          <circle cx="14" cy="21.4" r="1" fill="var(--accent-ink)" />
          <circle cx="17.8" cy="21.4" r="1" fill="var(--accent-ink)" />
          {/* Sea wave */}
          <path fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" opacity=".68" d="M4.2 26.2q3.2-1.3 6.5 0t6.6 0 6.5 0" />
        </svg>
      </div>

      <div className="dock-group">
        <DockButton
          icon="chat"
          label={railOpen ? '收起对话列表' : '展开对话列表'}
          active={railOpen && !sessionsOpen}
          badge={!railOpen ? unreadTotal : 0}
          attention={!railOpen && hasPendingAsk}
          onClick={onToggleRail}
        />
        <DockButton
          icon="history"
          label="历史会话与工作区"
          className="session-toggle"
          active={sessionsOpen}
          expanded={sessionsOpen}
          onClick={onToggleSessions}
        />
      </div>

      <div className="dock-fill" data-tauri-drag-region />

      <div className="dock-group dock-bottom">
        {live && <DockButton icon="model" label="模型配置" onClick={() => onOpenModal('models')} />}
        <DockButton icon="sliders" label="运行与重试设置" onClick={() => onOpenModal('budget')} />
        {live && (
          <>
            <DockButton icon="compact" label="上下文压缩" onClick={() => onOpenModal('compact')} />
            <DockButton icon="extensions" label="插件 / MCP / 技能" onClick={() => onOpenModal('resources')} />
          </>
        )}
        <DockButton
          icon={soundEnabled ? 'volume' : 'volumeOff'}
          label={soundEnabled ? '私聊提示音：已开启' : '私聊提示音：已静音'}
          className={soundEnabled ? 'is-muted-off' : ''}
          onClick={onToggleSound}
        />
        <div className="dock-theme" ref={themeRef}>
          <DockButton
            icon="palette"
            label="切换配色主题"
            active={themeOpen}
            expanded={themeOpen}
            onClick={() => setThemeOpen(!themeOpen)}
          />
          {themeOpen && (
            <div className="dock-pop" role="menu" aria-label="配色主题" onKeyDown={event => {
              if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
              const current = items.indexOf(document.activeElement as HTMLButtonElement);
              const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
                : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
              items[index]?.focus();
            }}>
              <div className="dock-pop-title">外观</div>
              {APPEARANCES.map(item => <button key={item.id} type="button" role="menuitemradio"
                aria-checked={appearance === item.id} className={`theme-opt ${appearance === item.id ? 'on' : ''}`}
                onClick={() => { setAppearance(item.id); saveAppearance(item.id); }}>
                <span>{item.label}</span>{appearance === item.id && <Icon name="check" className="ico-xs" />}
              </button>)}
              <div className="dock-pop-title">配色主题</div>
              {THEMES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={theme === item.id}
                  className={`theme-opt ${theme === item.id ? 'on' : ''}`}
                  style={{ '--swatch': item.swatch } as CSSProperties}
                  onClick={() => pickTheme(item.id)}
                >
                  <i className="theme-swatch" />
                  <span>{item.label}</span>
                  {theme === item.id && <Icon name="check" className="ico-xs" />}
                </button>
              ))}
            </div>
          )}
        </div>
        {live ? (
          <DockButton icon="play" label="交互演示" onClick={() => onSwitchMode('demo')} />
        ) : (
          tauriAvailable && <DockButton icon="back" label="返回工作区" onClick={() => onSwitchMode('live')} />
        )}
        <DockButton icon="help" label="斜杠命令清单" onClick={() => onOpenModal('help')} />
      </div>
    </nav>
  );
}
