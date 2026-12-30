import React, { useMemo } from 'react';
import { Icon } from '@claw-web/components/Icons';
import type { PluginDescriptor } from '../../bridge/types';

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

      <div className="ext-list-scroll" role="group" aria-label="插件列表">
        {plugins.length === 0 ? (
          <div className="ext-empty-card">
            <Icon name="extensions" className="ext-empty-ico" />
            <strong>尚未发现插件</strong>
            <p>将插件放入全局或项目的 <code>.clawminions/plugins/</code> 目录。</p>
          </div>
        ) : filtered.length === 0 ? (
          <div className="ext-empty-hint">未找到匹配当前筛选条件的插件。</div>
        ) : (
          filtered.map((pl) => {
            const status = resolvePluginStatus(pl);
            const selected = pl.id === selectedId;
            return (
              <button
                key={pl.id}
                type="button"
                aria-pressed={selected}
                disabled={busy}
                className={`ext-plugin-item ${selected ? 'is-selected' : ''} is-${status}`}
                onClick={() => onSelect(pl.id)}
              >
                <span className="ext-plugin-item-head">
                  <span className={`ext-status-dot is-${status}`} aria-hidden="true" />
                  <strong className="ext-plugin-name">{pl.name}</strong>
                  <span className="ext-plugin-source">{formatPluginSourceLabel(pl.source)}</span>
                </span>
                {pl.error ? (
                  <span className="ext-plugin-err">{pl.error}</span>
                ) : (
                  <span className="ext-plugin-desc">
                    {status === 'disabled' ? '已禁用 · ' : status === 'error' ? '加载异常 · ' : ''}
                    {pl.description || pl.id}
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
