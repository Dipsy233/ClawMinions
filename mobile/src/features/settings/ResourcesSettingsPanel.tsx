import { useEffect, useState } from 'react';
import type { ResourceStatusSummary } from '../../types/lan';
import { Icon } from '@claw-web/components/Icons';

export interface ResourcesSettingsPanelProps {
  connected: boolean;
  /** Reload project-scoped resources when the active workspace changes. */
  scopeKey?: string;
  resources: ResourceStatusSummary | null;
  onRefresh: () => Promise<ResourceStatusSummary | null>;
  onToggle: (kind: 'plugin' | 'mcp' | 'skill', id: string) => Promise<unknown>;
  onReload: () => Promise<ResourceStatusSummary | null>;
  onBack: () => void;
}

export function ResourcesSettingsPanel({
  connected,
  scopeKey = '',
  resources,
  onRefresh,
  onToggle,
  onReload,
  onBack,
}: ResourcesSettingsPanelProps) {
  const [loading, setLoading] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [togglingKey, setTogglingKey] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!connected) return;
    let alive = true;
    setLoading(true);
    void onRefresh()
      .catch(err => { if (alive) setError(err instanceof Error ? err.message : String(err)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [connected, scopeKey, onRefresh]);

  async function handleToggle(kind: 'plugin' | 'mcp' | 'skill', id: string) {
    if (!connected || togglingKey || reloading) return;
    const key = `${kind}:${id}`;
    setTogglingKey(key);
    setError('');
    setNotice('');
    try {
      await onToggle(kind, id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingKey(null);
    }
  }

  async function handleReload() {
    if (!connected || reloading) return;
    setReloading(true);
    setError('');
    setNotice('');
    try {
      await onReload();
      setNotice('已完成电脑端扩展、MCP 与技能热重载');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReloading(false);
    }
  }

  const plugins = resources?.plugins ?? [];
  const mcpList = resources?.mcp ?? [];
  const skills = resources?.skills ?? [];

  return (
    <div className="page-shell">
      <header className="nav-bar">
        <button type="button" className="nav-icon-btn" onClick={onBack} aria-label="返回">
          <Icon name="back" />
        </button>
        <div className="nav-title-block">
          <strong>扩展、MCP 与技能</strong>
          <small>对应 PC 端 /plugins · /mcp · /skills</small>
        </div>
        <div className="nav-actions">
          <button
            type="button"
            className="nav-icon-btn is-on"
            disabled={!connected || reloading}
            onClick={() => void handleReload()}
            aria-label="热重载扩展"
          >
            <Icon name="refresh" className={`ico ${reloading || loading ? 'is-spin' : ''}`} />
          </button>
        </div>
      </header>

      <div className="page-scroll settings-body">
        {!connected && <p className="alert-banner" role="alert">请先连接电脑工作台后再管理扩展与技能。</p>}
        {error && <p className="alert-banner" role="alert">{error}</p>}
        {notice && <p className="success-banner" role="status">{notice}</p>}

        {loading && !resources ? (
          <div className="empty-card"><p>正在读取电脑端扩展与技能状态…</p></div>
        ) : !resources ? (
          <div className="empty-card">
            <Icon name="plug" className="empty-ico" />
            <strong>暂无扩展状态信息</strong>
            <p>点击右上角刷新按钮尝试重新同步。</p>
          </div>
        ) : (
          <>
            <section className="settings-section">
              <div className="section-label">
                <span>插件 Plugins</span>
                <span className="section-count">{plugins.length}</span>
              </div>
              {plugins.length === 0 ? (
                <div className="empty-card"><p>当前工作区未发现插件</p></div>
              ) : (
                <div className="settings-card">
                  {plugins.map((pl, idx) => {
                    const busy = togglingKey === `plugin:${pl.id}`;
                    return (
                      <div key={pl.id}>
                        {idx > 0 && <div className="settings-divider" />}
                        <div className="settings-row">
                          <div className="settings-copy">
                            <strong>
                              {pl.name} <span className="pill-tag">{pl.source}</span>
                            </strong>
                            <small className={pl.error ? 'text-warn' : ''}>
                              {pl.error || pl.entryPath || pl.id}
                            </small>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={pl.enabled}
                            aria-label={`切换插件 ${pl.name}`}
                            disabled={!connected || busy || reloading || pl.source === 'cli'}
                            className={`settings-switch ${pl.enabled ? 'is-on' : ''}`}
                            onClick={() => void handleToggle('plugin', pl.id)}
                          >
                            <span className="settings-switch-thumb" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="settings-section">
              <div className="section-label">
                <span>MCP 服务</span>
                <span className="section-count">{mcpList.length}</span>
              </div>
              {mcpList.length === 0 ? (
                <div className="empty-card"><p>未配置 MCP 服务器</p></div>
              ) : (
                <div className="settings-card">
                  {mcpList.map((m, idx) => {
                    const busy = togglingKey === `mcp:${m.name}`;
                    return (
                      <div key={m.name}>
                        {idx > 0 && <div className="settings-divider" />}
                        <div className="settings-row">
                          <div className="settings-copy">
                            <strong>
                              {m.name} <span className="pill-tag">{m.source}</span>
                            </strong>
                            <small className={m.error ? 'text-warn' : m.connected ? 'text-ok' : ''}>
                              {m.error ? m.error : `${m.connected ? '已连接' : '未连接'} · ${m.toolCount} 个工具`}
                            </small>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={m.enabled}
                            aria-label={`切换 MCP ${m.name}`}
                            disabled={!connected || busy || reloading || m.source === 'config'}
                            className={`settings-switch ${m.enabled ? 'is-on' : ''}`}
                            onClick={() => void handleToggle('mcp', m.name)}
                          >
                            <span className="settings-switch-thumb" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="settings-section">
              <div className="section-label">
                <span>技能 Skills</span>
                <span className="section-count">{skills.length}</span>
              </div>
              {skills.length === 0 ? (
                <div className="empty-card"><p>未发现 SKILL.md 技能</p></div>
              ) : (
                <div className="settings-card">
                  {skills.map((s, idx) => {
                    const busy = togglingKey === `skill:${s.name}`;
                    return (
                      <div key={s.name}>
                        {idx > 0 && <div className="settings-divider" />}
                        <div className="settings-row">
                          <div className="settings-copy">
                            <strong>
                              {s.name} <span className="pill-tag">{s.source}</span>
                            </strong>
                            <small>{s.description || 'SKILL.md 技能包'}</small>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={s.enabled}
                            aria-label={`切换技能 ${s.name}`}
                            disabled={!connected || busy || reloading}
                            className={`settings-switch ${s.enabled ? 'is-on' : ''}`}
                            onClick={() => void handleToggle('skill', s.name)}
                          >
                            <span className="settings-switch-thumb" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
