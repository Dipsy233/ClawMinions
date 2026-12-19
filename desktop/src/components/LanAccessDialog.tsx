import { useEffect, useRef, useState } from 'react';
import { Dialog } from './Dialog';
import { Icon } from './Icons';
import type { LanEndpointInput, LanEndpointStatus, LanStatus } from '../types/bridge';

export interface LanAccessDialogProps {
  open: boolean;
  status: LanStatus | null;
  busy?: boolean;
  error?: string;
  onClose: () => void;
  onStart: (endpoints: LanEndpointInput[]) => void | Promise<void>;
  onStop: () => void | Promise<void>;
  onRefresh: () => void | Promise<void>;
  onRotatePairing: (endpointId?: string) => void | Promise<void>;
  onRevokeClient: (clientId: string) => void | Promise<void>;
}

type EndpointDraft = { id: string; host: string; port: string; pairingCode: string };

let draftSequence = 0;
const newDraftId = () => `lan-endpoint-${++draftSequence}`;

function draftsFromStatus(status: LanStatus | null): EndpointDraft[] {
  const endpoints = status?.endpoints ?? [];
  if (endpoints.length) {
    return endpoints.map(endpoint => ({
      id: endpoint.id,
      host: endpoint.host || status?.interfaces?.[0]?.address || '0.0.0.0',
      port: endpoint.port ? String(endpoint.port) : '',
      pairingCode: endpoint.pairing?.code ?? endpoint.configuredPairingCode ?? '',
    }));
  }
  return [{
    id: newDraftId(),
    host: status?.interfaces?.[0]?.address || '0.0.0.0',
    port: '',
    pairingCode: '',
  }];
}

function endpointStatusFallback(status: LanStatus): LanEndpointStatus[] {
  return [{
    id: 'default',
    host: status.host || '0.0.0.0',
    port: status.port ?? 0,
    addresses: status.addresses,
    pairing: status.pairing,
  }];
}

