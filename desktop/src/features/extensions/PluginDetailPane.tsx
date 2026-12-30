import React, { useState } from 'react';
import { Icon } from '@claw-web/components/Icons';
import { PluginConfigForm } from './PluginConfigForm';
import { PluginSlotRenderer } from './PluginSlotRenderer';
import { formatPluginSourceLabel, resolvePluginStatus } from './PluginListPane';
import type { PluginConfigScope } from './configDraft';
import type { PluginConfigPayload, PluginDescriptor } from '../../bridge/types';

export interface PluginDetailPaneProps {
  plugin: PluginDescriptor | null;
  config: PluginConfigPayload | null;
  configLoading: boolean;
  configError: string;
  busy: boolean;
  tauriAvailable: boolean;
  onBack?: () => void;
  onTogglePlugin: (id: string) => Promise<void>;
  onOpenPath: (path: string) => void;
  onOpenUrl: (url: string) => void;
  onReloadConfig: (pluginId: string) => Promise<void>;
  onSaveConfig: (
    pluginId: string,
    scope: PluginConfigScope,
    values: Record<string, unknown>,
    options?: { reset?: boolean },
  ) => Promise<void>;
  onRunPluginCommand: (name: string, args?: string) => Promise<{ output: string; notifications: string[] } | void>;
  onConfigDirtyChange?: (dirty: boolean) => void;
  onNotify?: (msg: string, err?: boolean) => void;
}

const HOOK_LABELS: Record<string, string> = {
  modelSwitch: '模型切换',
  event: '事件监听',
  state: '状态监听',
  runner: 'Runner 包装',
  modelAdapter: '模型适配器',
  modelFetch: '模型请求传输',
  tuiHost: '前端宿主',
  configChange: '配置热响应',
};

const SLOT_LABELS: Record<string, string> = {
  'plugin-detail': '插件详情',
  'extensions-header': '扩展顶栏',
  'workbench-badge': '工作台底栏',
};

