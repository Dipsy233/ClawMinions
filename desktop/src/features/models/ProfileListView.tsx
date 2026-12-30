import React from 'react';
import { Icon } from '@claw-web/components/Icons';
import { transport } from '../../bridge/transport';
import { protocolBadgeLabel } from '@claw-web/lib/modelDraft';
import { SettingsScope } from '../settings/SettingsScope';
import type { ModelProfileInfo, ModelSettings, SettingsScopeId } from '../../bridge/types';

export function hasSavedProfiles(profiles: ModelProfileInfo[]): boolean {
  return profiles.length > 0;
}

/**
 * Saved profile list: directory disclosure, model summaries, and the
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
  busy, confirmDeleteId, onSwitchProfile, onEditProfile, onDeleteProfile,
  onConfirmDelete, onCreate,
}: ProfileListViewProps) {
  return (
    <div className="modal-body model-mgr-body">
      {settings && <SettingsScope scope={scope} globalFile={settings.globalFile} projectFile={settings.projectFile}
        busy={busy} onChange={onChangeScope} overridden={Boolean(settings.project)}
        detail={settings.project ? `项目选择 ${settings.project} · 全局 ${settings.global || '默认'}` : `继承全局选择 ${settings.global || '默认'}`}>
        {scope === 'project' && <button className="play-btn" disabled={busy || !settings.project}
          onClick={() => void onSwitchProfile('', 'inherit')}>继承全局选择</button>}
      </SettingsScope>}

      <div className="dir-banner-head">
        <div className="dir-item">
          <strong>模型组</strong>
          <details className="model-dirs">
            <summary>目录与切换规则</summary>
            <div className="model-path">
              全局 <code>{globalModelsDir || '~/.clawminions/models'}</code>
              {tauriAvailable && globalModelsDir && (
                <button type="button" className="icon-btn" title="打开全局模型目录"
                  onClick={() => void transport.openPathExternal(globalModelsDir)}>
                  <Icon name="external" />
                </button>
              )}
            </div>
            {projectModelsDir && <div className="model-path">项目 <code>{projectModelsDir}</code></div>}
            <p>同名文件优先使用项目版。切换后，成员沿用同名别名，没有匹配时改用新组的默认模型。</p>
          </details>
        </div>
        {hasSavedProfiles(profiles) && (
          <button type="button" className="send-pill" disabled={busy} onClick={onCreate}>+ 添加配置</button>
        )}
      </div>

      {loading && !profiles.length ? (
        <div className="empty-profiles" role="status">正在读取模型配置…</div>
      ) : !profiles.length ? (
        <div className="empty-profiles">
          <strong>还没有模型配置</strong>
          <span>填写接口地址和凭证，选择或手动输入模型。</span>
          <button type="button" className="send-pill" disabled={busy} onClick={onCreate}>+ 立即添加配置</button>
        </div>
      ) : (
        <div className="profile-grid">
          {profiles.map((p) => {
            const model = p.models?.[p.defaultModel];
            const host = model?.baseUrl && URL.canParse(model.baseUrl) ? new URL(model.baseUrl).host : '';
            const isDeleting = confirmDeleteId === `${p.source}:${p.id}`;
            const shadowsGlobal = p.source === 'project' && settings?.globalIds.includes(p.id);
            const projectOnly = p.source === 'project' && !shadowsGlobal;
            const selected = settings?.[scope] === p.id;
            const source = p.source === 'global' ? '全局' : p.source === 'project' ? '项目' : '单文件';
            return (
              <div key={`${p.source}-${p.id}`} className={selected ? 'pcard is-selected' : 'pcard'}>
                <details className="profile-details">
                  <summary>
                    <span className="pcard-title-row">
                      <strong>{p.name}</strong>
                      {p.active && !selected && <span className="acc">使用中</span>}
                      <span>{source}{shadowsGlobal && '覆盖全局'}</span>
                    </span>
                    <span className="pcard-sub">{[model?.model || p.defaultModel, model?.protocol && protocolBadgeLabel(model.protocol), host,
                      p.aliases.length > 1 && `${p.aliases.length} 个别名`].filter(Boolean).join(' · ')}</span>
                    {!p.ready && <span className="o">{p.missingEnv.length ? `缺少环境变量：${p.missingEnv.join(', ')}` : '缺少凭证'}</span>}
                  </summary>
                  <div className="profile-meta">
                    {p.description && <span>{p.description}</span>}
                    <code>{p.filePath || `${p.id}.json`}</code>
                    {p.aliases.map(alias => {
                      const cfg = p.models?.[alias];
                      return <div key={alias} className="model-path">
                        <strong>{alias}{alias === p.defaultModel && '（默认）'}</strong>
                        <span>{[cfg?.model, cfg?.thinkingLevel].filter(Boolean).join(' · ')}</span>
                      </div>;
                    })}
                  </div>
                </details>
                <div className="pcard-actions">
                  {selected ? <span className={p.active ? 'acc' : ''} title={p.active ? '使用中' : '当前项目使用其他配置'}>
                    {scope === 'project' ? '项目已选' : '全局已选'}
                  </span> : (
                    <button type="button" className="play-btn"
                      disabled={busy || !settings || (scope === 'global' && projectOnly)}
                      onClick={() => void onSwitchProfile(p.id, scope)}>
                      {scope === 'project' ? '项目启用' : projectOnly ? '仅项目可用' : '全局启用'}
                    </button>
                  )}
                  {p.source !== 'config' && <>
                    <button type="button" className="icon-btn" disabled={busy} onClick={() => onEditProfile(p)} title="编辑配置">
                      <Icon name="edit" />
                    </button>
                    <button type="button" className="icon-btn" disabled={busy} onClick={() => onEditProfile(p, true)} title="复制为新配置">
                      <Icon name="copy" />
                    </button>
                    <button type="button" className="icon-btn" disabled={busy || isDeleting}
                      onClick={() => onConfirmDelete(`${p.source}:${p.id}`)} title={shadowsGlobal ? '移除项目覆盖' : '删除配置文件'}>
                      <Icon name="trash" />
                    </button>
                  </>}
                </div>
                {isDeleting && <div className="profile-delete" role="alert">
                  <span>将删除 {p.filePath}。{shadowsGlobal ? '之后将使用同名全局文件。' : '此操作无法撤销。'}</span>
                  <button className="play-btn" disabled={busy} onClick={() => onConfirmDelete(null)}>取消</button>
                  <button type="button" className="stop-pill" disabled={busy} onClick={() => void onDeleteProfile(p)}>
                    确认删除{source}文件
                  </button>
                </div>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
