import React from 'react';
import { Icon } from '../Icons';
import { transport } from '../../lib/transport';
import { protocolBadgeLabel } from './draft';
import { SettingsScope } from '../SettingsScope';
import type { ModelProfileInfo, ModelSettings, SettingsScopeId } from '../../types/bridge';

export function hasSavedProfiles(profiles: ModelProfileInfo[]): boolean {
  return profiles.length > 0;
}

/**
 * Saved profile list: local directory banner, profile cards, and the
 * switch / edit / copy / delete actions for each entry.
 *
 * Stateless: every action is delegated upward so the modal keeps a single
 * source of truth for busy/confirm state.
 */
export interface ProfileListViewProps {
  profiles: ModelProfileInfo[];
  settings?: ModelSettings;
  scope: SettingsScopeId;
  onChangeScope: (next: SettingsScopeId) => void;
  loading?: boolean;
  globalModelsDir: string;
  projectModelsDir: string;
  tauriAvailable: boolean;
  syncAllModels?: boolean;
  onToggleSyncAllModels?: (next: boolean) => void;
  busy: boolean;
  confirmDeleteId: string | null;
  onSwitchProfile: (id: string, scope: SettingsScopeId | 'inherit') => Promise<void>;
  onEditProfile: (profile: ModelProfileInfo, asCopy?: boolean) => void;
  onDeleteProfile: (profile: ModelProfileInfo) => Promise<void>;
  onConfirmDelete: (id: string | null) => void;
  onCreate: () => void;
}

