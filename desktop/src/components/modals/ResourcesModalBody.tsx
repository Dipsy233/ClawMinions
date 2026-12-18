import React from 'react';
import type { ResourceStatusSummary } from '../../types/bridge';

export interface ResourcesModalBodyProps {
  resources: ResourceStatusSummary | null;
  busy: boolean;
  onToggleResource: (kind: 'plugin' | 'mcp' | 'skill', id: string) => Promise<void>;
}

export function ResourcesModalBody({
  resources,
  busy,
  onToggleResource,
}: ResourcesModalBodyProps) {
  if (!resources) {
    return <div className="d mono" style={{ fontSize: 12 }}>暂无扩展状态信息。</div>;
  }

  return (
    <>
      <div className="d mono" style={{ fontSize: 11.5 }}>
        插件 ({resources.plugins.length})
      </div>
      {resources.plugins.length === 0 ? (
        <div className="d mono" style={{ fontSize: 12 }}>未发现插件</div>
      ) : (
        resources.plugins.map((pl) => (
          <button
            key={pl.id}
            className="modal-row"
            disabled={busy || pl.source === 'cli'}
            onClick={() => void onToggleResource('plugin', pl.id)}
          >
            <div className="grow">
              <div>{pl.name} <span className="tagv">{pl.source}</span></div>
              <div className="sub">{pl.error || pl.entryPath}</div>
            </div>
            <span className={pl.enabled ? 'g mono' : 'd mono'} style={{ fontSize: 12 }}>
              {pl.enabled ? '已启用' : '已禁用'}
            </span>
          </button>
        ))
      )}

      <div className="d mono" style={{ fontSize: 11.5, marginTop: 6 }}>
        MCP 服务 ({resources.mcp.length})
      </div>
      {resources.mcp.length === 0 ? (
        <div className="d mono" style={{ fontSize: 12 }}>未配置 MCP 服务</div>
      ) : (
        resources.mcp.map((m) => (
          <button
            key={m.name}
            className="modal-row"
            disabled={busy || m.source === 'config'}
            onClick={() => void onToggleResource('mcp', m.name)}
          >
            <div className="grow">
              <div>{m.name} <span className="tagv">{m.source}</span></div>
              <div className="sub">
                {m.error ? m.error : `${m.connected ? '已连接' : '未连接'} · ${m.toolCount} tools`}
              </div>
            </div>
            <span className={m.enabled ? 'g mono' : 'd mono'} style={{ fontSize: 12 }}>
              {m.enabled ? '已启用' : '已禁用'}
            </span>
          </button>
        ))
      )}

      <div className="d mono" style={{ fontSize: 11.5, marginTop: 6 }}>
        技能 Skills ({resources.skills.length})
      </div>
      {resources.skills.length === 0 ? (
        <div className="d mono" style={{ fontSize: 12 }}>未发现 SKILL.md 技能</div>
      ) : (
        resources.skills.map((s) => (
          <button
            key={s.name}
            className="modal-row"
            disabled={busy}
            onClick={() => void onToggleResource('skill', s.name)}
          >
            <div className="grow">
              <div>{s.name} <span className="tagv">{s.source}</span></div>
              <div className="sub">{s.description}</div>
            </div>
            <span className={s.enabled ? 'g mono' : 'd mono'} style={{ fontSize: 12 }}>
              {s.enabled ? '已启用' : '已禁用'}
            </span>
          </button>
        ))
      )}
    </>
  );
}
