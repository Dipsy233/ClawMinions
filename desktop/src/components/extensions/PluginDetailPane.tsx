import React, { useEffect, useState } from 'react';
import { Icon } from '../Icons';
import { PluginConfigForm } from './PluginConfigForm';
import { PluginSlotRenderer } from './PluginSlotRenderer';
import { formatPluginSourceLabel, resolvePluginStatus } from './PluginListPane';
import type { PluginConfigScope } from './configDraft';
import type { PluginConfigPayload, PluginDescriptor } from '../../types/bridge';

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

  useEffect(() => {
    setCmdArgs({});
    setCmdOutput({});
    setRunningCmd(null);
  }, [plugin?.id]);

  if (!plugin) {
    return (
      <div className="ext-detail-empty">
        <Icon name="extensions" className="ext-empty-ico" />
        <strong>选择左侧插件查看详情</strong>
        <p>可查看元信息、工具与命令清单、错误诊断，并直接编辑个性化配置或试运行插件命令。</p>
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
  const infoCount = diagnostics.filter((d) => d.level === 'info').length;
  const highestDiagLevel: 'error' | 'warn' | 'info' | 'clean' =
    errCount > 0 ? 'error' : warnCount > 0 ? 'warn' : infoCount > 0 ? 'info' : 'clean';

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
            <span className={`ext-status-dot is-${status}`} aria-hidden="true" />
            <h3>{plugin.name}</h3>
            {plugin.version && <span className="ext-ver mono">v{plugin.version}</span>}
            <span className="tagv">{formatPluginSourceLabel(plugin.source)}</span>
            <span className={`ext-status-pill is-${status}`}>
              {status === 'active' ? '运行中' : status === 'error' ? '加载异常' : '已禁用'}
            </span>
          </div>
          <div className="ext-detail-sub mono">
            <span>{plugin.id}</span>
            {plugin.author && <span> · {plugin.author}</span>}
            {typeof plugin.loadTimeMs === 'number' && <span> · {plugin.loadTimeMs}ms</span>}
          </div>
        </div>
        <div className="ext-detail-head-actions">
          {plugin.entryPath && tauriAvailable && (
            <button
              type="button"
              className="play-btn"
              title={`打开入口文件：${plugin.entryPath}`}
              onClick={() => onOpenPath(plugin.entryPath)}
            >
              <Icon name="folder" className="ico-xs" />
              <span>源码</span>
            </button>
          )}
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

        {/* Declared Contract vs Runtime Host Effect Ledger */}
        <section className="ext-block ext-effect-ledger">
          <div className="ext-block-head" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <h4>声明契约 vs 运行时挂载 (Effect Ledger)</h4>
            <span
              className={`tagv mono ${
                highestDiagLevel === 'error'
                  ? 'r'
                  : highestDiagLevel === 'warn'
                    ? 'o'
                    : isMounted
                      ? 'g'
                      : 'd'
              }`}
              style={{ marginLeft: 'auto' }}
            >
              {highestDiagLevel === 'error'
                ? `诊断: ${errCount} 错误${warnCount ? ` · ${warnCount} 警告` : ''}`
                : highestDiagLevel === 'warn'
                  ? `诊断: ${warnCount} 警告`
                  : isMounted
                    ? '诊断: 0 异常 · 契约已对齐'
                    : '未挂载 (已禁用)'}
            </span>
          </div>

          <div
            className="ext-effect-grid"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
              gap: 10,
              marginTop: 6,
            }}
          >
            {/* Column 1: Manifest & Declared Contract */}
            <div
              className="ext-effect-col"
              style={{
                padding: '10px 12px',
                borderRadius: 8,
                background: 'var(--bar)',
                border: '1px solid var(--line)',
                display: 'flex',
                flexDirection: 'column',
                gap: 7,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12 }}>
                <strong className="mu">Manifest 声明契约</strong>
                <span className="mono d" style={{ fontSize: 11 }}>
                  {formatPluginSourceLabel(plugin.source)}
                </span>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <span className="ext-effect-item is-declared tagv mono">
                  ID: {plugin.id}
                  {plugin.version ? `@${plugin.version}` : ''}
                </span>
                <span
                  className={`ext-effect-item tagv mono ${
                    plugin.hasConfigSchema ? 'is-declared y' : 'd'
                  }`}
                  data-tip={
                    plugin.hasConfigSchema
                      ? '插件在 Manifest 中声明了结构化配置 Schema，支持双层持久化校验'
                      : '未声明 configSchema'
                  }
                >
                  ConfigSchema: {plugin.hasConfigSchema ? `${schemaFieldsCount || '已声明'} 字段` : '无'}
                </span>
                {plugin.hasConfigSchema && (
                  <span
                    className={`ext-effect-item tagv mono ${
                      hasHotReloadHook ? 'is-mounted g' : 'is-mismatch o'
                    }`}
                    data-tip={
                      hasHotReloadHook
                        ? '已注册 api.onConfigChange 热响应钩子，修改配置无需重载'
                        : '声明了配置 Schema 但未注册 onConfigChange，保存配置将自动触发重载'
                    }
                  >
                    {hasHotReloadHook ? '✓ 热更新就绪' : '↻ 保存触发重载'}
                  </span>
                )}
                {(plugin.hasGlobalConfig || plugin.hasProjectConfig) && (
                  <span className="ext-effect-item is-mounted tagv mono b2">
                    落盘:{' '}
                    {[plugin.hasGlobalConfig ? '全局' : '', plugin.hasProjectConfig ? '项目' : '']
                      .filter(Boolean)
                      .join('+')}
                  </span>
                )}
                <span className="ext-effect-item tagv mono d">
                  开关: {plugin.enabled ? 'Enabled' : 'Disabled'}
                </span>
              </div>
            </div>

            {/* Column 2: Runtime Host Mounted Slots */}
            <div
              className="ext-effect-col"
              style={{
                padding: '10px 12px',
                borderRadius: 8,
                background: 'var(--bar)',
                border: '1px solid var(--line)',
                display: 'flex',
                flexDirection: 'column',
                gap: 7,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12 }}>
                <strong className="mu">Host 运行时实测挂载</strong>
                <span className={`mono ${isMounted ? 'g' : status === 'error' ? 'r' : 'd'}`} style={{ fontSize: 11 }}>
                  {isMounted
                    ? `Active${typeof plugin.loadTimeMs === 'number' ? ` · ${plugin.loadTimeMs}ms` : ''}`
                    : status === 'error'
                      ? '事务已回滚 (0 挂载)'
                      : '未激活'}
                </span>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <span
                  className={`ext-effect-item tagv mono ${mountedCapCount > 0 ? 'is-mounted g' : 'd'}`}
                  data-tip={
                    mountedCapCount > 0
                      ? `常驻能力 ${immediateCapCount} 项 · 延迟激活 (deferred) ${deferredCapCount} 项`
                      : '当前未向 CapabilityRegistry 挂载工具能力'
                  }
                >
                  能力: {mountedCapCount}
                  {deferredCapCount > 0 ? ` (${deferredCapCount} 延迟)` : ''}
                </span>

                <span
                  className={`ext-effect-item tagv mono ${commands.length > 0 ? 'is-mounted b2' : 'd'}`}
                  data-tip={
                    commands.length > 0
                      ? `已激活斜杠命令：${commands.map((c) => `/${c.name}`).join(', ')}`
                      : '当前未挂载斜杠命令'
                  }
                >
                  命令: {commands.length}
                </span>

                <span
                  className={`ext-effect-item tagv mono ${hooks.length > 0 ? 'is-mounted y' : 'd'}`}
                  data-tip={
                    hooks.length > 0
                      ? `已挂载生命周期钩子：${hooks.map((h) => HOOK_LABELS[h] ?? h).join('、')}`
                      : '当前未挂载宿主钩子'
                  }
                >
                  钩子: {hooks.length}
                </span>

                <span
                  className={`ext-effect-item tagv mono ${uiContributions.length > 0 ? 'is-mounted b2' : 'd'}`}
                  data-tip={
                    uiContributions.length > 0
                      ? `仅前端隔离渲染槽位：${uiContributions
                          .map((u) => (u.kind === 'theme' ? `主题:${u.label}` : `${SLOT_LABELS[u.slot] ?? u.slot}`))
                          .join('、')}`
                      : '当前未挂载声明式 UI 槽位'
                  }
                >
                  UI 槽位: {uiContributions.length}
                </span>

                {snapshotModes.length > 0 && (
                  <span className="ext-effect-item is-mounted tagv mono g">
                    快照模式: {snapshotModes.length}
                  </span>
                )}
              </div>
            </div>
          </div>
        </section>

        {(plugin.error || diagnostics.length > 0) && (
          <section className="ext-block">
            <div className="ext-block-head">
              <h4>诊断与运行日志</h4>
              <span className="ext-count">{diagnostics.length || (plugin.error ? 1 : 0)}</span>
            </div>
            <div className="ext-diag-list">
              {plugin.error && !diagnostics.some((d) => d.message === plugin.error) && (
                <div className="ext-diag-row is-error">
                  <span className="ext-diag-badge">error</span>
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
          </section>
        )}

        {detailContributions.length > 0 && (
          <section className="ext-block">
            <div className="ext-block-head">
              <h4>运行概览与快捷操作</h4>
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

        {plugin.hasConfigSchema && (
          <section className="ext-block">
            <div className="ext-block-head">
              <h4>{config?.schema?.title || '个性化配置'}</h4>
              <span className="ext-count">{config?.schema?.fields.length ?? plugin.configSchema?.fields.length ?? 0} 项</span>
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

        {commands.length > 0 && (
          <section className="ext-block">
            <div className="ext-block-head">
              <h4>斜杠命令试运行</h4>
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

        {(hasTechMeta || plugin.entryPath) && (
          <details className="ext-block ext-tech-details" open={!plugin.hasConfigSchema}>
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