export function LanAccessDialog({ open, status, busy = false, error, onClose, onStart, onStop, onRefresh, onRotatePairing, onRevokeClient }: LanAccessDialogProps) {
  const [pending, setPending] = useState(false);
  const [localError, setLocalError] = useState('');
  const [notice, setNotice] = useState('');
  const [revokeId, setRevokeId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<EndpointDraft[]>(() => draftsFromStatus(status));
  const [now, setNow] = useState(Date.now());
  const previousEnabled = useRef<boolean | undefined>(undefined);
  const working = busy || pending;

  useEffect(() => {
    if (!open) {
      previousEnabled.current = undefined;
      setRevokeId(null);
      setNotice('');
      setLocalError('');
      return;
    }
    if (status && (previousEnabled.current === undefined || (previousEnabled.current && !status.enabled))) {
      const nextDrafts = draftsFromStatus(status);
      if (previousEnabled.current && !status.enabled) {
        setDrafts(current => nextDrafts.map(next => {
          const previous = current.find(item => item.id === next.id);
          return previous
            ? { ...next, port: next.port || previous.port, pairingCode: next.pairingCode || previous.pairingCode }
            : next;
        }));
      } else {
        setDrafts(nextDrafts);
      }
    }
    if (status) previousEnabled.current = status.enabled;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, status]);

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

  const updateDraft = (id: string, patch: Partial<EndpointDraft>) => {
    setDrafts(current => current.map(item => item.id === id ? { ...item, ...patch } : item));
  };

  const startWithDrafts = async () => {
    if (!drafts.length) { setLocalError('请至少添加一个连接入口。'); return; }
    const endpoints: LanEndpointInput[] = [];
    for (const draft of drafts) {
      if (!draft.host) { setLocalError('请选择每个连接入口使用的 IP 地址。'); return; }
      const port = draft.port.trim() ? Number(draft.port) : undefined;
      if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
        setLocalError('端口必须是 0 到 65535 之间的整数。'); return;
      }
      const pairingCode = draft.pairingCode.trim();
      if (pairingCode && !/^\d{4}$/.test(pairingCode)) {
        setLocalError('配对码需要是 4 位数字。'); return;
      }
      endpoints.push({ host: draft.host, ...(port === undefined ? {} : { port }), ...(pairingCode ? { pairingCode } : {}) });
    }
    await run(() => onStart(endpoints));
  };

  const addDraft = () => {
    const firstHost = status?.interfaces?.[0]?.address || '0.0.0.0';
    setDrafts(current => [...current, { id: newDraftId(), host: firstHost, port: '', pairingCode: '' }]);
  };

  const enabled = Boolean(status?.enabled);
  const endpoints = status?.endpoints?.length ? status.endpoints : (status ? endpointStatusFallback(status) : []);
  const interfaces = status?.interfaces ?? [];
  const interfaceOptions = interfaces.length ? interfaces : [{ name: '自动', address: '0.0.0.0' }];

  return <Dialog title="手机连接" className="lan-access-dialog" onClose={onClose}>
    <div className="modal-head lan-dialog-head">
      <div className="lan-head-copy"><strong>手机连接</strong><span>让手机和电脑连接同一局域网</span></div>
      <span className="grow" />
      <div className="lan-head-actions">
        <span className={`lan-state-pill ${enabled ? 'on' : ''}`}><span className="lan-toggle-dot" />{enabled ? '已开启' : '未开启'}</span>
        <button className="play-btn lan-refresh-btn" type="button" disabled={working || !status} onClick={() => void run(onRefresh)}>刷新状态</button>
        <button className={`play-btn lan-power-btn ${enabled ? 'off' : ''}`} type="button" disabled={working || !status} onClick={() => void (enabled ? run(onStop) : startWithDrafts())}>{enabled ? '关闭局域网访问' : '开启局域网访问'}</button>
      </div>
      <button className="icon-btn" aria-label="关闭手机连接" onClick={onClose}><Icon name="x" /></button>
    </div>
    <div className="modal-body lan-dialog-body">
      {(localError || error) && <p className="form-err" role="alert">{localError || error}</p>}
      {notice && <p className="lan-notice" role="status">{notice}</p>}
      {!status && <p role="status">正在读取连接状态…</p>}

      {!enabled && status && <>
        <section className="lan-intro-card">
          <div className="lan-status-kicker"><span className="lan-status-dot off" />局域网访问未开启</div>
          <p>为每张网卡添加一个连接入口。端口和配对码留空时会自动生成。</p>
        </section>
        <div className="lan-config-list">
          {drafts.map((draft, index) => <section className="lan-config-card" key={draft.id}>
            <div className="lan-config-head">
              <strong>连接入口 {index + 1}</strong>
              {drafts.length > 1 && <button className="lan-remove-btn" type="button" onClick={() => setDrafts(current => current.filter(item => item.id !== draft.id))}>移除</button>}
            </div>
            <div className="lan-config-fields">
              <label className="lan-field"><span>IP 地址</span>
                <select className="finput" value={draft.host} onChange={event => updateDraft(draft.id, { host: event.target.value })}>
                  {interfaceOptions.map(item => <option value={item.address} key={`${item.name}-${item.address}`}>{item.name} · {item.address}</option>)}
                </select>
              </label>
              <label className="lan-field"><span>端口</span>
                <input className="finput" inputMode="numeric" type="text" maxLength={5} placeholder="留空自动生成" value={draft.port} onChange={event => updateDraft(draft.id, { port: event.target.value.replace(/\D/g, '') })} />
              </label>
              <label className="lan-field"><span>配对码</span>
                <input className="finput" inputMode="numeric" type="text" maxLength={4} placeholder="留空随机生成" value={draft.pairingCode} onChange={event => updateDraft(draft.id, { pairingCode: event.target.value.replace(/\D/g, '') })} />
              </label>
            </div>
          </section>)}
        </div>
        <button className="lan-add-card" type="button" onClick={addDraft}><Icon name="plus" /><span>添加连接入口</span></button>
      </>}

      {enabled && status && <>
        <section className="lan-intro-card is-on">
          <div className="lan-status-kicker"><span className="lan-status-dot" />局域网访问已开启</div>
          <p>手机和电脑连接同一局域网后，使用下面任意一组地址和配对码连接。</p>
        </section>
        <div className="lan-live-list">
          {endpoints.map(endpoint => {
            const expired = Boolean(endpoint.pairing && endpoint.pairing.expiresAt <= now);
            const seconds = endpoint.pairing ? Math.max(0, Math.ceil((endpoint.pairing.expiresAt - now) / 1000)) : 0;
            return <section className="lan-live-card" key={endpoint.id}>
              <div className="lan-live-head"><strong>{endpoint.host === '0.0.0.0' ? '所有局域网网卡' : endpoint.host}</strong><span>端口 {endpoint.port}</span></div>
              <div className="lan-address-list">
                {(endpoint.addresses.length ? endpoint.addresses : status.addresses).map(address => <div className="lan-address-row" key={address}>
                  <code>{address}</code><button className="play-btn" onClick={() => void copy(address)}>复制</button>
                </div>)}
              </div>
              <div className="lan-code-row">
                <div><span>配对码</span><code>{expired ? '已过期' : (endpoint.pairing?.code ?? '暂无')}</code>{endpoint.pairing && <small>{expired ? '请生成新配对码' : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒后失效`}</small>}</div>
                <div className="lan-code-actions">
                  <button className="play-btn" disabled={expired || working || !endpoint.pairing} onClick={() => endpoint.pairing && void copy(endpoint.pairing.code)}>复制</button>
                  <button className="play-btn" disabled={working} onClick={() => void run(() => onRotatePairing(endpoint.id))}>换一个</button>
                </div>
              </div>
            </section>;
          })}
        </div>

        <section className="lan-devices-section">
          <div className="lan-section-title"><strong>已配对设备</strong><span>{status.clients.length}</span></div>
          {!status.clients.length && <p className="compact-note">暂无已配对设备。</p>}
          {status.clients.map(client => <div className="modal-row lan-device-row" key={client.id}>
            <div className="grow"><strong>{client.name || '手机设备'}</strong><div className="sub">{client.expiresAt <= now ? '授权已过期' : `授权有效至 ${new Date(client.expiresAt).toLocaleString()}`}</div></div>
            {revokeId === client.id ? <div className="discard-actions"><button className="play-btn" disabled={working} onClick={() => setRevokeId(null)}>取消</button><button className="play-btn" disabled={working} onClick={() => void run(async () => { await onRevokeClient(client.id); setRevokeId(null); })}>确认撤销</button></div> : <button className="play-btn" disabled={working} onClick={() => setRevokeId(client.id)}>撤销配对</button>}
          </div>)}
        </section>
      </>}
      <p className="compact-note lan-footnote">手机可查看当前会话、发送消息并访问工作区产物；模型和密钥仍在电脑上管理。</p>
    </div>
  </Dialog>;
}
