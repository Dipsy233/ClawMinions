import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Dialog } from '../../ui/Dialog';
import { Icon } from '@claw-web/components/Icons';
import { transport } from '../../bridge/transport';
import { useWorkspaceSession } from '../sessions/WorkspaceSessionContext';
import { ResourceScopeDialog, type ResourceTarget, type ToggleResource } from './ResourceScopeDialog';
import { PluginListPane, type PluginSourceFilter, type PluginStatusFilter } from './PluginListPane';
import { PluginDetailPane } from './PluginDetailPane';
import { PluginScaffoldDialog } from './PluginScaffoldDialog';
import { PluginSlotRenderer } from './PluginSlotRenderer';
import { McpSkillsTabs } from './McpSkillsTabs';
import type { PluginConfigScope } from './configDraft';
import { collectSlotContributions, type ExtensionsTab } from './slots';
import type {
  CreatePluginScaffoldOptions,
  PluginConfigPayload,
  ResourceStatusSummary,
} from '../../bridge/types';

export { collectSlotContributions, type ExtensionsTab };

export interface ExtensionsModalProps {
  open: boolean;
  initialTab?: ExtensionsTab;
  resources: ResourceStatusSummary | null;
  tauriAvailable: boolean;
  onClose: () => void;
  onResourcesChange: (next: ResourceStatusSummary | null) => void;
  onToggleResource: ToggleResource;
  onReloadResources: () => Promise<void>;
  onRunPluginCommand: (name: string, args?: string) => Promise<{ output: string; notifications: string[] } | void>;
  onNotify: (msg: string, err?: boolean) => void;
}

/**
 * Modular Extensions & Plugins Manager modal.
 * Orchestrates Plugin List/Detail/Config/Scaffold, declarative plugin UI slots, and MCP/Skills tabs.
 */
