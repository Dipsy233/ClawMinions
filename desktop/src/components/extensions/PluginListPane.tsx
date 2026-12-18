import React, { useMemo } from 'react';
import { Icon } from '../Icons';
import type { PluginDescriptor } from '../../types/bridge';

export type PluginSourceFilter = 'all' | 'project' | 'global' | 'cli';
export type PluginStatusFilter = 'all' | 'active' | 'disabled' | 'error';

export interface PluginListPaneProps {
  plugins: PluginDescriptor[];
  selectedId: string | null;
  search: string;
  sourceFilter: PluginSourceFilter;
  statusFilter: PluginStatusFilter;
  busy: boolean;
  onSearchChange: (q: string) => void;
  onSourceFilterChange: (next: PluginSourceFilter) => void;
  onStatusFilterChange: (next: PluginStatusFilter) => void;
  onSelect: (id: string) => void;
  onTogglePlugin: (id: string) => Promise<void>;
  onOpenCreate: () => void;
}

export function resolvePluginStatus(pl: PluginDescriptor): 'active' | 'disabled' | 'error' {
  if (pl.status) return pl.status;
  if (pl.error) return 'error';
  return pl.enabled ? 'active' : 'disabled';
}

export function formatPluginSourceLabel(source: PluginDescriptor['source']): string {
  switch (source) {
    case 'project':
      return '项目';
    case 'global':
      return '全局';
    case 'cli':
      return 'CLI';
    case 'config':
      return '配置';
    case 'inline':
      return '内联';
    default:
      return source;
  }
}

export function PluginListPane({
  plugins,
  selectedId,
  search,
  sourceFilter,
  statusFilter,
  busy,
  onSearchChange,
  onSourceFilterChange,
  onStatusFilterChange,
  onSelect,
  onTogglePlugin,
  onOpenCreate,
}: PluginListPaneProps) {
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return plugins.filter((pl) => {
      const status = resolvePluginStatus(pl);
      if (statusFilter !== 'all' && status !== statusFilter) return false;
      if (sourceFilter !== 'all') {
        if (sourceFilter === 'cli') {
          if (pl.source !== 'cli' && pl.source !== 'config' && pl.source !== 'inline') return false;
        } else if (pl.source !== sourceFilter) {
          return false;
        }
      }
      if (!q) return true;
      const haystack = [
        pl.id,
        pl.name,
        pl.description ?? '',
        pl.author ?? '',
        ...(pl.tags ?? []),
        ...(pl.tools ?? []),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [plugins, search, sourceFilter, statusFilter]);

  const errorCount = useMemo(
    () => plugins.filter((p) => resolvePluginStatus(p) === 'error').length,
    [plugins],
  );

  return (
    <div className="ext-list-pane">
      <div className="ext-filter-bar">
        <div className="ext-search-box">
          <Icon name="search" className="ico-xs" />
          <input
            type="text"
            className="ext-search-input"
            placeholder="搜索插件名称、标签或工具…"
            aria-label="搜索插件"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
          />
          {search && (
            <button
              type="button"
              className="ext-clear-btn"
              aria-label="清空搜索"
              onClick={() => onSearchChange('')}
            >
              <Icon name="x" className="ico-xs" />
            </button>
          )}
        </div>
        <div className="ext-filter-pills">
          <select
            className="ext-select-mini"
            aria-label="按来源筛选"
            value={sourceFilter}
            onChange={(e) => onSourceFilterChange(e.target.value as PluginSourceFilter)}
          >
            <option value="all">全部来源</option>
            <option value="project">项目插件</option>
            <option value="global">全局插件</option>
            <option value="cli">CLI / 配置</option>
          </select>
          <select
            className="ext-select-mini"
            aria-label="按状态筛选"
            value={statusFilter}
            onChange={(e) => onStatusFilterChange(e.target.value as PluginStatusFilter)}
          >
            <option value="all">全部状态</option>
            <option value="active">已启用</option>
            <option value="disabled">已禁用</option>
            <option value="error">异常{errorCount > 0 ? ` (${errorCount})` : ''}</option>
          </select>
        </div>
      </div>

      <div className="ext-list-scroll" role="listbox" aria-label="插件列表">
        {plugins.length === 0 ? (
          <div className="ext-empty-card">
            <Icon name="extensions" className="ext-empty-ico" />
            <strong>尚未发现插件</strong>
            <p>可将插件放入全局或项目 `.clawminions/plugins/` 目录，或直接生成模板骨架。</p>
            <button type="button" className="send-pill" onClick={onOpenCreate}>
              <Icon name="plus" className="ico-xs" />
              <span>新建自定义插件</span>
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="ext-empty-hint">未找到匹配当前筛选条件的插件。</div>
        ) : (
          filtered.map((pl) => {
            const status = resolvePluginStatus(pl);
            const selected = pl.id === selectedId;
            const toolCount = pl.capabilities?.length ?? pl.tools?.length ?? 0;
            const cmdCount = pl.commands?.length ?? 0;
            const canToggle = pl.source === 'global' || pl.source === 'project';

            return (
              <div
                key={pl.id}
                role="option"
                aria-selected={selected}
                tabIndex={0}
                className={`ext-plugin-item ${selected ? 'is-selected' : ''} is-${status}`}
                onClick={() => onSelect(pl.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(pl.id);
                  }
                }}
              >
                <div className="ext-plugin-item-head">
                  <span className={`ext-status-dot is-${status}`} aria-hidden="true" />
                  <strong className="ext-plugin-name">{pl.name}</strong>
                  {pl.version && <span className="ext-ver mono">v{pl.version}</span>}
                  <span className="tagv">{formatPluginSourceLabel(pl.source)}</span>
                  <span style={{ flex: 1 }} />
                  <input
                    type="checkbox"
                    role="switch"
                    className="ext-switch"
                    aria-label={`${pl.enabled ? '禁用' : '启用'}插件 ${pl.name}`}
                    checked={pl.enabled}
                    disabled={busy || !canToggle}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => void onTogglePlugin(pl.id)}
                  />
                </div>
                {pl.description && (
                  <div className="ext-plugin-desc">{pl.description}</div>
                )}
                {pl.error && (
                  <div className="ext-plugin-err">{pl.error}</div>
                )}
                <div className="ext-plugin-meta">
                  <span className="mono">{pl.id}</span>
                  {toolCount > 0 && <span>{toolCount} 工具</span>}
                  {cmdCount > 0 && <span>{cmdCount} 命令</span>}
                  {pl.hasConfigSchema && <span className="ext-cfg-badge">可配置</span>}
                  {(pl.uiContributions?.length ?? 0) > 0 && (
                    <span className="ext-ui-badge">{pl.uiContributions!.length} 扩展</span>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
