import React, { useMemo, useState } from 'react';
import { Icon } from '@claw-web/components/Icons';
import { formatPluginSourceLabel } from './PluginListPane';
import type { ResourceStatusSummary } from '../../bridge/types';

export interface McpSkillsTabsProps {
  tab: 'mcp' | 'skills';
  resources: ResourceStatusSummary | null;
  busy: boolean;
  onToggleResource: (kind: 'mcp' | 'skill', id: string) => Promise<void>;
}

export function McpSkillsTabs({
  tab,
  resources,
  busy,
  onToggleResource,
}: McpSkillsTabsProps) {
  const [search, setSearch] = useState('');
  const q = search.trim().toLowerCase();

  const mcpList = useMemo(() => {
    const items = resources?.mcp ?? [];
    if (!q) return items;
    return items.filter((m) => `${m.name} ${m.source} ${m.error ?? ''}`.toLowerCase().includes(q));
  }, [resources?.mcp, q]);

  const skillList = useMemo(() => {
    const items = resources?.skills ?? [];
    if (!q) return items;
    return items.filter((s) => `${s.name} ${s.description} ${s.source}`.toLowerCase().includes(q));
  }, [resources?.skills, q]);

  if (!resources) {
    return <div className="ext-empty-hint">暂无扩展状态信息。</div>;
  }

  return (
    <div className="ext-simple-tab">
      <div className="ext-filter-bar">
        <div className="ext-search-box">
          <Icon name="search" className="ico-xs" />
          <input
            type="text"
            className="ext-search-input"
            placeholder={tab === 'mcp' ? '搜索 MCP 服务名称…' : '搜索技能名称或简介…'}
            aria-label={tab === 'mcp' ? '搜索 MCP 服务' : '搜索技能'}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search && (
            <button
              type="button"
              className="ext-clear-btn"
              aria-label="清空搜索"
              onClick={() => setSearch('')}
            >
              <Icon name="x" className="ico-xs" />
            </button>
          )}
        </div>
      </div>

      <div className="ext-simple-scroll">
        {tab === 'mcp' ? (
          mcpList.length === 0 ? (
            <div className="ext-empty-hint">
              {(resources.mcp?.length ?? 0) === 0
                ? '未配置 MCP 服务（可在 ~/.clawminions/mcp.json 或项目 .clawminions/mcp/ 中添加）。'
                : '未找到匹配的 MCP 服务。'}
            </div>
          ) : (
            mcpList.map((m) => (
              <div key={m.name} className={`ext-simple-row ${m.error ? 'is-error' : ''}`}>
                <div className="grow">
                  <div className="ext-simple-title">
                    <span className={`ext-status-dot is-${m.error ? 'error' : m.enabled && m.connected ? 'active' : 'disabled'}`} />
                    <strong>{m.name}</strong>
                    <span className="mu">{formatPluginSourceLabel(m.source)}</span>
                  </div>
                  <div className="ext-simple-sub">
                    {m.error ? m.error : !m.enabled ? '已禁用' : m.connected ? `已连接 · ${m.toolCount} 个工具` : '未连接'}
                  </div>
                </div>
                <input
                  type="checkbox"
                  role="switch"
                  className="ext-switch"
                  aria-label={`${m.enabled ? '禁用' : '启用'} MCP 服务 ${m.name}`}
                  checked={m.enabled}
                  disabled={busy || m.source === 'config'}
                  onChange={() => void onToggleResource('mcp', m.name)}
                />
              </div>
            ))
          )
        ) : skillList.length === 0 ? (
          <div className="ext-empty-hint">
            {(resources.skills?.length ?? 0) === 0
              ? '未发现 SKILL.md 技能（可放在 ~/.clawminions/skills/ 或项目 .clawminions/skills/）。'
              : '未找到匹配的技能。'}
          </div>
        ) : (
          skillList.map((s) => (
            <div key={s.name} className="ext-simple-row">
              <div className="grow">
                <div className="ext-simple-title">
                  <span className={`ext-status-dot is-${s.enabled ? 'active' : 'disabled'}`} />
                  <strong>{s.name}</strong>
                  <span className="mu">{formatPluginSourceLabel(s.source)}</span>
                  <code className="d">/skill:{s.name}</code>
                  {s.disableModelInvocation && <span className="tagv">仅手动</span>}
                </div>
                <div className="ext-simple-sub">{s.description || '无描述'}</div>
              </div>
              <input
                type="checkbox"
                role="switch"
                className="ext-switch"
                aria-label={`${s.enabled ? '禁用' : '启用'}技能 ${s.name}`}
                checked={s.enabled}
                disabled={busy}
                onChange={() => void onToggleResource('skill', s.name)}
              />
            </div>
          ))
        )}
      </div>
    </div>
  );
}