export function PluginDetailPane({
  plugin,
  config,
  configLoading,
  configError,
  busy,
  tauriAvailable,
  onBack,
  onTogglePlugin,
  onOpenPath,
  onOpenUrl,
  onReloadConfig,
  onSaveConfig,
  onRunPluginCommand,
  onConfigDirtyChange,
  onNotify,
}: PluginDetailPaneProps) {
  const [cmdArgs, setCmdArgs] = useState<Record<string, string>>({});
  const [runningCmd, setRunningCmd] = useState<string | null>(null);
  const [cmdOutput, setCmdOutput] = useState<Record<string, { text: string; err?: boolean }>>({});

  if (!plugin) {
    return (
      <div className="ext-detail-empty">
        <Icon name="extensions" className="ext-empty-ico" />
        <strong>选择左侧插件查看详情</strong>
      </div>
    );
  }

  const status = resolvePluginStatus(plugin);
  const canToggle = plugin.source === 'global' || plugin.source === 'project';
  const capabilities = plugin.capabilities ?? [];
  const tools = plugin.tools ?? [];
  const commands = plugin.commands ?? [];
  const snapshotModes = plugin.snapshotModes ?? [];
  const hooks = plugin.hooks ?? [];
  const uiContributions = plugin.uiContributions ?? [];
  const diagnostics = plugin.diagnostics ?? [];
  const detailContributions = uiContributions.filter(
    (item) => item.kind === 'theme' || item.slot === 'plugin-detail',
  );
  const hasTechMeta =
    capabilities.length > 0 ||
    tools.length > 0 ||
    snapshotModes.length > 0 ||
    hooks.length > 0;

  // Effect Ledger: Declared Manifest Contract vs Runtime Host Mounts
  const schemaFieldsCount = config?.schema?.fields.length ?? plugin.configSchema?.fields.length ?? 0;
  const hasHotReloadHook = hooks.includes('configChange');
  const isMounted = status === 'active' && plugin.loaded !== false;
  const errCount =
    diagnostics.filter((d) => d.level === 'error').length +
    (plugin.error && !diagnostics.some((d) => d.message === plugin.error) ? 1 : 0);
  const warnCount = diagnostics.filter((d) => d.level === 'warn').length;
  const mountedCapCount = capabilities.length || tools.length;
  const deferredCapCount = capabilities.filter((c) => Boolean(c.bundle) && !c.immediate).length;
  const immediateCapCount = Math.max(0, mountedCapCount - deferredCapCount);

  const handleRunCommand = async (cmdName: string, overrideArgs?: string) => {
    if (!tauriAvailable || runningCmd) return;
    const args = overrideArgs !== undefined ? overrideArgs : (cmdArgs[cmdName] ?? '');
    setRunningCmd(cmdName);
    try {
      const res = await onRunPluginCommand(cmdName, args);
      if (res) {
        const lines = [res.output, ...(res.notifications ?? [])].filter(Boolean);
        setCmdOutput((prev) => ({
          ...prev,
          [cmdName]: { text: lines.join('\n') || '命令执行成功（无文本输出）' },
        }));
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      setCmdOutput((prev) => ({ ...prev, [cmdName]: { text, err: true } }));
    } finally {
      setRunningCmd(null);
    }
  };

  const hasIssues = errCount + warnCount > 0;
  const logs = (plugin.error || diagnostics.length > 0) && (
    <details className="ext-block ext-tech-details" open={hasIssues}>
      <summary className="ext-block-head ext-tech-summary">
        <h4>诊断与日志</h4>
        <span className={errCount ? 'r' : warnCount ? 'o' : 'ext-count'}>
          {hasIssues ? [errCount && `${errCount} 错误`, warnCount && `${warnCount} 警告`].filter(Boolean).join(' · ') : `${diagnostics.length} 条`}
        </span>
      </summary>
      <div className="ext-diag-list">
        {plugin.error && !diagnostics.some((d) => d.message === plugin.error) && (
          <div className="ext-diag-row is-error">
            <span className="ext-diag-badge">错误</span>
            <span className="ext-diag-msg">{plugin.error}</span>
          </div>
        )}
        {diagnostics.map((diag, idx) => (
          <div key={`${diag.stage}-${idx}`} className={`ext-diag-row is-${diag.level}`}>
            <span className="ext-diag-badge">
              {diag.level.toUpperCase()} · {diag.stage}
            </span>
            <span className="ext-diag-msg">{diag.message}</span>
          </div>
        ))}
      </div>
    </details>
  );

  return (
    <div className="ext-detail-pane">
      <div className="ext-detail-head">
        {onBack && (
          <button type="button" className="icon-btn ext-mobile-back" aria-label="返回列表" onClick={onBack}>
            <Icon name="back" />
          </button>
        )}
        <div className="ext-detail-title">
          <div className="ext-detail-title-row">
            <h3>{plugin.name}</h3>
            {plugin.version && <span className="ext-ver mono">v{plugin.version}</span>}
            <span className={`ext-status-pill is-${status}`}>
              {status === 'active' ? '运行中' : status === 'error' ? '加载异常' : '已禁用'}
            </span>
          </div>
          <div className="ext-detail-sub mono">
            <span>{formatPluginSourceLabel(plugin.source)} · {plugin.id}</span>
            {plugin.author && <span> · {plugin.author}</span>}
          </div>
        </div>
        <div className="ext-detail-head-actions">
          {plugin.homepage && (
            <button
              type="button"
              className="play-btn"
              title={plugin.homepage}
              onClick={() => onOpenUrl(plugin.homepage!)}
            >
              <Icon name="external" className="ico-xs" />
              <span>主页</span>
            </button>
          )}
          <label className="ext-switch-inline">
            <input
              type="checkbox"
              role="switch"
              className="ext-switch"
              aria-label={`${plugin.enabled ? '禁用' : '启用'}插件 ${plugin.name}`}
              checked={plugin.enabled}
              disabled={busy || !canToggle}
              onChange={() => void onTogglePlugin(plugin.id)}
            />
          </label>
        </div>
      </div>

      <div className="ext-detail-scroll">
        {(plugin.description || (plugin.tags && plugin.tags.length > 0)) && (
          <div className="ext-intro-block">
            {plugin.description && <p className="ext-detail-desc">{plugin.description}</p>}
            {plugin.tags && plugin.tags.length > 0 && (
              <div className="ext-tag-list">
                {plugin.tags.map((tag) => (
                  <span key={tag} className="ext-pill">#{tag}</span>
                ))}
              </div>
            )}
          </div>
        )}

        {hasIssues && logs}

        {plugin.hasConfigSchema && (
          <section className="ext-block">
            <div className="ext-block-head">
              <h4>{config?.schema?.title || '插件设置'}</h4>
              <span className="ext-count">{hasHotReloadHook ? '支持热更新' : '保存后重载'}</span>
            </div>
            <PluginConfigForm
              pluginId={plugin.id}
              config={config}
              loading={configLoading}
              loadError={configError}
              busy={busy}
              onDirtyChange={onConfigDirtyChange}
              onReloadConfig={() => onReloadConfig(plugin.id)}
              onSaveConfig={onSaveConfig}
            />
          </section>
        )}

        {detailContributions.length > 0 && (
          <section className="ext-block">
            <div className="ext-block-head">
              <h4>快捷操作</h4>
            </div>
            <PluginSlotRenderer
              contributions={detailContributions}
              disabled={busy || !tauriAvailable || !plugin.enabled}
              onRunCommand={async (cmd, args) => {
                await handleRunCommand(cmd, args ?? '');
              }}
              onNotify={onNotify}
            />
          </section>
        )}

        {commands.length > 0 && (
          <section className="ext-block">
            <div className="ext-block-head">
              <h4>试运行命令</h4>
              <span className="ext-count">{commands.length}</span>
            </div>
            <div className="ext-cmd-list">
              {commands.map((cmd) => {
                const isRunning = runningCmd === cmd.name;
                const result = cmdOutput[cmd.name];
                return (
                  <div key={cmd.name} className="ext-cmd-card">
                    <div className="ext-cmd-head">
                      <code className="b2">/{cmd.name}</code>
                      {cmd.argHint && <span className="d mono">{cmd.argHint}</span>}
                      {cmd.aliases && cmd.aliases.length > 0 && (
                        <span className="tagv">{cmd.aliases.map((a) => `/${a}`).join(', ')}</span>
                      )}
                      {cmd.group && <span className="tagv">{cmd.group}</span>}
                    </div>
                    {cmd.description && <div className="ext-cap-desc">{cmd.description}</div>}
                    <div className="ext-cmd-run-row">
                      <input
                        type="text"
                        className="finput mono"
                        placeholder={cmd.argHint ? `参数，例如 ${cmd.argHint}` : '可选命令参数…'}
                        disabled={!tauriAvailable || !plugin.enabled || isRunning}
                        value={cmdArgs[cmd.name] ?? ''}
                        onChange={(e) => setCmdArgs((prev) => ({ ...prev, [cmd.name]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleRunCommand(cmd.name);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="play-btn"
                        disabled={!tauriAvailable || !plugin.enabled || Boolean(runningCmd)}
                        onClick={() => void handleRunCommand(cmd.name)}
                      >
                        <Icon name="play" className="ico-xs" />
                        <span>{isRunning ? '执行中…' : '运行'}</span>
                      </button>
                    </div>
                    {result && (
                      <pre className={`ext-cmd-output ${result.err ? 'is-error' : ''}`}>{result.text}</pre>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {!hasIssues && logs}

        <details className="ext-block ext-tech-details">
          <summary className="ext-block-head ext-tech-summary">
            <h4>声明与运行状态</h4>
            <span className="ext-count">{isMounted ? '已挂载' : '未挂载'}</span>
          </summary>
          <dl className="ext-effect-ledger">
            <dt>插件声明</dt>
            <dd>{plugin.id}{plugin.version && `@${plugin.version}`} · {plugin.enabled ? '已启用' : '已禁用'}</dd>
            <dt>配置字段</dt>
            <dd>{plugin.hasConfigSchema ? `${schemaFieldsCount} 项` : '未声明'}
              {plugin.hasGlobalConfig && ' · 已保存全局配置'}{plugin.hasProjectConfig && ' · 已保存项目配置'}
            </dd>
            <dt>加载状态</dt>
            <dd>{isMounted ? '已挂载' : status === 'error' ? '加载异常' : '未挂载'}
              {typeof plugin.loadTimeMs === 'number' && ` · ${plugin.loadTimeMs} ms`}
            </dd>
            <dt>注册能力</dt>
            <dd>{immediateCapCount} 常驻 · {deferredCapCount} 延迟 · {commands.length} 命令 · {hooks.length} 钩子</dd>
            <dt>界面扩展</dt>
            <dd>{uiContributions.map(u => u.kind === 'theme' ? `主题：${u.label}` : SLOT_LABELS[u.slot] ?? u.slot).join('、') || '无'}</dd>
          </dl>
        </details>

        {(hasTechMeta || plugin.entryPath) && (
          <details className="ext-block ext-tech-details" open={!plugin.hasConfigSchema && hasTechMeta}>
            <summary className="ext-block-head ext-tech-summary">
              <h4>注册能力、钩子与入口路径</h4>
              <span className="ext-count">
                {capabilities.length || plugin.tools?.length || 0} 工具 · {hooks.length} 钩子
              </span>
            </summary>
            <div className="ext-tech-body">
              {capabilities.length > 0 ? (
                <div className="ext-cap-list">
                  {capabilities.map((cap) => (
                    <div key={cap.name} className="ext-cap-row">
                      <div className="ext-cap-head">
                        <code className="y">{cap.name}</code>
                        {cap.bundle && <span className="tagv">bundle:{cap.bundle}</span>}
                        {cap.readOnly && <span className="tagv">只读</span>}
                        {cap.immediate && <span className="tagv">常驻</span>}
                      </div>
                      {cap.description && <div className="ext-cap-desc">{cap.description}</div>}
                    </div>
                  ))}
                </div>
              ) : plugin.tools && plugin.tools.length > 0 ? (
                <div className="ext-tag-list">
                  {plugin.tools.map((tool) => (
                    <code key={tool} className="ext-pill">{tool}</code>
                  ))}
                </div>
              ) : null}

              {(hooks.length > 0 || snapshotModes.length > 0) && (
                <div className="ext-tag-list">
                  {hooks.map((h) => (
                    <span key={h} className="ext-pill is-hook">钩子 · {HOOK_LABELS[h] ?? h}</span>
                  ))}
                  {snapshotModes.map((m) => (
                    <span key={m} className="ext-pill is-hook">快照 · {m}</span>
                  ))}
                </div>
              )}

              {plugin.entryPath && (
                <div className="ext-path-bar">
                  <span className="ext-path-label">入口</span>
                  <code className="ext-path-val" title={plugin.entryPath}>{plugin.entryPath}</code>
                  {tauriAvailable && (
                    <button
                      type="button"
                      className="play-btn"
                      onClick={() => onOpenPath(plugin.entryPath)}
                    >
                      <Icon name="external" className="ico-xs" />
                      <span>打开</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
