import type { ConnectionStatus } from '../../types/lan';

export function ConnectionNotice({ status, onRetry }: { status: ConnectionStatus; onRetry?: () => void }) {
  if (status === 'connected' || status === 'unauthorized') return null;
  return (
    <div className="offline-strip" role="status">
      <span>{status === 'connecting' ? '同步会话中…' : status === 'reconnecting' ? '连接中断 · 自动重连中' : '未连接'} · 暂停发送</span>
      {onRetry && status !== 'connecting' && <button type="button" onClick={onRetry}>重连</button>}
    </div>
  );
}
