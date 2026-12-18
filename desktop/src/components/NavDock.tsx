import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { BrandLogo } from './BrandLogo';
import { Icon, type IconName } from './Icons';
import { THEMES, APPEARANCES, type ThemeId, type Appearance } from '../lib/theme';
import type { AppMode, ModalKind } from '../types/bridge';

export interface NavDockProps {
  mode: AppMode;
  tauriAvailable: boolean;
  railOpen: boolean;
  sessionsOpen: boolean;
  unreadTotal: number;
  hasPendingAsk: boolean;
  soundEnabled: boolean;
  theme: ThemeId;
  appearance: Appearance;
  preferencesOpen?: boolean;
  appVersion: string;
  hasUpdate: boolean;
  latestVersion?: string;
  aboutOpen?: boolean;
  onSelectTheme: (theme: ThemeId) => void;
  onSelectAppearance: (appearance: Appearance) => void;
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
  theme,
  appearance,
  preferencesOpen = false,
  appVersion,
  hasUpdate,
  latestVersion,
  aboutOpen = false,
  onSelectTheme,
  onSelectAppearance,
  onToggleSound,
  onToggleRail,
  onToggleSessions,
  onOpenModal,
  onSwitchMode,
}: NavDockProps) {
  const [themeOpen, setThemeOpen] = useState(false);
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
    onSelectTheme(next);
  }
  return (
    <nav className="nav-dock" aria-label="主导航" data-tauri-drag-region>
      <div className="dock-logo" data-tauri-drag-region aria-hidden="true">
        <BrandLogo />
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
                onClick={() => onSelectAppearance(item.id)}>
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
        <DockButton
          icon="settings"
          label="偏好设置"
          active={preferencesOpen}
          onClick={() => onOpenModal('preferences')}
        />
        {live ? (
          <DockButton icon="play" label="交互演示" onClick={() => onSwitchMode('demo')} />
        ) : (
          tauriAvailable && <DockButton icon="back" label="返回工作区" onClick={() => onSwitchMode('live')} />
        )}
        <DockButton icon="help" label="斜杠命令清单" onClick={() => onOpenModal('help')} />
        <DockButton
          icon="info"
          label={hasUpdate && latestVersion ? `发现新版本 v${latestVersion} · 点击查看` : `版本信息 (v${appVersion})`}
          active={aboutOpen}
          attention={hasUpdate}
          onClick={() => onOpenModal('about')}
        />
      </div>
    </nav>
  );
}