export function ProfileListView({
  profiles, settings, scope, onChangeScope, loading = false, globalModelsDir, projectModelsDir, tauriAvailable,
  syncAllModels = true, onToggleSyncAllModels,
  busy, confirmDeleteId, onSwitchProfile, onEditProfile, onDeleteProfile,
  onConfirmDelete, onCreate,
}: ProfileListViewProps) {
  return (
      <div className="modal-body model-mgr-body">
        {settings && <SettingsScope scope={scope} globalFile={settings.globalFile} projectFile={settings.projectFile}
          busy={busy} onChange={onChangeScope} overridden={Boolean(settings.project)}
          detail={`模型选择 · ${settings.project ? `当前项目 ${settings.project}` : '继承全局'}（全局 ${settings.global || '默认'}）。同名文件优先加载项目版。`}>
          {scope === 'project' && <button className="play-btn" disabled={busy || !settings.project}
            onClick={() => void onSwitchProfile('', 'inherit')}>继承全局选择</button>}
        </SettingsScope>}
        <div className="dir-banner">
          <div className="dir-banner-head">
            <div className="dir-item">
            <span className="dir-tag">全局</span>
            <span className="mono dir-path" title={globalModelsDir || '~/.clawminions/models'}>
              {globalModelsDir || '~/.clawminions/models'}
            </span>
            {tauriAvailable && globalModelsDir && (
              <button
                type="button"
                className="dir-open"
                onClick={() => void transport.openPathExternal(globalModelsDir)}
                title="在文件管理器中打开全局模型目录"
              >
                <Icon name="external" />
              </button>
            )}
            </div>
            {hasSavedProfiles(profiles) && (
              <button type="button" className="send-pill" disabled={busy} onClick={onCreate}>
                + 添加配置
              </button>
            )}
          </div>
          {projectModelsDir && (
            <div className="dir-item">
              <span className="dir-tag">项目</span>
              <span className="mono dir-path" title={projectModelsDir}>
                {projectModelsDir}
              </span>
            </div>
          )}
          <div className="dir-item" style={{ marginTop: 4 }}>
            <span className="mu" style={{ fontSize: 12 }}>
              切换模型配置时，活成员若存在同名别名则按同名别名切换，无匹配别名则自动回退到新配置的默认模型。
            </span>
          </div>
        </div>


        {loading && profiles.length === 0 ? (
          <div className="empty-profiles" role="status">
            <div style={{ fontWeight: 600 }}>正在读取本机模型配置…</div>
            <div className="mu" style={{ fontSize: 12.5 }}>
              后台服务连接完成后将自动展示已保存的模型方案。
            </div>
          </div>
        ) : profiles.length === 0 ? (
          <div className="empty-profiles">
            <div className="y mono" style={{ fontSize: 18 }}>
              ◕ᴗ◕
            </div>
            <div style={{ fontWeight: 600 }}>本机目录尚无可用模型配置</div>
            <div className="mu" style={{ fontSize: 12.5 }}>
              点击右上角「添加配置」创建你的第一份模型方案，将自动保存到本地 <code>models/</code> 目录。
            </div>
            <button type="button" className="send-pill" onClick={onCreate}>
              + 立即添加配置
            </button>
          </div>
        ) : (
          <div className="profile-grid">
            {profiles.map((p) => {
              const firstCfg = p.models ? Object.values(p.models)[0] : undefined;
              const hostSummary = (() => {
                if (!firstCfg?.baseUrl) return '';
                try {
                  return new URL(firstCfg.baseUrl).host;
                } catch {
                  return firstCfg.baseUrl;
                }
              })();
              const isDeleting = confirmDeleteId === `${p.source}:${p.id}`;
              const shadowsGlobal = p.source === 'project' && settings?.globalIds.includes(p.id);
              const projectOnly = p.source === 'project' && !shadowsGlobal;
              const selected = settings?.[scope] === p.id;

              return (
                <div key={`${p.source}-${p.id}`} className={`pcard ${p.active ? 'active' : ''}`}>
                  <div className="pcard-top">
                    <div className="pcard-title-row">
                      <strong className="pcard-name">{p.name}</strong>
                      <span className="tagv">{p.source === 'global' ? '全局' : p.source === 'project' ? '项目' : '单文件'}</span>
                      <span className="tagv b2">{protocolBadgeLabel(firstCfg?.protocol)}</span>
                    </div>
                    <div className="pcard-status">
                      {p.active ? (
                        <span className="pcard-pill on">✓ 使用中</span>
                      ) : p.ready ? (
                        <span className="pcard-pill ok">就绪</span>
                      ) : (
                        <span className="pcard-pill warn" title={`缺少环境变量：${p.missingEnv.join(', ')}`}>
                          缺 Key
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="pcard-sub mono">
                    <span>{p.id}.json</span>
                    {hostSummary && <span>· {hostSummary}</span>}
                    {!p.ready && p.missingEnv.length > 0 && (
                      <span className="o">· 缺 {p.missingEnv.join(', ')}</span>
                    )}
                  </div>

                  {p.description && <div className="pcard-desc">{p.description}</div>}

                  <div className="pcard-aliases">
                    {p.aliases.map((alias) => {
                      const cfg = p.models?.[alias];
                      const isDef = alias === p.defaultModel;
                      return (
                        <span key={alias} className={`alias-chip ${isDef ? 'def' : ''}`}>
                          {isDef && <span className="y">★</span>}
                          <b>{alias}</b>
                          {cfg?.model && <span className="mu">{cfg.model}</span>}
                          {cfg?.thinkingLevel && <span className="b2">{cfg.thinkingLevel}</span>}
                        </span>
                      );
                    })}
                  </div>

                  {isDeleting && <div className="compact-note" role="alert">
                    将删除 {p.filePath}。{shadowsGlobal ? '之后将使用同名全局文件。' : '此操作无法撤销。'}
                    <button className="play-btn" disabled={busy} onClick={() => onConfirmDelete(null)}>取消</button>
                  </div>}
                  <div className="pcard-actions">
                    {!selected ? (
                      <button
                        type="button"
                        className="send-pill"
                        style={{ padding: '4px 11px', fontSize: 12 }}
                        disabled={busy || !settings || (scope === 'global' && projectOnly)}
                        onClick={() => void onSwitchProfile(p.id, scope)}
                      >
                        {scope === 'project' ? '项目启用' : projectOnly ? '仅项目可用' : '全局启用'}
                      </button>
                    ) : (
                      <span className="y mono" style={{ fontSize: 11.5 }}>
                        {scope === 'project' ? '项目已选' : '全局已选'}
                      </span>
                    )}

                    <span style={{ flex: 1 }} />

                    {p.source !== 'config' && (
                      <>
                        <button
                          type="button"
                          className="icon-btn"
                          disabled={busy}
                          onClick={() => onEditProfile(p)}
                          title="编辑配置"
                        >
                          <Icon name="edit" />
                          <span>编辑</span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          disabled={busy}
                          onClick={() => onEditProfile(p, true)}
                          title="复制为新配置"
                        >
                          <Icon name="copy" />
                        </button>
                        {isDeleting ? (
                          <button
                            type="button"
                            className="stop-pill"
                            disabled={busy}
                            onClick={() => void onDeleteProfile(p)}
                          >
                            确认删除{p.source === 'project' ? '项目' : '全局'}文件
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="icon-btn"
                            disabled={busy}
                            onClick={() => onConfirmDelete(`${p.source}:${p.id}`)}
                            title="删除配置文件"
                          >
                            <Icon name="trash" />{shadowsGlobal && '移除项目覆盖'}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
  );
}
