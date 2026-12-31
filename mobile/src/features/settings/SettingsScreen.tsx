import { useEffect, useState } from 'react';
import type {
  CompactConfig,
  CompactSettings,
  ConnectionStatus,
  FetchRemoteModelsResult,
  LimitsConfig,
  ModelProfileInfo,
  RawModelProfileDocument,
  RawModelProfilePayload,
  ResourceStatusSummary,
  UpdateCheckResult,
} from '../../types/lan';
import type { MobileSettings } from './preferences';
import { Icon } from '@claw-web/components/Icons';
import { CompactSettingsPanel } from './CompactSettingsPanel';
import { LimitsSettingsPanel } from './LimitsSettingsPanel';
import { LocalPreferencesSections } from './LocalPreferencesSections';
import { ModelsSettingsPanel } from './ModelsSettingsPanel';
import { ResourcesSettingsPanel } from './ResourcesSettingsPanel';

type SettingsSubPage = 'root' | 'models' | 'limits' | 'compact' | 'resources';

export interface SettingsScreenProps {
  settings: MobileSettings;
  status: ConnectionStatus;
  address: string;
  /** Active workspace identity; project-scoped panels reload on change. */
  workspaceKey?: string;
  projectName: string;
  appVersion: string;
  profiles: ModelProfileInfo[];
  limits: LimitsConfig;
  resources: ResourceStatusSummary | null;
  onUpdate: (patch: Partial<MobileSettings>) => void;
  onReset: () => void;
  onOpenConnection: () => void;
  onBack: () => void;
  onListModelProfiles: () => Promise<ModelProfileInfo[]>;
  onGetModelProfileRaw: (id: string) => Promise<RawModelProfilePayload>;
  onSwitchModelProfile: (id: string) => Promise<unknown>;
  onSaveModelProfile: (input: {
    id: string;
    scope: 'global' | 'project';
    profile: RawModelProfileDocument;
    activate?: boolean;
    previousId?: string;
    previousScope?: 'global' | 'project';
    keepExistingApiKey?: boolean;
  }) => Promise<unknown>;
  onDeleteModelProfile: (id: string) => Promise<unknown>;
  onFetchRemoteModels: (params: {
    protocol: string;
    baseUrl: string;
    apiKey?: string;
    apiKeyEnv?: string;
    profileId?: string;
  }) => Promise<FetchRemoteModelsResult>;
  onGetLimitsConfig: () => Promise<LimitsConfig>;
  onUpdateLimitsConfig: (patch: LimitsConfig, persist: boolean) => Promise<LimitsConfig>;
  onGetCompactConfig: () => Promise<CompactSettings>;
  onUpdateCompactConfig: (scope: 'global' | 'project', value: Partial<CompactConfig>) => Promise<CompactSettings>;
  onGetResourceStatus: () => Promise<ResourceStatusSummary | null>;
  onToggleResource: (kind: 'plugin' | 'mcp' | 'skill', id: string) => Promise<unknown>;
  onReloadResources: () => Promise<ResourceStatusSummary | null>;
  onCheckForUpdates: (currentVersion?: string) => Promise<UpdateCheckResult>;
}

function statusLabel(status: ConnectionStatus): string {
  if (status === 'connected') return '已连接';
  if (status === 'connecting') return '连接中';
  if (status === 'reconnecting') return '重连中';
  if (status === 'unauthorized') return '配对失效';
  return '未连接';
}

