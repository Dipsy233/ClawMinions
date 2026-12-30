import { useEffect, useState } from 'react';
import type { LimitsConfig } from '../../types/lan';
import { Icon } from '@claw-web/components/Icons';

export interface LimitsSettingsPanelProps {
  connected: boolean;
  /** Stable workspace identity; changing sessions in the same workspace must not reset drafts. */
  scopeKey?: string;
  limits: LimitsConfig;
  onRefresh: () => Promise<LimitsConfig>;
  onSave: (patch: LimitsConfig, persist: boolean) => Promise<LimitsConfig>;
  onBack: () => void;
}

const RETRY_DEFAULTS = {
  maxConcurrent: 5,
  maxTokens: 0,
  maxMinions: 0,
  maxSteps: 0,
  maxTurns: 0,
  maxRetries: 2,
  requestTimeoutSec: 300,
  streamIdleTimeoutSec: 90,
  retryBaseDelayMs: 1000,
  maxRetryDelaySec: 30,
} as const;

const msToSec = (ms: number | undefined, fallbackSec: number): number =>
  ms && Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.round(ms / 1000)) : fallbackSec;

export function LimitsSettingsPanel({
  connected,
  scopeKey = '',
  limits,
  onRefresh,
  onSave,
  onBack,
}: LimitsSettingsPanelProps) {
  const [maxConcurrent, setMaxConcurrent] = useState(String(limits.limits?.maxConcurrent ?? RETRY_DEFAULTS.maxConcurrent));
  const [maxTokens, setMaxTokens] = useState(String(limits.limits?.maxTokens ?? RETRY_DEFAULTS.maxTokens));
  const [maxMinions, setMaxMinions] = useState(String(limits.limits?.maxMinions ?? RETRY_DEFAULTS.maxMinions));
  const [maxSteps, setMaxSteps] = useState(String(limits.maxSteps ?? RETRY_DEFAULTS.maxSteps));
  const [maxTurns, setMaxTurns] = useState(String(limits.limits?.maxTurns ?? RETRY_DEFAULTS.maxTurns));
  const [maxRetries, setMaxRetries] = useState(String(limits.maxRetries ?? RETRY_DEFAULTS.maxRetries));
  const [reqTimeoutSec, setReqTimeoutSec] = useState(String(msToSec(limits.requestTimeoutMs, RETRY_DEFAULTS.requestTimeoutSec)));
  const [idleTimeoutSec, setIdleTimeoutSec] = useState(String(msToSec(limits.streamIdleTimeoutMs, RETRY_DEFAULTS.streamIdleTimeoutSec)));
  const [retryBaseDelayMs, setRetryBaseDelayMs] = useState(String(limits.retryBaseDelayMs ?? RETRY_DEFAULTS.retryBaseDelayMs));
  const [maxRetryDelaySec, setMaxRetryDelaySec] = useState(String(msToSec(limits.maxRetryDelayMs, RETRY_DEFAULTS.maxRetryDelaySec)));

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const applyFromConfig = (cfg: LimitsConfig) => {
    setMaxConcurrent(String(cfg.limits?.maxConcurrent ?? RETRY_DEFAULTS.maxConcurrent));
    setMaxTokens(String(cfg.limits?.maxTokens ?? RETRY_DEFAULTS.maxTokens));
    setMaxMinions(String(cfg.limits?.maxMinions ?? RETRY_DEFAULTS.maxMinions));
    setMaxSteps(String(cfg.maxSteps ?? RETRY_DEFAULTS.maxSteps));
    setMaxTurns(String(cfg.limits?.maxTurns ?? RETRY_DEFAULTS.maxTurns));
    setMaxRetries(String(cfg.maxRetries ?? RETRY_DEFAULTS.maxRetries));
    setReqTimeoutSec(String(msToSec(cfg.requestTimeoutMs, RETRY_DEFAULTS.requestTimeoutSec)));
    setIdleTimeoutSec(String(msToSec(cfg.streamIdleTimeoutMs, RETRY_DEFAULTS.streamIdleTimeoutSec)));
    setRetryBaseDelayMs(String(cfg.retryBaseDelayMs ?? RETRY_DEFAULTS.retryBaseDelayMs));
    setMaxRetryDelaySec(String(msToSec(cfg.maxRetryDelayMs, RETRY_DEFAULTS.maxRetryDelaySec)));
  };

  useEffect(() => {
    applyFromConfig(limits);
  }, [limits]);

  useEffect(() => {
    if (!connected) return;
    let alive = true;
    setLoading(true);
    void onRefresh()
      .then(data => { if (alive && data) applyFromConfig(data); })
      .catch(err => { if (alive) setError(err instanceof Error ? err.message : String(err)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [connected, scopeKey, onRefresh]);

  function resetDefaults() {
    setMaxConcurrent(String(RETRY_DEFAULTS.maxConcurrent));
    setMaxTokens(String(RETRY_DEFAULTS.maxTokens));
    setMaxMinions(String(RETRY_DEFAULTS.maxMinions));
    setMaxSteps(String(RETRY_DEFAULTS.maxSteps));
    setMaxTurns(String(RETRY_DEFAULTS.maxTurns));
    setMaxRetries(String(RETRY_DEFAULTS.maxRetries));
    setReqTimeoutSec(String(RETRY_DEFAULTS.requestTimeoutSec));
    setIdleTimeoutSec(String(RETRY_DEFAULTS.streamIdleTimeoutSec));
    setRetryBaseDelayMs(String(RETRY_DEFAULTS.retryBaseDelayMs));
    setMaxRetryDelaySec(String(RETRY_DEFAULTS.maxRetryDelaySec));
    setNotice('已填入推荐默认值，点击下方保存生效');
  }

  async function handleSave(persist: boolean) {
    if (!connected || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const nextTokens = Math.max(0, Math.floor(Number(maxTokens) || 0));
      const nextConcurrent = Math.max(1, Math.floor(Number(maxConcurrent) || RETRY_DEFAULTS.maxConcurrent));
      const nextMinions = Math.max(0, Math.floor(Number(maxMinions) || 0));
      const nextSteps = Math.max(0, Math.floor(Number(maxSteps) || 0));
      const nextTurns = Math.max(0, Math.floor(Number(maxTurns) || 0));
      const parsedRetries = Number(maxRetries);
      const nextRetries = Number.isFinite(parsedRetries)
        ? Math.max(0, Math.min(20, Math.floor(parsedRetries)))
        : RETRY_DEFAULTS.maxRetries;
      const nextReqSec = Math.max(5, Math.floor(Number(reqTimeoutSec) || RETRY_DEFAULTS.requestTimeoutSec));
      const nextIdleSec = Math.max(5, Math.floor(Number(idleTimeoutSec) || RETRY_DEFAULTS.streamIdleTimeoutSec));
      const nextBaseMs = Math.max(100, Math.floor(Number(retryBaseDelayMs) || RETRY_DEFAULTS.retryBaseDelayMs));
      const nextMaxRetrySec = Math.max(1, Math.floor(Number(maxRetryDelaySec) || RETRY_DEFAULTS.maxRetryDelaySec));

      const updated = await onSave(
        {
          limits: {
            ...(nextTokens !== (limits.limits?.maxTokens ?? RETRY_DEFAULTS.maxTokens) ? { maxTokens: nextTokens } : {}),
            maxConcurrent: nextConcurrent,
            maxMinions: nextMinions,
            maxTurns: nextTurns,
          },
          maxSteps: nextSteps,
          maxRetries: nextRetries,
          requestTimeoutMs: nextReqSec * 1000,
          streamIdleTimeoutMs: nextIdleSec * 1000,
          retryBaseDelayMs: nextBaseMs,
          maxRetryDelayMs: Math.max(nextBaseMs, nextMaxRetrySec * 1000),
        },
        persist,
      );
      applyFromConfig(updated);
      setNotice(persist ? '已保存为电脑端默认设置（limits.json）' : '已仅对本次运行生效');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="page-shell">
      <header className="nav-bar">
        <button type="button" className="nav-icon-btn" onClick={onBack} aria-label="返回">
          <Icon name="back" />
        </button>
        <div className="nav-title-block">
          <strong>运行并发、预算与重试</strong>
          <small>对应 PC 端 /budget 与 limits.json</small>
        </div>
        <div className="nav-actions">
          <button type="button" className="nav-icon-btn" onClick={resetDefaults} aria-label="恢复默认">
            <Icon name="refresh" className={`ico ${loading ? 'is-spin' : ''}`} />
          </button>
        </div>
      </header>

      <div className="page-scroll settings-body">
        {!connected && <p className="alert-banner" role="alert">请先连接电脑工作台后再调整运行上限。</p>}
        {error && <p className="alert-banner" role="alert">{error}</p>}
        {notice && <p className="success-banner" role="status">{notice}</p>}

        <section className="settings-section">
          <div className="section-label">
            <span>并发与资源预算</span>
          </div>
          <div className="settings-card">
            <div className="form-field-pad">
              <label className="form-label" htmlFor="lim-concurrent">最大并发请求数 (maxConcurrent)</label>
              <input
                id="lim-concurrent"
                className="mobile-input mono"
                type="number"
                inputMode="numeric"
                min={1}
                value={maxConcurrent}
                onChange={e => setMaxConcurrent(e.target.value)}
              />
              <small className="field-sub">所有成员的模型请求统一进入全局先到先得（FIFO）队列，按此上限并发顺序执行（不阻塞成员并行读文件与本地工具执行）。</small>
            </div>
            <div className="settings-divider" />
            <div className="form-field-pad">
              <div className="form-grid-2">
                <div>
                  <label className="form-label" htmlFor="lim-tokens">Token 上限 (0=不限)</label>
                  <input
                    id="lim-tokens"
                    className="mobile-input mono"
                    type="number"
                    inputMode="numeric"
                    min={0}
                    value={maxTokens}
                    onChange={e => setMaxTokens(e.target.value)}
                  />
                </div>
                <div>
                  <label className="form-label" htmlFor="lim-minions">成员上限 (0=不限)</label>
                  <input
                    id="lim-minions"
                    className="mobile-input mono"
                    type="number"
                    inputMode="numeric"
                    min={0}
                    value={maxMinions}
                    onChange={e => setMaxMinions(e.target.value)}
                  />
                </div>
              </div>
            </div>
          </div>
        </section>

        <section className="settings-section">
          <div className="section-label">
            <span>请求超时与自动重试</span>
            <button type="button" className="inline-link-btn" onClick={resetDefaults}>
              恢复默认
            </button>
          </div>
          <div className="settings-card">
            <div className="form-field-pad">
              <div className="form-grid-2">
                <div>
                  <label className="form-label" htmlFor="lim-retries">最大重试次数 (0-20)</label>
                  <input
                    id="lim-retries"
                    className="mobile-input mono"
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={20}
                    value={maxRetries}
                    onChange={e => setMaxRetries(e.target.value)}
                  />
                </div>
                <div>
                  <label className="form-label" htmlFor="lim-req-to">单次请求超时 (秒)</label>
                  <input
                    id="lim-req-to"
                    className="mobile-input mono"
                    type="number"
                    inputMode="numeric"
                    min={5}
                    value={reqTimeoutSec}
                    onChange={e => setReqTimeoutSec(e.target.value)}
                  />
                </div>
              </div>
            </div>
            <div className="settings-divider" />
            <div className="form-field-pad">
              <div className="form-grid-2">
                <div>
                  <label className="form-label" htmlFor="lim-idle-to">流式空闲超时 (秒)</label>
                  <input
                    id="lim-idle-to"
                    className="mobile-input mono"
                    type="number"
                    inputMode="numeric"
                    min={5}
                    value={idleTimeoutSec}
                    onChange={e => setIdleTimeoutSec(e.target.value)}
                  />
                </div>
                <div>
                  <label className="form-label" htmlFor="lim-base-delay">基础重试退避 (ms)</label>
                  <input
                    id="lim-base-delay"
                    className="mobile-input mono"
                    type="number"
                    inputMode="numeric"
                    min={100}
                    value={retryBaseDelayMs}
                    onChange={e => setRetryBaseDelayMs(e.target.value)}
                  />
                </div>
              </div>
            </div>
            <div className="settings-divider" />
            <div className="form-field-pad">
              <label className="form-label" htmlFor="lim-max-delay">最大重试退避上限 (秒)</label>
              <input
                id="lim-max-delay"
                className="mobile-input mono"
                type="number"
                inputMode="numeric"
                min={1}
                value={maxRetryDelaySec}
                onChange={e => setMaxRetryDelaySec(e.target.value)}
              />
            </div>
          </div>
        </section>

        <section className="settings-section">
          <div className="section-label">
            <span>高级运行限制（0 = 不限）</span>
          </div>
          <div className="settings-card">
            <div className="form-field-pad">
              <div className="form-grid-2">
                <div>
                  <label className="form-label" htmlFor="lim-max-steps">单次唤醒最大步数 (maxSteps)</label>
                  <input
                    id="lim-max-steps"
                    className="mobile-input mono"
                    type="number"
                    inputMode="numeric"
                    min={0}
                    value={maxSteps}
                    onChange={e => setMaxSteps(e.target.value)}
                  />
                  <small className="form-hint">默认 0 不限；仅测试或防长链路时特调（旧配置 20 可改 0）。</small>
                </div>
                <div>
                  <label className="form-label" htmlFor="lim-max-turns">全局最大唤醒轮次 (maxTurns)</label>
                  <input
                    id="lim-max-turns"
                    className="mobile-input mono"
                    type="number"
                    inputMode="numeric"
                    min={0}
                    value={maxTurns}
                    onChange={e => setMaxTurns(e.target.value)}
                  />
                  <small className="form-hint">默认 0 不限；整次任务累计唤醒上限，区别于压缩请求次数。</small>
                </div>
              </div>
            </div>
          </div>
        </section>

        <div className="form-submit-row">
          <button
            type="button"
            className="btn-secondary"
            disabled={!connected || saving}
            onClick={() => void handleSave(false)}
          >
            仅本次生效
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={!connected || saving}
            onClick={() => void handleSave(true)}
          >
            {saving ? '保存中…' : '保存为默认'}
          </button>
        </div>
      </div>
    </div>
  );
}
