import { useEffect, useState } from 'react';
import type { CompactConfig, CompactSettings } from '../../types/lan';
import { Icon } from '@claw-web/components/Icons';

export interface CompactSettingsPanelProps {
  connected: boolean;
  /** Workspace identity, used to reload layered project settings after a workspace switch. */
  scopeKey?: string;
  onLoad: () => Promise<CompactSettings>;
  onSave: (scope: 'global' | 'project', value: Partial<CompactConfig>) => Promise<CompactSettings>;
  onBack: () => void;
}

const COMPACT_DEFAULTS: CompactConfig = {
  enabled: true,
  thresholdPercent: 90,
  maxRequests: 0,
};

export function CompactSettingsPanel({
  connected,
  scopeKey = '',
  onLoad,
  onSave,
  onBack,
}: CompactSettingsPanelProps) {
  const [data, setData] = useState<CompactSettings | null>(null);
  const [scope, setScope] = useState<'global' | 'project'>('project');
  const [draft, setDraft] = useState<Partial<CompactConfig>>({});
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!connected) return;
    let alive = true;
    setLoading(true);
    setError('');
    void onLoad()
      .then(res => {
        if (!alive) return;
        const initial = res.projectFile && res.projectFile === res.globalFile ? 'global' : 'project';
        setData(res);
        setScope(initial);
        setDraft(res[initial] ?? {});
      })
      .catch(err => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [connected, scopeKey, onLoad]);

  const isProject = scope === 'project';
  const sameFile = Boolean(data?.projectFile && data.projectFile === data.globalFile);
  const effective: CompactConfig = {
    ...COMPACT_DEFAULTS,
    ...(data?.global ?? {}),
    ...draft,
  };
  const valid =
    Number.isInteger(effective.thresholdPercent) &&
    effective.thresholdPercent >= 1 &&
    effective.thresholdPercent <= 100 &&
    Number.isSafeInteger(effective.maxRequests) &&
    effective.maxRequests >= 0;

  function switchScope(next: 'global' | 'project') {
    if (next === scope || !data) return;
    setScope(next);
    setDraft(data[next] ?? {});
    setError('');
    setNotice('');
  }

  async function handleSave() {
    if (!connected || !valid || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const updated = await onSave(scope, draft);
      setData(updated);
      setDraft(updated[scope] ?? draft);
      setNotice(`${isProject ? '项目' : '全局'}上下文压缩设置已保存，将在成员下次唤醒时生效`);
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
          <strong>上下文自动压缩</strong>
          <small>对应 PC 端 /compact · 成员下次唤醒生效</small>
        </div>
      </header>

      <div className="page-scroll settings-body">
        {!connected && <p className="alert-banner" role="alert">请先连接电脑工作台后再配置上下文压缩。</p>}
        {error && <p className="alert-banner" role="alert">{error}</p>}
        {notice && <p className="success-banner" role="status">{notice}</p>}

        {loading && !data ? (
          <div className="empty-card"><p>正在读取电脑端压缩设置…</p></div>
        ) : data ? (
          <>
            <section className="settings-section">
              <div className="section-label">
                <span>生效范围</span>
                <button
                  type="button"
                  className="inline-link-btn"
                  disabled={saving}
                  onClick={() => {
                    setDraft(isProject ? {} : { ...COMPACT_DEFAULTS });
                    setNotice(isProject ? '已设为全部继承全局，保存后生效' : '已填入默认值，保存后生效');
                  }}
                >
                  {isProject ? '全部继承全局' : '恢复默认'}
                </button>
              </div>
              <div className="settings-seg is-two">
                <button
                  type="button"
                  className={`settings-seg-btn ${isProject ? 'is-on' : ''}`}
                  disabled={sameFile}
                  onClick={() => switchScope('project')}
                >
                  <span>当前项目</span>
                  <em>仅覆盖当前工作区</em>
                </button>
                <button
                  type="button"
                  className={`settings-seg-btn ${!isProject ? 'is-on' : ''}`}
                  onClick={() => switchScope('global')}
                >
                  <span>全局默认</span>
                  <em>所有项目共享</em>
                </button>
              </div>
            </section>

            <section className="settings-section">
              <div className="settings-card">
                <div className="settings-row">
                  <div className="settings-copy">
                    <strong>
                      自动压缩
                      {isProject && draft.enabled === undefined && <span className="pill-tag">继承</span>}
                    </strong>
                    <small>达到以下任一阈值时，成员会自动总结早期历史释放上下文空间。</small>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={effective.enabled}
                    aria-label="自动压缩"
                    className={`settings-switch ${effective.enabled ? 'is-on' : ''}`}
                    onClick={() => setDraft(prev => ({ ...prev, enabled: !effective.enabled }))}
                  >
                    <span className="settings-switch-thumb" aria-hidden="true" />
                  </button>
                </div>

                <div className="settings-divider" />

                <div className="form-field-pad">
                  <label className="form-label" htmlFor="cmp-threshold">
                    窗口占用阈值 (1-100%)
                    {isProject && draft.thresholdPercent === undefined && <span className="pill-tag">继承</span>}
                  </label>
                  <input
                    id="cmp-threshold"
                    className="mobile-input mono"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={100}
                    disabled={!effective.enabled}
                    value={Number.isFinite(effective.thresholdPercent) ? effective.thresholdPercent : ''}
                    onChange={e => setDraft(prev => ({ ...prev, thresholdPercent: e.target.valueAsNumber }))}
                  />
                  <small className="field-sub">按模型上下文窗口估算占用比触发（需配置模型上下文窗口）。</small>
                </div>

                <div className="settings-divider" />

                <div className="form-field-pad">
                  <label className="form-label" htmlFor="cmp-requests">
                    累计请求次数触发 (0=关闭)
                    {isProject && draft.maxRequests === undefined && <span className="pill-tag">继承</span>}
                  </label>
                  <input
                    id="cmp-requests"
                    className="mobile-input mono"
                    type="number"
                    inputMode="numeric"
                    min={0}
                    disabled={!effective.enabled}
                    value={Number.isFinite(effective.maxRequests) ? effective.maxRequests : ''}
                    onChange={e => setDraft(prev => ({ ...prev, maxRequests: e.target.valueAsNumber }))}
                  />
                  <small className="field-sub">每个成员独立计数，成功压缩一次后自动清零。</small>
                </div>
              </div>
            </section>

            {!valid && (
              <p className="alert-banner" role="alert">
                窗口阈值须为 1~100 的整数，请求次数须为非负整数。
              </p>
            )}

            <button
              type="button"
              className="btn-primary new-session-btn"
              disabled={!connected || !valid || saving}
              onClick={() => void handleSave()}
            >
              {saving ? '保存中…' : isProject ? '保存当前项目压缩设置' : '保存全局压缩设置'}
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}
