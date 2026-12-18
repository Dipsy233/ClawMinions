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
} from '../types/lan';
import {
  ACCENT_THEMES,
  APPEARANCE_MODES,
  triggerHaptic,
  type FontScale,
  type MobileSettings,
} from '../lib/settings';
import { Icon } from './Icons';
import { ModelsSettingsPanel } from './settings/ModelsSettingsPanel';
import { LimitsSettingsPanel } from './settings/LimitsSettingsPanel';
import { CompactSettingsPanel } from './settings/CompactSettingsPanel';
import { ResourcesSettingsPanel } from './settings/ResourcesSettingsPanel';

type SettingsSubPage = 'root' | 'models' | 'limits' | 'compact' | 'resources';

export interface SettingsScreenProps {
  settings: MobileSettings;
  status: ConnectionStatus;
  address: string;
  projectName: string;
  appVersion?: string;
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

const FONT_OPTIONS: Array<{ value: FontScale; label: string; sample: string }> = [
  { value: 'compact', label: '紧凑', sample: '13px' },
  { value: 'standard', label: '标准', sample: '14px' },
  { value: 'comfortable', label: '舒适', sample: '15.5px' },
];

function statusLabel(status: ConnectionStatus): string {
  if (status === 'connected') return '已连接';
  if (status === 'connecting') return '连接中';
  if (status === 'reconnecting') return '重连中';
  if (status === 'unauthorized') return '配对失效';
  return '未连接';
}

function SettingSwitch({
  checked,
  label,
  onChange,
}: {
  checked: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`settings-switch ${checked ? 'is-on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span className="settings-switch-thumb" aria-hidden="true" />
    </button>
  );
}

export function SettingsScreen({
  settings,
  status,
  address,
  projectName,
  appVersion = '0.2.0',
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
    ? resources.plugins.length + resources.mcp.length + resources.skills.length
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
                      ? `共 ${resourceTotal} 项（${resources.plugins.length} 插件 · ${resources.mcp.length} MCP · ${resources.skills.length} 技能）`
                      : '查看、启停与热重载电脑端扩展能力'}
                  </small>
                </div>
                <Icon name="right" className="ico-xs chevron" />
              </button>
            </div>
          </section>

          <section className="settings-section">
            <div className="section-label">
              <span>外观主题</span>
            </div>
            <div className="settings-card">
              <div className="settings-row is-column">
                <div className="settings-copy">
                  <strong>深浅色外观</strong>
                  <small>与桌面工作台视觉配色保持 1:1 一致</small>
                </div>
                <div className="settings-seg" role="radiogroup" aria-label="深浅色外观">
                  {APPEARANCE_MODES.map(mode => (
                    <button
                      key={mode.id}
                      type="button"
                      role="radio"
                      aria-checked={settings.appearance === mode.id}
                      className={`settings-seg-btn ${settings.appearance === mode.id ? 'is-on' : ''}`}
                      onClick={() => onUpdate({ appearance: mode.id })}
                    >
                      <span>{mode.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="settings-divider" />

              <div className="settings-row is-column">
                <div className="settings-copy">
                  <strong>强调色主题</strong>
                  <small>琥珀黄 / 珊瑚橙 / 霓虹粉 / 翡翠绿</small>
                </div>
                <div className="theme-swatch-grid" role="radiogroup" aria-label="强调色主题">
                  {ACCENT_THEMES.map(item => (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={settings.theme === item.id}
                      className={`theme-swatch-btn ${settings.theme === item.id ? 'is-on' : ''}`}
                      onClick={() => onUpdate({ theme: item.id })}
                    >
                      <span className="theme-swatch-dot" style={{ background: item.swatch }} aria-hidden="true" />
                      <span>{item.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="settings-divider" />

              <div className="settings-row is-column">
                <div className="settings-copy">
                  <strong>字体大小</strong>
                  <small>实时调整消息正文与界面阅读密度</small>
                </div>
                <div className="settings-seg" role="radiogroup" aria-label="字体大小">
                  {FONT_OPTIONS.map(opt => (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={settings.fontScale === opt.value}
                      className={`settings-seg-btn ${settings.fontScale === opt.value ? 'is-on' : ''}`}
                      onClick={() => onUpdate({ fontScale: opt.value })}
                    >
                      <span>{opt.label}</span>
                      <em>{opt.sample}</em>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </section>

          <section className="settings-section">
            <div className="section-label">
              <span>移动交互与手感</span>
            </div>
            <div className="settings-card">
              <div className="settings-row">
                <div className="settings-copy">
                  <strong>默认展开执行过程</strong>
                  <small>
                    {settings.defaultShowTraces
                      ? '进入聊天室时直接展示思考与工具调用步骤'
                      : '推荐关闭 · 仅显示简洁脉搏条，随时可一键展开'}
                  </small>
                </div>
                <SettingSwitch
                  checked={settings.defaultShowTraces}
                  label="默认展开执行过程"
                  onChange={next => onUpdate({ defaultShowTraces: next })}
                />
              </div>

              <div className="settings-divider" />

              <div className="settings-row">
                <div className="settings-copy">
                  <strong>流畅转场与微动效</strong>
                  <small>
                    {settings.reducedMotion
                      ? '已减弱动态效果，切页与列表即时响应'
                      : '开启原生级推拉转场、气泡弹出与状态呼吸脉冲'}
                  </small>
                </div>
                <SettingSwitch
                  checked={!settings.reducedMotion}
                  label="流畅转场与微动效"
                  onChange={next => onUpdate({ reducedMotion: !next })}
                />
              </div>

              <div className="settings-divider" />

              <div className="settings-row">
                <div className="settings-copy">
                  <strong>消息提示与震动反馈</strong>
                  <small>团队等待你回复或交付完成时轻震提醒</small>
                </div>
                <SettingSwitch
                  checked={settings.hapticAlerts}
                  label="消息提示与震动反馈"
                  onChange={next => {
                    onUpdate({ hapticAlerts: next });
                    if (next) triggerHaptic(18, true);
                  }}
                />
              </div>

              <div className="settings-divider" />

              <div className="settings-row">
                <div className="settings-copy">
                  <strong>「我的消息」默认 @ 跟随最近发言成员</strong>
                  <small>
                    {settings.autoFollowDmTarget
                      ? '默认回复最近向你发消息的存活成员，否则回退领队'
                      : '始终默认回复领队，需手动点选其他成员'}
                  </small>
                </div>
                <SettingSwitch
                  checked={settings.autoFollowDmTarget}
                  label="「我的消息」默认 @ 跟随最近发言成员"
                  onChange={next => onUpdate({ autoFollowDmTarget: next })}
                />
              </div>

              <div className="settings-divider" />

              <div className="settings-row">
                <div className="settings-copy">
                  <strong>手动定向 @ 发送后自动归位</strong>
                  <small>
                    {settings.resetDirectedTargetAfterSend
                      ? '单次定向发给指定成员后自动回到默认对象'
                      : '发送后持续保持上次手动选中的发送对象'}
                  </small>
                </div>
                <SettingSwitch
                  checked={settings.resetDirectedTargetAfterSend}
                  label="手动定向 @ 发送后自动归位"
                  onChange={next => onUpdate({ resetDirectedTargetAfterSend: next })}
                />
              </div>

              <div className="settings-divider" />

              <div className="settings-row">
                <div className="settings-copy">
                  <strong>Enter 键直接发送</strong>
                  <small>
                    {settings.enterToSend
                      ? '按 Enter 发送，Shift+Enter 换行（适合外接键盘 / 模拟器）'
                      : '按 Enter 换行，Ctrl/Cmd+Enter 或点按钮发送'}
                  </small>
                </div>
                <SettingSwitch
                  checked={settings.enterToSend}
                  label="Enter 键直接发送"
                  onChange={next => onUpdate({ enterToSend: next })}
                />
              </div>
            </div>
          </section>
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
                  <small>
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