export function SettingsScreen({
  settings,
  status,
  address,
  workspaceKey = '',
  projectName,
  appVersion,
  profiles,
  limits,
  resources,
  onUpdate,
  onReset,
  onOpenConnection,
  onBack,
  onListModelProfiles,
  onGetModelProfileRaw,
  onSwitchModelProfile,
  onSaveModelProfile,
  onDeleteModelProfile,
  onFetchRemoteModels,
  onGetLimitsConfig,
  onUpdateLimitsConfig,
  onGetCompactConfig,
  onUpdateCompactConfig,
  onGetResourceStatus,
  onToggleResource,
  onReloadResources,
  onCheckForUpdates,
}: SettingsScreenProps) {
  const [subPage, setSubPage] = useState<SettingsSubPage>('root');
  const [subDir, setSubDir] = useState<'forward' | 'back' | 'none'>('none');
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [updateError, setUpdateError] = useState('');

  const connected = status === 'connected';
  const activeProfile = profiles.find(p => p.active);

  const openSubPage = (next: SettingsSubPage) => {
    setSubDir(next === 'root' ? 'back' : 'forward');
    setSubPage(next);
  };

  // Intercept Android back when on a sub-page so user smoothly returns to Settings root
  useEffect(() => {
    if (subPage === 'root') return;
    const onBackEvent = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      openSubPage('root');
    };
    window.addEventListener('android-back', onBackEvent, false);
    return () => window.removeEventListener('android-back', onBackEvent, false);
  }, [subPage]);

  async function handleCheckUpdates() {
    if (!connected || checkingUpdate) return;
    setCheckingUpdate(true);
    setUpdateError('');
    try {
      const res = await onCheckForUpdates(appVersion);
      setUpdateResult(res);
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingUpdate(false);
    }
  }

  if (subPage === 'models') {
    return (
      <div key="sub-models" className={`screen-stage nav-${subDir}`}>
        <ModelsSettingsPanel
          connected={connected}
          scopeKey={workspaceKey}
          profiles={profiles}
          onRefresh={onListModelProfiles}
          onGetRaw={onGetModelProfileRaw}
          onSwitch={onSwitchModelProfile}
          onSave={onSaveModelProfile}
          onDelete={onDeleteModelProfile}
          onFetchRemoteModels={onFetchRemoteModels}
          onBack={() => openSubPage('root')}
        />
      </div>
    );
  }

  if (subPage === 'limits') {
    return (
      <div key="sub-limits" className={`screen-stage nav-${subDir}`}>
        <LimitsSettingsPanel
          connected={connected}
          scopeKey={workspaceKey}
          limits={limits}
          onRefresh={onGetLimitsConfig}
          onSave={onUpdateLimitsConfig}
          onBack={() => openSubPage('root')}
        />
      </div>
    );
  }

  if (subPage === 'compact') {
    return (
      <div key="sub-compact" className={`screen-stage nav-${subDir}`}>
        <CompactSettingsPanel
          connected={connected}
          scopeKey={workspaceKey}
          onLoad={onGetCompactConfig}
          onSave={onUpdateCompactConfig}
          onBack={() => openSubPage('root')}
        />
      </div>
    );
  }

  if (subPage === 'resources') {
    return (
      <div key="sub-resources" className={`screen-stage nav-${subDir}`}>
        <ResourcesSettingsPanel
          connected={connected}
          scopeKey={workspaceKey}
          resources={resources}
          onRefresh={onGetResourceStatus}
          onToggle={onToggleResource}
          onReload={onReloadResources}
          onBack={() => openSubPage('root')}
        />
      </div>
    );
  }

  const maxConcurrentDisplay = limits.limits?.maxConcurrent ?? 4;
  const maxTokensDisplay = limits.limits?.maxTokens ?? 0;
  const resourceTotal = resources
    ? (resources.plugins?.length ?? 0) + (resources.mcp?.length ?? 0) + (resources.skills?.length ?? 0)
    : 0;

  return (
    <div key="sub-root" className={`screen-stage nav-${subDir}`}>
      <div className="page-shell">
        <header className="nav-bar">
          <button type="button" className="nav-icon-btn" onClick={onBack} aria-label="返回">
            <Icon name="back" />
          </button>
          <div className="nav-title-block">
            <strong>设置中心</strong>
            <small>与 PC 工作台 1:1 实时同步配置</small>
          </div>
        </header>

        <div className="page-scroll settings-body">
          <section className="settings-section">
            <div className="section-label">
              <span>PC 工作台远程配置</span>
              <span className="section-count">{connected ? '已连线' : '离线'}</span>
            </div>
            <div className="settings-card">
              <button type="button" className="settings-link-row" onClick={() => openSubPage('models')}>
                <span className="settings-ico-box"><Icon name="cpu" className="ico-xs" /></span>
                <div className="settings-copy">
                  <strong>模型配置管理</strong>
                  <small>
                    {activeProfile
                      ? `当前：${activeProfile.name} (${activeProfile.defaultModel})`
                      : profiles.length > 0
                        ? `共 ${profiles.length} 个模型配置`
                        : '切换、编辑或测试模型 API 配置'}
                  </small>
                </div>
                <Icon name="right" className="ico-xs chevron" />
              </button>

              <div className="settings-divider" />

              <button type="button" className="settings-link-row" onClick={() => openSubPage('limits')}>
                <span className="settings-ico-box"><Icon name="sliders" className="ico-xs" /></span>
                <div className="settings-copy">
                  <strong>运行并发、预算与重试</strong>
                  <small>
                    并发上限 {maxConcurrentDisplay} · Token {maxTokensDisplay > 0 ? maxTokensDisplay.toLocaleString() : '不限'}
                  </small>
                </div>
                <Icon name="right" className="ico-xs chevron" />
              </button>

              <div className="settings-divider" />

              <button type="button" className="settings-link-row" onClick={() => openSubPage('compact')}>
                <span className="settings-ico-box"><Icon name="layers" className="ico-xs" /></span>
                <div className="settings-copy">
                  <strong>上下文自动压缩</strong>
                  <small>管理当前项目或全局窗口占用阈值与次数触发</small>
                </div>
                <Icon name="right" className="ico-xs chevron" />
              </button>

              <div className="settings-divider" />

              <button type="button" className="settings-link-row" onClick={() => openSubPage('resources')}>
                <span className="settings-ico-box"><Icon name="plug" className="ico-xs" /></span>
                <div className="settings-copy">
                  <strong>扩展、MCP 与技能</strong>
                  <small>
                    {resources
                      ? `共 ${resourceTotal} 项（${resources.plugins?.length ?? 0} 插件 · ${resources.mcp?.length ?? 0} MCP · ${resources.skills?.length ?? 0} 技能）`
                      : '查看、启停与热重载电脑端扩展能力'}
                  </small>
                </div>
                <Icon name="right" className="ico-xs chevron" />
              </button>
            </div>
          </section>

          <LocalPreferencesSections settings={settings} onUpdate={onUpdate} />

          <section className="settings-section">
            <div className="section-label">
              <span>局域网连接与版本</span>
            </div>
            <div className="settings-card">
              <button type="button" className="settings-link-row" onClick={onOpenConnection}>
                <span className={`conn-beacon is-${status}`} aria-hidden="true" />
                <div className="settings-copy">
                  <strong>连接与配对管理</strong>
                  <small>
                    {statusLabel(status)}
                    {projectName ? ` · ${projectName}` : ''}
                    {address ? ` · ${address.replace(/^https?:\/\//i, '')}` : ''}
                  </small>
                </div>
                <Icon name="right" className="ico-xs chevron" />
              </button>

              <div className="settings-divider" />

              <div className="settings-meta-row">
                <span>当前工作区</span>
                <strong>{projectName || '未连接'}</strong>
              </div>
              <div className="settings-divider" />
              <div className="settings-meta-row">
                <span>版本信息</span>
                <strong className="mono">ClawMinions v{appVersion}</strong>
              </div>
              <div className="settings-divider" />
              <div className="settings-row">
                <div className="settings-copy">
                  <strong>检查新版本</strong>
                  <small className={updateError || updateResult?.status === 'error' || updateResult?.updateAvailable ? 'text-warn' : undefined}>
                    {updateError
                      ? updateError
                      : updateResult
                        ? updateResult.updateAvailable
                          ? `发现新版本 v${updateResult.latestVersion}（当前 v${updateResult.currentVersion}）`
                          : updateResult.status === 'error'
                            ? updateResult.error || '检查更新失败'
                            : `已是最新版本 (v${updateResult.currentVersion})`
                        : '通过电脑端检查 GitHub Releases 最新版本'}
                  </small>
                </div>
                <button
                  type="button"
                  className="btn-secondary btn-sm"
                  disabled={!connected || checkingUpdate}
                  onClick={() => void handleCheckUpdates()}
                >
                  {checkingUpdate ? '检查中…' : '检查更新'}
                </button>
              </div>
            </div>
          </section>

          <div className="settings-footer-actions">
            <button type="button" className="btn-secondary settings-reset-btn" onClick={onReset}>
              恢复默认本地偏好
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