export function ExtensionsModal({
  open,
  initialTab = 'plugins',
  resources,
  tauriAvailable,
  onClose,
  onResourcesChange,
  onToggleResource,
  onReloadResources,
  onRunPluginCommand,
  onNotify,
}: ExtensionsModalProps) {
  const { activeWorkspaceKey, activeWorkspaceKeyRef } = useWorkspaceSession();
  const [toggleTarget, setToggleTarget] = useState<ResourceTarget>();
  const [tab, setTab] = useState<ExtensionsTab>(initialTab);
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(() => resources?.plugins?.[0]?.id ?? null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [sourceFilter, setSourceFilter] = useState<PluginSourceFilter>('all');
  const [statusFilter, setStatusFilter] = useState<PluginStatusFilter>('all');
  const [busy, setBusy] = useState(false);
  const [scaffoldOpen, setScaffoldOpen] = useState(false);
  const [configDirty, setConfigDirty] = useState(false);
  const [discardAction, setDiscardAction] = useState<{ kind: 'close' } | { kind: 'select'; id: string } | { kind: 'tab'; tab: ExtensionsTab } | null>(null);

  // Per-plugin config cache for currently selected plugin
  const [configPayload, setConfigPayload] = useState<PluginConfigPayload | null>(null);
  const [configLoading, setConfigLoading] = useState(false);
  const [configError, setConfigError] = useState('');

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setConfigDirty(false);
      setDiscardAction(null);
      setScaffoldOpen(false);
    }
  }, [open, initialTab]);

  const plugins = resources?.plugins ?? [];
  const mcpCount = resources?.mcp?.length ?? 0;
  const skillCount = resources?.skills?.length ?? 0;

  useEffect(() => {
    if (!open) return;
    if (plugins.length === 0) {
      setSelectedPluginId(null);
      return;
    }
    const firstPlugin = plugins[0];
    if (firstPlugin && (!selectedPluginId || !plugins.some((p) => p.id === selectedPluginId))) {
      setSelectedPluginId(firstPlugin.id);
    }
  }, [open, plugins, selectedPluginId]);

  const selectedPlugin = useMemo(
    () => plugins.find((p) => p.id === selectedPluginId) ?? null,
    [plugins, selectedPluginId],
  );

  const loadPluginConfig = useCallback(
    async (pluginId: string) => {
      if (!tauriAvailable) {
        setConfigPayload(null);
        setConfigError('');
        return;
      }
      setConfigLoading(true);
      setConfigError('');
      try {
        const res = await transport.getPluginConfig(pluginId, activeWorkspaceKey);
        setConfigPayload(res);
      } catch (err) {
        setConfigPayload(null);
        setConfigError(err instanceof Error ? err.message : String(err));
      } finally {
        setConfigLoading(false);
      }
    },
    [tauriAvailable, activeWorkspaceKey],
  );

  useEffect(() => {
    if (!open || tab !== 'plugins' || !selectedPlugin?.hasConfigSchema) {
      setConfigPayload(null);
      setConfigError('');
      setConfigLoading(false);
      return;
    }
    let active = true;
    setConfigLoading(true);
    setConfigError('');
    if (!tauriAvailable) {
      setConfigLoading(false);
      setConfigPayload(
        selectedPlugin.configSchema
          ? {
              pluginId: selectedPlugin.id,
              schema: selectedPlugin.configSchema,
              defaults: {},
              global: {},
              project: {},
              effective: {},
            }
          : null,
      );
      return;
    }
    void transport
      .getPluginConfig(selectedPlugin.id, activeWorkspaceKey)
      .then((res) => {
        if (active) setConfigPayload(res);
      })
      .catch((err) => {
        if (active) {
          setConfigPayload(null);
          setConfigError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (active) setConfigLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, tab, selectedPlugin?.id, selectedPlugin?.hasConfigSchema, tauriAvailable, activeWorkspaceKey]);

  const headerContributions = useMemo(
    () => collectSlotContributions(resources, 'extensions-header'),
    [resources],
  );

  if (!open) return null;

  const commitLeaveAction = (
    action: { kind: 'close' } | { kind: 'select'; id: string } | { kind: 'tab'; tab: ExtensionsTab },
  ) => {
    setDiscardAction(null);
    setConfigDirty(false);
    if (action.kind === 'close') {
      onClose();
    } else if (action.kind === 'select') {
      setSelectedPluginId(action.id);
      setMobileDetailOpen(true);
    } else {
      setTab(action.tab);
    }
  };

  const requestAction = (
    action: { kind: 'close' } | { kind: 'select'; id: string } | { kind: 'tab'; tab: ExtensionsTab },
  ) => {
    if (busy) return;
    if (action.kind === 'select' && action.id === selectedPluginId) {
      setMobileDetailOpen(true);
      return;
    }
    if (action.kind === 'tab' && action.tab === tab) return;
    if (configDirty) setDiscardAction(action);
    else commitLeaveAction(action);
  };

  const handleToggle = async (kind: 'plugin' | 'mcp' | 'skill', id: string) => {
    if (configDirty) return onNotify('请先保存或撤销插件配置修改', true);
    setToggleTarget({ kind, id });
  };

  const handleReload = async () => {
    setBusy(true);
    try {
      await onReloadResources();
      if (selectedPlugin?.hasConfigSchema && tauriAvailable) {
        await loadPluginConfig(selectedPlugin.id);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSaveConfig = async (
    pluginId: string,
    scope: PluginConfigScope,
    values: Record<string, unknown>,
    options?: { reset?: boolean },
  ) => {
    if (!tauriAvailable) {
      onNotify('保存插件配置需要在 Tauri 桌面环境中运行', true);
      return;
    }
    setBusy(true);
    try {
      const res = await transport.updatePluginConfig(pluginId, scope, values, { ...options, workspaceKey: activeWorkspaceKey });
      if (activeWorkspaceKeyRef.current !== activeWorkspaceKey) return;
      if (res.config) setConfigPayload(res.config);
      if (res.resources) onResourcesChange(res.resources);
      setConfigDirty(false);
      onNotify(
        options?.reset
          ? `已重置插件 ${pluginId} 的${scope === 'project' ? '项目' : '全局'}配置`
          : `插件 ${pluginId} 配置已保存并热生效`,
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCreateScaffold = async (options: CreatePluginScaffoldOptions) => {
    if (!tauriAvailable) {
      onNotify('新建插件需要在 Tauri 桌面环境中运行', true);
      return;
    }
    setBusy(true);
    try {
      const res = await transport.createPluginScaffold(options, activeWorkspaceKey);
      if (activeWorkspaceKeyRef.current !== activeWorkspaceKey) return;
      if (res.resources) onResourcesChange(res.resources);
      setScaffoldOpen(false);
      setTab('plugins');
      setSelectedPluginId(res.created.id);
      setMobileDetailOpen(true);
      onNotify(`已创建插件「${res.created.name}」并加载完成`);
    } finally {
      setBusy(false);
    }
  };

  const warnings = resources?.warnings ?? [];

  return (
    <>
      <Dialog
        title="扩展、插件与技能中心"
        className="ext-mgr-card"
        onClose={() => requestAction({ kind: 'close' })}
      >
        <div className="modal-head ext-head">
          <strong>扩展中心</strong>
          <div className="ext-tabs" role="tablist" aria-label="扩展分类">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'plugins'}
              className={`ext-tab-btn ${tab === 'plugins' ? 'on' : ''}`}
              onClick={() => requestAction({ kind: 'tab', tab: 'plugins' })}
            >
              插件
              <span className="ext-tab-count">{plugins.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'mcp'}
              className={`ext-tab-btn ${tab === 'mcp' ? 'on' : ''}`}
              onClick={() => requestAction({ kind: 'tab', tab: 'mcp' })}
            >
              MCP 服务
              <span className="ext-tab-count">{mcpCount}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'skills'}
              className={`ext-tab-btn ${tab === 'skills' ? 'on' : ''}`}
              onClick={() => requestAction({ kind: 'tab', tab: 'skills' })}
            >
              技能
              <span className="ext-tab-count">{skillCount}</span>
            </button>
          </div>
          <span style={{ flex: 1 }} />
          {tab === 'plugins' && tauriAvailable && (
            <button
              type="button"
              className="play-btn"
              disabled={busy}
              onClick={() => configDirty ? onNotify('请先保存或撤销插件配置修改', true) : setScaffoldOpen(true)}
            >
              <Icon name="plus" className="ico-xs" />
              <span>新建插件</span>
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            disabled={busy || configDirty}
            title="热重载扩展"
            onClick={() => void handleReload()}
          >
            <Icon name="refresh" />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭"
            disabled={busy}
            onClick={() => requestAction({ kind: 'close' })}
          >
            <Icon name="x" />
          </button>
        </div>

        {headerContributions.length > 0 && (
          <div className="ext-header-slots">
            <PluginSlotRenderer
              contributions={headerContributions}
              compact
              disabled={busy || !tauriAvailable}
              onRunCommand={async (cmd, args) => {
                await onRunPluginCommand(cmd, args ?? '');
              }}
              onNotify={onNotify}
            />
          </div>
        )}

        {warnings.length > 0 && (
          <div className="ext-warnings-bar" role="status">
            <Icon name="info" className="ico-xs" />
            <span>{warnings[0]}{warnings.length > 1 ? `（另有 ${warnings.length - 1} 条警告）` : ''}</span>
          </div>
        )}

        <div className="ext-body">
          {tab === 'plugins' ? (
            <div className={`ext-split ${mobileDetailOpen ? 'is-detail' : ''}`}>
              <PluginListPane
                plugins={plugins}
                selectedId={selectedPluginId}
                search={search}
                sourceFilter={sourceFilter}
                statusFilter={statusFilter}
                busy={busy}
                onSearchChange={setSearch}
                onSourceFilterChange={setSourceFilter}
                onStatusFilterChange={setStatusFilter}
                onSelect={(id) => requestAction({ kind: 'select', id })}
              />
              <PluginDetailPane
                key={selectedPluginId}
                plugin={selectedPlugin}
                config={configPayload?.pluginId === selectedPluginId ? configPayload : null}
                configLoading={configLoading}
                configError={configError}
                busy={busy}
                tauriAvailable={tauriAvailable}
                onBack={() => setMobileDetailOpen(false)}
                onTogglePlugin={(id) => handleToggle('plugin', id)}
                onOpenPath={(p) =>
                  void transport.openPathExternal(p).catch((err) => {
                    onNotify(err instanceof Error ? err.message : String(err), true);
                  })
                }
                onOpenUrl={(url) =>
                  void transport.openUrlExternal(url).catch((err) => {
                    onNotify(err instanceof Error ? err.message : String(err), true);
                  })
                }
                onReloadConfig={loadPluginConfig}
                onSaveConfig={handleSaveConfig}
                onRunPluginCommand={onRunPluginCommand}
                onConfigDirtyChange={setConfigDirty}
                onNotify={onNotify}
              />
            </div>
          ) : (
            <McpSkillsTabs
              key={tab}
              tab={tab}
              resources={resources}
              busy={busy}
              onToggleResource={(kind, id) => handleToggle(kind, id)}
            />
          )}
        </div>
      </Dialog>

      {toggleTarget && <ResourceScopeDialog target={toggleTarget} onClose={() => setToggleTarget(undefined)} onToggle={onToggleResource} />}
      {scaffoldOpen && (
        <PluginScaffoldDialog
          busy={busy}
          onClose={() => setScaffoldOpen(false)}
          onCreate={handleCreateScaffold}
        />
      )}

      {discardAction && (
        <Dialog nested title="放弃未保存的插件配置" onClose={() => setDiscardAction(null)}>
          <div className="modal-head"><strong>插件配置尚未保存</strong></div>
          <div className="modal-body">
            <p>当前插件配置表单有未保存修改，继续操作将丢弃这些改动。</p>
            <div className="discard-actions">
              <button type="button" className="play-btn" data-initial-focus onClick={() => setDiscardAction(null)}>
                继续编辑
              </button>
              <button type="button" className="play-btn" onClick={() => commitLeaveAction(discardAction)}>
                放弃修改
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
