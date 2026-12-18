import { useEffect, useState } from 'react';
import { Dialog } from './Dialog';
import { Icon } from './Icons';
import type { LanStatus } from '../types/bridge';

export interface LanAccessDialogProps {
  open: boolean;
  status: LanStatus | null;
  busy?: boolean;
  error?: string;
  onClose: () => void;
  onStart: () => void | Promise<void>;
  onStop: () => void | Promise<void>;
  onRefresh: () => void | Promise<void>;
  onRotatePairing: () => void | Promise<void>;
  onRevokeClient: (clientId: string) => void | Promise<void>;
}

export function LanAccessDialog({ open, status, busy = false, error, onClose, onStart, onStop, onRefresh, onRotatePairing, onRevokeClient }: LanAccessDialogProps) {
  const [pending, setPending] = useState(false);
  const [localError, setLocalError] = useState('');
  const [notice, setNotice] = useState('');
  const [revokeId, setRevokeId] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const working = busy || pending;
  useEffect(() => {
    if (!open) { setRevokeId(null); setNotice(''); setLocalError(''); return; }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open]);
  if (!open) return null;
  const run = async (action: () => void | Promise<void>) => {
    if (working) return;
    setPending(true); setLocalError(''); setNotice('');
    try { await action(); }
    catch (err) { setLocalError(err instanceof Error ? err.message : String(err)); }
    finally { setPending(false); }
  };
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); setNotice('已复制'); }
    catch { setLocalError('未能复制，请选中文本手动复制。'); }
  };
  const addresses = status?.addresses ?? [];
  const expired = Boolean(status?.pairing && status.pairing.expiresAt <= now);
  const seconds = status?.pairing ? Math.max(0, Math.ceil((status.pairing.expiresAt - now) / 1000)) : 0;

  return <Dialog title="手机连接" className="lan-access-dialog" onClose={onClose}>
    <div className="modal-head"><strong>手机连接</strong><span className="grow" />
      <button className="icon-btn" aria-label="关闭手机连接" onClick={onClose}><Icon name="x" /></button>
    </div>
    <div className="modal-body">
      <p>让手机和电脑连接同一局域网，然后在手机应用的连接页输入以下地址和配对码。</p>
      <p role="status">{status ? (status.enabled ? '局域网访问已开启' : '局域网访问未开启') : '正在读取连接状态…'}</p>
      {(localError || error) && <p className="form-err" role="alert">{localError || error}</p>}
      {notice && <p role="status">{notice}</p>}
      <div className="compact-actions">
        {status && !status.enabled && <button className="send-pill" data-initial-focus disabled={working} onClick={() => void run(onStart)}>{working ? '处理中…' : '开启局域网访问'}</button>}
        {status?.enabled && <button className="play-btn" disabled={working} onClick={() => void run(onStop)}>停止局域网访问</button>}
        <button className="play-btn" disabled={working} onClick={() => void run(onRefresh)}>刷新状态</button>
      </div>
      {status?.enabled && <>
        <h3>电脑地址</h3>
        {addresses.length ? addresses.map(address => <div className="modal-row" key={address}>
          <code className="grow" style={{ overflowWrap: 'anywhere', userSelect: 'text' }}>{address}</code>
          <button className="play-btn" onClick={() => void copy(address)} aria-label={`复制地址 ${address}`}>复制</button>
        </div>) : <p>未找到可用的局域网地址。请检查电脑的网络连接，再刷新状态。{status.port ? `当前监听端口：${status.port}。` : ''}</p>}
        <h3>4 位配对码</h3>
        {status.pairing ? <>
          <p><code style={{ fontSize: 28, letterSpacing: '0.26em', fontWeight: 700, userSelect: 'text' }}>{expired ? '已过期' : status.pairing.code}</code></p>
          <p role="status">{expired ? '生成新配对码后再连接手机。' : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒后失效。`}</p>
          <button className="play-btn" disabled={expired || working} onClick={() => void copy(status.pairing!.code)}>复制配对码</button>
        </> : <p>暂无配对码，请生成新的配对码。</p>}
        <button className="play-btn" disabled={working} onClick={() => void run(onRotatePairing)}>生成新配对码</button>
        <p className="compact-note">新配对码会使旧码失效，已配对手机可继续使用。只向你信任的设备提供配对码。</p>
      </>}
      {status && <>
        <h3>已配对设备 · {status.clients.length}</h3>
        {!status.clients.length && <p className="compact-note">暂无已配对设备。</p>}
        {status.clients.map(client => <div className="modal-row" key={client.id}>
          <div className="grow"><strong>{client.name || '手机设备'}</strong><div className="sub">{client.expiresAt <= now ? '授权已过期' : `授权有效至 ${new Date(client.expiresAt).toLocaleString()}`}</div></div>
          {revokeId === client.id ? <div className="discard-actions">
            <button className="play-btn" disabled={working} onClick={() => setRevokeId(null)}>取消</button>
            <button className="play-btn" disabled={working} onClick={() => void run(async () => { await onRevokeClient(client.id); setRevokeId(null); })}>确认撤销</button>
          </div> : <button className="play-btn" disabled={working} onClick={() => setRevokeId(client.id)}>撤销配对</button>}
        </div>)}
      </>}
      <p className="compact-note">手机可查看当前会话、发送消息并访问工作区产物；模型和密钥仍在电脑上管理。停止访问后，手机将无法继续连接。</p>
    </div>
  </Dialog>;
}
