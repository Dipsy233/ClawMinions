import React, { useEffect, useRef, useState } from 'react';
import { Dialog } from '../../ui/Dialog';
import { Icon } from '@claw-web/components/Icons';
import { renderQrSvgPath } from './qrSvg';
import type { LanEndpointInput, LanEndpointStatus, LanStatus } from '../../bridge/types';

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
    return endpoints.map((endpoint) => ({
      id: endpoint.id,
      host: endpoint.host,
      port: String(endpoint.preferredPort ?? endpoint.port),
      pairingCode: '',
    }));
  }
  return [
    {
      id: newDraftId(),
      host: status?.interfaces?.[0]?.address || '',
      port: '',
      pairingCode: '',
    },
  ];
}

function endpointStatusFallback(status: LanStatus): LanEndpointStatus[] {
  return [
    {
      id: 'default',
      host: status.host || '',
      port: status.port ?? 0,
      addresses: status.addresses,
      pairing: status.pairing,
    },
  ];
}

export function buildLanPairingQrUrl(address: string, pairingCode?: string): string {
  const base = address.trim().replace(/\/+$/, '');
  if (!base) return '';
  if (!pairingCode) return base;
  return `${base}/?pair=${encodeURIComponent(pairingCode)}`;
}

export function LanAccessDialog({
  open,
  status,
  busy = false,
  error,
  onClose,
  onStart,
  onStop,
  onRefresh,
  onRotatePairing,
  onRevokeClient,
}: LanAccessDialogProps) {
  const [pending, setPending] = useState(false);
  const [localError, setLocalError] = useState('');
  const [notice, setNotice] = useState('');
  const [revokeId, setRevokeId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<EndpointDraft[]>(() => draftsFromStatus(status));
  const [selectedQrAddrByEndpoint, setSelectedQrAddrByEndpoint] = useState<Record<string, string>>({});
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
      setDrafts(draftsFromStatus(status));
    }
    if (status) previousEnabled.current = status.enabled;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, status]);

  if (!open) return null;

  const run = async (action: () => void | Promise<void>) => {
    if (working) return;
    setPending(true);
    setLocalError('');
    setNotice('');
    try {
      await action();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  const copy = async (text: string, msg = '已复制') => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(msg);
    } catch {
      setLocalError('未能复制，请选中文本手动复制。');
    }
  };

  const updateDraft = (id: string, patch: Partial<EndpointDraft>) => {
    setDrafts((current) => current.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };

  const startWithDrafts = async () => {
    if (!drafts.length) {
      setLocalError('请至少添加一个连接入口。');
      return;
    }
    const endpoints: LanEndpointInput[] = [];
    for (const draft of drafts) {
      if (!draft.host) {
        setLocalError('请选择每个连接入口使用的 IP 地址。');
        return;
      }
      const port = draft.port.trim() ? Number(draft.port) : undefined;
      if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
        setLocalError('端口必须是 0 到 65535 之间的整数。');
        return;
      }
      const pairingCode = draft.pairingCode.trim();
      if (pairingCode && !/^\d{4}$/.test(pairingCode)) {
        setLocalError('配对码需要是 4 位数字。');
        return;
      }
      endpoints.push({
        host: draft.host,
        ...(port === undefined ? {} : { port }),
        ...(pairingCode ? { pairingCode } : {}),
      });
    }
    await run(() => onStart(endpoints));
  };

  const addDraft = () => {
    const firstHost = status?.interfaces?.[0]?.address || '';
    setDrafts((current) => [...current, { id: newDraftId(), host: firstHost, port: '', pairingCode: '' }]);
  };

  const enabled = Boolean(status?.enabled);
  const endpoints = status?.endpoints?.length ? status.endpoints : status ? endpointStatusFallback(status) : [];
  const interfaces = status?.interfaces ?? [];
  const canListen = drafts.every(draft => interfaces.some(item => item.address === draft.host));

  return (
    <Dialog title="手机连接" className="lan-access-dialog" onClose={onClose}>
      <div className="modal-head lan-dialog-head">
        <div className="lan-head-copy">
          <strong>手机连接</strong>
          <span>让手机和电脑连接同一局域网</span>
        </div>
        <div className="lan-head-actions">
          <span className={`lan-state-pill ${enabled ? 'on' : ''}`}>
            <span className={`lan-status-dot ${enabled ? '' : 'off'}`} />
            {enabled ? '运行中' : '未开启'}
          </span>
          <button
            className="play-btn"
            type="button"
            disabled={working}
            onClick={() => void run(onRefresh)}
          >
            刷新状态
          </button>
          <button
            className={`play-btn lan-power-btn ${enabled ? 'off' : ''}`}
            type="button"
            disabled={working || !status || (!enabled && !canListen)}
            onClick={() => void (enabled ? run(onStop) : startWithDrafts())}
          >
            {enabled ? '关闭局域网访问' : '开启局域网访问'}
          </button>
        </div>
        <button className="icon-btn" aria-label="关闭手机连接" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>

      <div className="modal-body lan-dialog-body">
        {(localError || error) && (
          <p className="form-err" role="alert">
            {localError || error}
          </p>
        )}
        {notice && (
          <p className="lan-notice" role="status">
            {notice}
          </p>
        )}
        {!status && !error && <p role="status">正在读取连接状态…</p>}
        {status?.restoreError && <p className="form-err" role="alert">{status.restoreError}</p>}
        {status?.autoStart && !enabled && (
          <button type="button" className="play-btn" disabled={working} onClick={() => void run(onStop)}>
            取消下次自动开启
          </button>
        )}

        {!enabled && status && (
          <>
            <section className="lan-intro-card">
              <div className="lan-status-kicker">
                <span className="lan-status-dot off" />
                局域网访问未开启
              </div>
              <p>仅在可信网络开启。电脑会记住开关、IP 和端口，关闭访问不会撤销已配对设备。</p>
              {!interfaces.length && <p>未检测到可用 IPv4 地址，请连接局域网后刷新状态。</p>}
            </section>
            <div className="lan-config-list">
              {drafts.map((draft, index) => (
                <section className="lan-config-card" key={draft.id}>
                  <div className="lan-config-head">
                    <strong>连接入口 {index + 1}</strong>
                    {drafts.length > 1 && (
                      <button
                        className="lan-remove-btn"
                        type="button"
                        onClick={() => setDrafts((current) => current.filter((item) => item.id !== draft.id))}
                      >
                        移除
                      </button>
                    )}
                  </div>
                  <div className="lan-config-fields">
                    <label className="lan-field">
                      <span>IP 地址</span>
                      <select
                        className="finput"
                        value={draft.host}
                        onChange={(event) => updateDraft(draft.id, { host: event.target.value })}
                      >
                        {!interfaces.some(item => item.address === draft.host) && (
                          <option disabled value={draft.host}>{draft.host ? `${draft.host} · 不可用` : '请选择 IP 地址'}</option>
                        )}
                        {interfaces.map((item) => (
                          <option value={item.address} key={`${item.name}-${item.address}`}>
                            {item.name} · {item.address}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="lan-field">
                      <span>端口</span>
                      <input
                        className="finput"
                        inputMode="numeric"
                        type="text"
                        maxLength={5}
                        placeholder="默认 43125"
                        value={draft.port}
                        onChange={(event) =>
                          updateDraft(draft.id, { port: event.target.value.replace(/\D/g, '') })
                        }
                      />
                    </label>
                    <label className="lan-field">
                      <span>配对码</span>
                      <input
                        className="finput"
                        inputMode="numeric"
                        type="text"
                        maxLength={4}
                        placeholder="留空随机生成"
                        value={draft.pairingCode}
                        onChange={(event) =>
                          updateDraft(draft.id, { pairingCode: event.target.value.replace(/\D/g, '') })
                        }
                      />
                    </label>
                  </div>
                </section>
              ))}
            </div>
            <button className="lan-add-card" type="button" onClick={addDraft}>
              <Icon name="plus" />
              <span>添加连接入口</span>
            </button>
          </>
        )}

        {enabled && status && (
          <>
            <section className="lan-intro-card is-on">
              <div className="lan-status-kicker">
                <span className="lan-status-dot" />
                局域网访问已开启
              </div>
              <p>重启后自动开启。已配对手机可直接连接，刷新配对码不影响授权。新设备请扫码或输入地址和配对码。</p>
            </section>
            <div className="lan-live-list">
              {endpoints.map((endpoint) => {
                const expired = Boolean(endpoint.pairing && endpoint.pairing.expiresAt <= now);
                const seconds = endpoint.pairing
                  ? Math.max(0, Math.ceil((endpoint.pairing.expiresAt - now) / 1000))
                  : 0;
                const addressList = endpoint.addresses.length ? endpoint.addresses : status.addresses;
                const storedAddr = selectedQrAddrByEndpoint[endpoint.id];
                const activeAddress =
                  storedAddr && addressList.includes(storedAddr) ? storedAddr : addressList[0] ?? '';
                const pairCode = endpoint.pairing?.code ?? '';
                const qrUrl = activeAddress && pairCode ? buildLanPairingQrUrl(activeAddress, pairCode) : '';
                const qrSvg = (() => {
                  if (!qrUrl) return null;
                  try {
                    return renderQrSvgPath(qrUrl, { ecc: 'M', margin: 2 });
                  } catch {
                    return null;
                  }
                })();

                return (
                  <section className="lan-live-card" key={endpoint.id}>
                    <div className="lan-live-head">
                      <strong>{endpoint.host}</strong>
                      <span>端口 {endpoint.port}</span>
                    </div>
                    {endpoint.preferredPort && (
                      <p className="compact-note" role="status">
                        端口 {endpoint.preferredPort} 被占用，临时使用 {endpoint.port}。网页端换端口需重新配对；释放原端口后重新开启即可沿用原授权。
                      </p>
                    )}

                    <div
                      className="lan-qr-row"
                      style={{
                        display: 'flex',
                        gap: 14,
                        alignItems: 'stretch',
                        flexWrap: 'wrap',
                        marginTop: 9,
                      }}
                    >
                      <div style={{ flex: '1 1 240px', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                        <div className="lan-address-list" style={{ marginTop: 0 }}>
                          {addressList.map((address) => {
                            const isSelected = address === activeAddress && addressList.length > 1;
                            return (
                              <div
                                className={`lan-address-row ${isSelected ? 'is-selected' : ''}`}
                                key={address}
                                style={
                                  isSelected
                                    ? { border: '1px solid var(--accent-line)', background: 'var(--accent-soft)' }
                                    : undefined
                                }
                              >
                                {addressList.length > 1 ? (
                                  <button
                                    type="button"
                                    style={{ flex: 1, minWidth: 0, textAlign: 'left' }}
                                    onClick={() =>
                                      setSelectedQrAddrByEndpoint((prev) => ({
                                        ...prev,
                                        [endpoint.id]: address,
                                      }))
                                    }
                                    data-tip="点击切换右侧二维码为此网卡地址"
                                  >
                                    <code>{address}</code>
                                  </button>
                                ) : (
                                  <code>{address}</code>
                                )}
                                {addressList.length > 1 && (
                                  <button
                                    type="button"
                                    className={`play-btn ${isSelected ? 'active' : ''}`}
                                    onClick={() =>
                                      setSelectedQrAddrByEndpoint((prev) => ({
                                        ...prev,
                                        [endpoint.id]: address,
                                      }))
                                    }
                                    data-tip="生成该网卡 IP 的配对二维码"
                                  >
                                    {isSelected ? '当前码' : '显示码'}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="play-btn"
                                  onClick={() => void copy(address, '已复制连接地址')}
                                >
                                  复制
                                </button>
                              </div>
                            );
                          })}
                        </div>

                        <div className="lan-code-row" style={{ marginTop: 'auto' }}>
                          <div>
                            <span>配对码</span>
                            <code>{expired ? '已过期' : endpoint.pairing?.code ?? '暂无'}</code>
                            {endpoint.pairing && (
                              <small>
                                {expired
                                  ? '请生成新配对码'
                                  : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒后失效`}
                              </small>
                            )}
                          </div>
                          <div className="lan-code-actions">
                            <button
                              type="button"
                              className="play-btn"
                              disabled={expired || working || !endpoint.pairing}
                              onClick={() =>
                                endpoint.pairing && void copy(endpoint.pairing.code, '已复制 4 位配对码')
                              }
                            >
                              复制
                            </button>
                            <button
                              type="button"
                              className="play-btn"
                              disabled={working}
                              onClick={() => void run(() => onRotatePairing(endpoint.id))}
                            >
                              换一个
                            </button>
                          </div>
                        </div>
                      </div>

                      {qrSvg && (
                        <div
                          className="lan-qr-wrap"
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: 'center',
                            gap: 6,
                            flex: 'none',
                          }}
                        >
                          <div
                            className={`lan-qr-box ${expired ? 'is-expired' : ''}`}
                            style={{
                              position: 'relative',
                              width: 140,
                              height: 140,
                              padding: 8,
                              borderRadius: 'var(--r-l)',
                              background: '#ffffff',
                              boxShadow: '0 4px 16px #00000033',
                              overflow: 'hidden',
                            }}
                            data-tip={expired ? '配对码已过期，请点击刷新配对码' : `扫码一键配对：${qrUrl}`}
                          >
                            <svg
                              viewBox={`0 0 ${qrSvg.size} ${qrSvg.size}`}
                              width="100%"
                              height="100%"
                              shapeRendering="crispEdges"
                              role="img"
                              aria-label={`局域网配对二维码 ${activeAddress}`}
                            >
                              <rect width={qrSvg.size} height={qrSvg.size} fill="#ffffff" />
                              <path d={qrSvg.pathD} fill="#09090b" />
                            </svg>

                            {expired && (
                              <div
                                className="lan-qr-expired"
                                style={{
                                  position: 'absolute',
                                  inset: 0,
                                  background: 'rgba(15, 15, 18, 0.84)',
                                  backdropFilter: 'blur(3px)',
                                  display: 'flex',
                                  flexDirection: 'column',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  gap: 7,
                                  padding: 10,
                                  textAlign: 'center',
                                  color: '#f5f5f2',
                                }}
                              >
                                <span style={{ fontSize: 11.5, fontWeight: 600 }}>配对码已过期</span>
                                <button
                                  type="button"
                                  className="send-pill"
                                  style={{ padding: '4px 10px', fontSize: 11.5 }}
                                  disabled={working}
                                  onClick={() => void run(() => onRotatePairing(endpoint.id))}
                                >
                                  刷新配对码
                                </button>
                              </div>
                            )}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <small className="mono d" style={{ fontSize: 10.5 }}>
                              {activeAddress.replace(/^https?:\/\//, '')}
                            </small>
                            {!expired && qrUrl && (
                              <button
                                type="button"
                                className="pill-btn"
                                style={{ padding: '1px 6px', fontSize: 10.5 }}
                                onClick={() => void copy(qrUrl, '已复制一键配对链接')}
                                data-tip="复制含 ?pair= 配对码的一键连接链接"
                              >
                                复制链接
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
          </>
        )}
        {status && (enabled || status.clients.length > 0) && (
          <section className="lan-devices-section">
            <div className="lan-section-title">
              <strong>已配对设备</strong>
              <span>{status.clients.length}</span>
            </div>
            {!status.clients.length && <p className="compact-note">暂无已配对设备。</p>}
            {status.clients.map((client) => (
              <div className="modal-row lan-device-row" key={client.id}>
                <div className="grow">
                  <strong>{client.name || '手机设备'}</strong>
                  <div className="sub">
                    {client.expiresAt == null
                      ? `长期授权${client.pairedAt ? ` · ${new Date(client.pairedAt).toLocaleString()} 配对` : ''}`
                      : client.expiresAt <= now ? '授权已过期' : `授权有效至 ${new Date(client.expiresAt).toLocaleString()}`}
                  </div>
                </div>
                {revokeId === client.id ? (
                  <div className="discard-actions">
                    <button
                      type="button"
                      className="play-btn"
                      disabled={working}
                      onClick={() => setRevokeId(null)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="play-btn"
                      disabled={working}
                      onClick={() =>
                        void run(async () => {
                          await onRevokeClient(client.id);
                          setRevokeId(null);
                        })
                      }
                    >
                      确认撤销
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="play-btn"
                    disabled={working}
                    onClick={() => setRevokeId(client.id)}
                  >
                    撤销配对
                  </button>
                )}
              </div>
            ))}
          </section>
        )}
        <p className="compact-note lan-footnote">
          手机可查看当前会话、发送消息并访问工作区产物；模型和密钥仍在电脑上管理。
        </p>
      </div>
    </Dialog>
  );
}
