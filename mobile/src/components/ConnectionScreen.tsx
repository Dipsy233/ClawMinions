import type { ConnectionStatus } from '../types/lan';
import { shouldShowReconnect } from '../lib/connection-ui';
import { Icon } from './Icons';

export interface ConnectionScreenProps {
  status: ConnectionStatus;
  address: string;
  projectName: string;
  error?: string | null;
  hasCredentials: boolean;
  busy: boolean;
  onBack: () => void;
  onReconnect: () => Promise<void>;
  onDisconnect: () => void;
  onSwitchPc: () => void;
  onForget: () => void;
}

function statusLabel(status: ConnectionStatus): string {
  if (status === 'connected') return '已连接';
  if (status === 'connecting') return '正在连接';
  if (status === 'reconnecting') return '正在重连';
  if (status === 'unauthorized') return '配对已失效';
  return '未连接';
}

export function ConnectionScreen({
  status,
  address,
  projectName,
  error,
  hasCredentials,
  busy,
  onBack,
  onReconnect,
  onDisconnect,
  onSwitchPc,
  onForget,
}: ConnectionScreenProps) {
  return (
    <div className="page-shell">
      <header className="nav-bar">
        <button type="button" className="nav-icon-btn" onClick={onBack} aria-label="返回">
          <Icon name="back" />
        </button>
        <div className="nav-title-block">
          <strong>连接管理</strong>
          <small>局域网设备与配对授权</small>
        </div>
      </header>

      <div className="page-scroll conn-body">
        <div className="conn-summary-card">
          <div className="conn-summary-head">
            <span className={`conn-beacon is-${status}`} aria-hidden="true" />
            <div>
              <strong>{statusLabel(status)}</strong>
              <small>{projectName ? `${projectName} · ` : ''}{address || '未设置电脑地址'}</small>
            </div>
          </div>

          {error && <p className="alert-banner" role="alert">{error}</p>}

          <div className="conn-actions">
            {shouldShowReconnect(status, hasCredentials) && (
              <button type="button" className="btn-primary" disabled={busy} onClick={() => void onReconnect()}>
                重新连接
              </button>
            )}
            {status === 'connected' && (
              <button type="button" className="btn-secondary" disabled={busy} onClick={onDisconnect}>
                断开当前连接
              </button>
            )}
            <button type="button" className="btn-secondary" disabled={busy} onClick={onSwitchPc}>
              更换电脑 / 重新输入配对码
            </button>
            <button type="button" className="btn-danger-ghost" disabled={busy} onClick={onForget}>
              解除配对并清除本地授权
            </button>
          </div>
        </div>

        <p className="connect-foot">
          <Icon name="shield" className="ico-xs" />
          <span>重新启动电脑端服务后，原有授权会自动失效，需要重新输入新的 4 位配对码。</span>
        </p>
      </div>
    </div>
  );
}
