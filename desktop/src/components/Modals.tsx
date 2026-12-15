import React, { useEffect, useState } from 'react';
import { Icon } from './Icons';
import { DESKTOP_SLASH_COMMANDS } from '../lib/slashCommands';
import type {
  LimitsConfig,
  ModalKind,
  PluginCommandInfo,
  RecentRunSummary,
  ResourceStatusSummary,
} from '../types/bridge';

export interface ModalsProps {
  open: ModalKind;
  recentRuns: RecentRunSummary[];
  limits: LimitsConfig;
  resources: ResourceStatusSummary | null;
  pluginCommands: PluginCommandInfo[];
  onClose: () => void;
  onResumeRun: (runIdOrDir: string) => Promise<void>;
  onDeleteRun?: (runId: string, directory?: string) => Promise<void>;
  onUpdateLimits: (patch: LimitsConfig, persist: boolean) => Promise<void>;
  onToggleResource: (kind: 'plugin' | 'mcp' | 'skill', id: string) => Promise<void>;
  onReloadResources: () => Promise<void>;
  onRunSlashCommand: (cmdLine: string) => Promise<void>;
}

export function Modals({
  open,
  recentRuns,
  limits,
  resources,
  pluginCommands,
  onClose,
  onResumeRun,
  onDeleteRun,
  onUpdateLimits,
  onToggleResource,
  onReloadResources,
  onRunSlashCommand,
}: ModalsProps) {
  const [maxTokensStr, setMaxTokensStr] = useState(String(limits.limits?.maxTokens ?? 0));
  const [maxConcurrentStr, setMaxConcurrentStr] = useState(String(limits.limits?.maxConcurrent ?? 4));
  const [maxMinionsStr, setMaxMinionsStr] = useState(String(limits.limits?.maxMinions ?? 0));
  const [busy, setBusy] = useState(false);
  const [confirmRunId, setConfirmRunId] = useState<string | null>(null);

  useEffect(() => {
    if (open === 'budget') {
      setMaxTokensStr(String(limits.limits?.maxTokens ?? 0));
      setMaxConcurrentStr(String(limits.limits?.maxConcurrent ?? 4));
      setMaxMinionsStr(String(limits.limits?.maxMinions ?? 0));
    }
  }, [open, limits]);

  if (!open || open === 'models') return null;

  const title =
    open === 'runs'
      ? '历史运行 (/resume)'
      : open === 'budget'
        ? '预算与并发上限 (/budget)'
        : open === 'help'
          ? '斜杠命令清单 (/help)'
          : '扩展、MCP 与技能 (/plugins · /mcp · /skills)';

  const handleSaveLimits = async (persist: boolean) => {
    setBusy(true);
    try {
      const maxTokens = Math.max(0, Math.floor(Number(maxTokensStr) || 0));
      const maxConcurrent = Math.max(1, Math.floor(Number(maxConcurrentStr) || 4));
      const maxMinions = Math.max(0, Math.floor(Number(maxMinionsStr) || 0));
      await onUpdateLimits(
        {
          limits: {
            maxTokens,
            warnTokens: maxTokens > 0 ? Math.floor(maxTokens * 0.8) : 0,
            maxConcurrent,
            maxMinions,
          },
        },
        persist,
      );
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <strong>{title}</strong>
          <span style={{ flex: 1 }} />
          {open === 'help' && (
            <>
              <div className="d mono" style={{ fontSize: 11.5 }}>
                在输入框键入 <code>/</code> 实时弹出候选，支持 ↑↓ 选择、Tab 补全、Enter 执行；点击下方条目可直接执行：
              </div>
              {DESKTOP_SLASH_COMMANDS.map((c) => (
                <button
                  key={c.name}
                  className="modal-row"
                  onClick={() => {
                    onClose();
                    void onRunSlashCommand(`/${c.name}`);
                  }}
                >
                  <div className="grow">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <code className="y">/{c.name}</code>
                      {c.argHint && <span className="d mono" style={{ fontSize: 11.5 }}>{c.argHint}</span>}
                      {c.aliases?.length ? (
                        <span className="tagv">{c.aliases.map((a) => `/${a}`).join(', ')}</span>
                      ) : null}
                    </div>
                    <div className="sub">{c.desc}</div>
                  </div>
                </button>
              ))}
              {pluginCommands.length > 0 && (
                <>
                  <div className="d mono" style={{ fontSize: 11.5, marginTop: 6 }}>
                    插件注册命令 ({pluginCommands.length})
                  </div>
                  {pluginCommands.map((pc) => (
                    <button
                      key={pc.name}
                      className="modal-row"
                      onClick={() => {
                        onClose();
                        void onRunSlashCommand(`/${pc.name}`);
                      }}
                    >
                      <div className="grow">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <code className="b2">/{pc.name}</code>
                          {pc.argHint && <span className="d mono" style={{ fontSize: 11.5 }}>{pc.argHint}</span>}
                          <span className="tagv">plugin</span>
                        </div>
                        <div className="sub">{pc.description}</div>
                      </div>
                    </button>
                  ))}
                </>
              )}
            </>
          )}

          {open === 'resources' && (
            <button
              className="icon-btn"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onReloadResources();
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Icon name="refresh" />
              <span>热重载</span>
            </button>
          )}
          <button className="icon-btn" onClick={onClose}>
            <Icon name="x" />
          </button>
        </div>

        <div className="modal-body">
          {open === 'runs' && (
            <>
              {recentRuns.length === 0 ? (
                <div className="d mono" style={{ fontSize: 12 }}>
                  当前工作区尚无 .claw/runs 历史运行记录。
                </div>
              ) : (
                recentRuns.map((r) => {
                  const isConfirm = confirmRunId === r.runId;
                  return (
                    <div key={r.runId} className="modal-row" style={{ gap: 8 }}>
                      <button
                        type="button"
                        className="grow"
                        style={{ textAlign: 'left', display: 'flex', flexDirection: 'column', gap: 2 }}
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            await onResumeRun(r.directory || r.runId);
                            onClose();
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        <div style={{ fontSize: 13 }}>{r.goal || r.runId}</div>
                        <div className="sub">
                          {r.runId} · {r.status}
                          {r.minions ? ` · ${r.minions} 成员` : ''}
                          {r.totalTokens ? ` · ${r.totalTokens.toLocaleString()} tok` : ''}
                        </div>
                      </button>
                      {onDeleteRun && (
                        <button
                          type="button"
                          className={`ws-run-del inline ${isConfirm ? 'confirm' : ''}`}
                          disabled={busy}
                          onClick={async (e) => {
                            e.stopPropagation();
                            if (!isConfirm) {
                              setConfirmRunId(r.runId);
                              return;
                            }
                            setConfirmRunId(null);
                            setBusy(true);
                            try {
                              await onDeleteRun(r.runId, r.directory);
                            } finally {
                              setBusy(false);
                            }
                          }}
                          title={isConfirm ? '再次点击确认删除' : '删除此会话'}
                        >
                          {isConfirm ? <span>确认删除</span> : <Icon name="trash" className="ico-xs" />}
                        </button>
                      )}
                      <button
                        type="button"
                        className="b2 mono"
                        style={{ fontSize: 12, flexShrink: 0 }}
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            await onResumeRun(r.directory || r.runId);
                            onClose();
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        打开 →
                      </button>
                    </div>
                  );
                })
              )}
            </>
          )}

          {open === 'budget' && (
            <>
              <div className="modal-row" style={{ cursor: 'default' }}>
                <div className="grow">
                  <div>Token 上限（0 表示不限制）</div>
                  <div className="sub">达到 80% 提醒收尾，达到上限后不再发起新模型请求</div>
                </div>
                <input
                  className="preview-url-input"
                  style={{ width: 120, flex: 'none' }}
                  value={maxTokensStr}
                  onChange={(e) => setMaxTokensStr(e.target.value)}
                />
              </div>
              <div className="modal-row" style={{ cursor: 'default' }}>
                <div className="grow">
                  <div>最大并发唤醒（maxConcurrent）</div>
                  <div className="sub">同时执行工具循环的成员上限（默认 4）</div>
                </div>
                <input
                  className="preview-url-input"
                  style={{ width: 120, flex: 'none' }}
                  value={maxConcurrentStr}
                  onChange={(e) => setMaxConcurrentStr(e.target.value)}
                />
              </div>
              <div className="modal-row" style={{ cursor: 'default' }}>
                <div className="grow">
                  <div>成员数量上限（0 表示不限制）</div>
                  <div className="sub">防止无界递归派生</div>
                </div>
                <input
                  className="preview-url-input"
                  style={{ width: 120, flex: 'none' }}
                  value={maxMinionsStr}
                  onChange={(e) => setMaxMinionsStr(e.target.value)}
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                <button className="play-btn" disabled={busy} onClick={() => void handleSaveLimits(false)}>
                  仅本次生效
                </button>
                <button className="send-pill" disabled={busy} onClick={() => void handleSaveLimits(true)}>
                  保存至 limits.json
                </button>
              </div>
            </>
          )}

          {open === 'help' && (
            <>
              <div className="d mono" style={{ fontSize: 11.5 }}>
                在输入框键入 <code>/</code> 实时弹出候选，支持 ↑↓ 选择、Tab 补全、Enter 执行；点击下方条目可直接执行：
              </div>
              {DESKTOP_SLASH_COMMANDS.map((c) => (
                <button
                  key={c.name}
                  className="modal-row"
                  onClick={() => {
                    onClose();
                    void onRunSlashCommand(`/${c.name}`);
                  }}
                >
                  <div className="grow">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <code className="y">/{c.name}</code>
                      {c.argHint && <span className="d mono" style={{ fontSize: 11.5 }}>{c.argHint}</span>}
                      {c.aliases?.length ? (
                        <span className="tagv">{c.aliases.map((a) => `/${a}`).join(', ')}</span>
                      ) : null}
                    </div>
                    <div className="sub">{c.desc}</div>
                  </div>
                </button>
              ))}
              {pluginCommands.length > 0 && (
                <>
                  <div className="d mono" style={{ fontSize: 11.5, marginTop: 6 }}>
                    插件注册命令 ({pluginCommands.length})
                  </div>
                  {pluginCommands.map((pc) => (
                    <button
                      key={pc.name}
                      className="modal-row"
                      onClick={() => {
                        onClose();
                        void onRunSlashCommand(`/${pc.name}`);
                      }}
                    >
                      <div className="grow">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <code className="b2">/{pc.name}</code>
                          {pc.argHint && <span className="d mono" style={{ fontSize: 11.5 }}>{pc.argHint}</span>}
                          <span className="tagv">plugin</span>
                        </div>
                        <div className="sub">{pc.description}</div>
                      </div>
                    </button>
                  ))}
                </>
              )}
            </>
          )}

          {open === 'resources' && (
            <>
              {!resources ? (
                <div className="d mono" style={{ fontSize: 12 }}>暂无扩展状态信息。</div>
              ) : (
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
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
