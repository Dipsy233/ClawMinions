import { BrandLogo } from './BrandLogo';
import { Icon, type IconName } from './Icons';
import type { AppMode, ModalKind } from '../types/bridge';

export interface NavDockProps {
  mode: AppMode;
  tauriAvailable: boolean;
  railOpen: boolean;
  sessionsOpen: boolean;
  unreadTotal: number;
  hasPendingAsk: boolean;
  preferencesOpen?: boolean;
  appVersion: string;
  hasUpdate: boolean;
  latestVersion?: string;
  aboutOpen?: boolean;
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

/** Far-left vertical navigation dock (IM app rail): room list, workspace history and settings. */
export function NavDock({
  mode,
  tauriAvailable,
  railOpen,
  sessionsOpen,
  unreadTotal,
  hasPendingAsk,
  preferencesOpen = false,
  appVersion,
  hasUpdate,
  latestVersion,
  aboutOpen = false,
  onToggleRail,
  onToggleSessions,
  onOpenModal,
  onSwitchMode,
}: NavDockProps) {
  const live = mode === 'live';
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

        <div className="dock-sep" aria-hidden="true" />

        <DockButton
          icon="settings"
          label="偏好与提示音"
          active={preferencesOpen}
          onClick={() => onOpenModal('preferences')}
        />

        <div className="dock-sep" aria-hidden="true" />

        {!live && tauriAvailable && (
          <DockButton icon="back" label="返回工作区" onClick={() => onSwitchMode('live')} />
        )}
        <DockButton icon="help" label="命令与帮助" onClick={() => onOpenModal('help')} />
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
