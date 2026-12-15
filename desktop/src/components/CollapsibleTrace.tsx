import React, { useEffect, useRef, useState } from 'react';
import { Icon } from './Icons';

export interface CollapsibleTraceProps {
  kind: 'think' | 'tool';
  status: 'running' | 'done' | 'error';
  /** Optional agent tag shown when displaying sub-agent traces in main room / live dock */
  agentName?: string;
  agentColor?: string;
  /** For tool traces: raw tool name (e.g. 'shell', 'workspace.read', 'edit', 'spawn_team') */
  toolName?: string;
  /** Short 1-line summary (command, file path, or latest thinking snippet) */
  summary: string;
  /** Full text content (thinking body or formatted tool arguments) */
  detailText?: string;
  /** Tool execution output / error message */
  resultText?: string;
  /** Optional exit code for shell commands */
  exitCode?: number;
  /** Duration in milliseconds when completed */
  durationMs?: number;
  /** Start epoch ms for live elapsed counter while running */
  startedAt?: number;
  nowMs?: number;
  /** Optional file path to open in diff drawer for write/edit tools */
  diffFilePath?: string;
  onOpenDiff?: (path: string) => void;
  /** Optional click to jump to agent room */
  onJumpAgent?: () => void;
  /** Optional controlled open state */
  open?: boolean;
  onToggleOpen?: () => void;
  /** Pop-in animation on new trace */
  animatePop?: boolean;
  /** Indent under agent avatar column when rendered inside main/member feed */
  indented?: boolean;
}

interface ToolPresentation {
  label: string;
  glyph: string;
  glyphCls: string;
  isShell: boolean;
  isFileEdit: boolean;
}

export function classifyTool(rawName?: string): ToolPresentation {
  const name = (rawName || '').replace(/^(?:workspace|org)\./, '').toLowerCase();
  if (name === 'shell') return { label: '执行命令', glyph: '$_', glyphCls: 'y', isShell: true, isFileEdit: false };
  if (name === 'read') return { label: '读取文件', glyph: '⌕', glyphCls: 'b2', isShell: false, isFileEdit: false };
  if (name === 'write') return { label: '写入文件', glyph: '✎', glyphCls: 'g', isShell: false, isFileEdit: true };
  if (name === 'edit') return { label: '编辑文件', glyph: '✎', glyphCls: 'g', isShell: false, isFileEdit: true };
  if (name === 'search') return { label: '搜索代码', glyph: '⌕', glyphCls: 'c', isShell: false, isFileEdit: false };
  if (name === 'ls' || name === 'list') return { label: '浏览目录', glyph: '▤', glyphCls: 'mute', isShell: false, isFileEdit: false };
  if (name === 'spawn' || name === 'spawn_team') return { label: '组建团队', glyph: '✦', glyphCls: 'c', isShell: false, isFileEdit: false };
  if (name === 'send') return { label: '发送消息', glyph: '✉', glyphCls: 'b2', isShell: false, isFileEdit: false };
  if (name === 'wait') return { label: '等待协同', glyph: '◷', glyphCls: 'mute', isShell: false, isFileEdit: false };
  if (name === 'configure' || name === 'connect' || name === 'retire' || name === 'members') {
    return { label: '组织调度', glyph: '⚙', glyphCls: 'o', isShell: false, isFileEdit: false };
  }
  if (name === 'snapshot' || name === 'diff' || name === 'restore') {
    return { label: '工作区快照', glyph: '↺', glyphCls: 'p', isShell: false, isFileEdit: false };
  }
  if (name === 'skill' || name === 'load' || name === 'activate_tools' || name === 'cap.activate') {
    return { label: '加载能力', glyph: '⚡', glyphCls: 'y', isShell: false, isFileEdit: false };
  }
  return { label: rawName || '调用工具', glyph: '⚙', glyphCls: 'mute', isShell: false, isFileEdit: false };
}

function fmtTraceDuration(durationMs?: number, startedAt?: number, nowMs?: number, running = false): string {
  const ms = running && startedAt && nowMs ? Math.max(0, nowMs - startedAt) : durationMs;
  if (ms === undefined || !Number.isFinite(ms)) return running ? '进行中' : '';
  if (ms < 1000) return `${Math.max(100, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatReadableArgs(raw?: string, isShell = false): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (isShell && typeof obj.command === 'string') {
        const cwd = typeof obj.cwd === 'string' && obj.cwd ? ` (cwd: ${obj.cwd})` : '';
        return `${obj.command}${cwd}`;
      }
      return JSON.stringify(obj, null, 2);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function extractLatestLine(text: string): string {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i]!.trim();
    if (t) return t;
  }
  return '';
}

export function extractFirstLine(text: string): string {
  const lines = text.split('\n');
  for (const line of lines) {
    const t = line.trim();
    if (t) return t;
  }
  return '';
}

export function CollapsibleTrace({
  kind,
  status,
  agentName,
  agentColor,
  toolName,
  summary,
  detailText,
  resultText,
  exitCode,
  durationMs,
  startedAt,
  nowMs,
  diffFilePath,
  onOpenDiff,
  onJumpAgent,
  open: controlledOpen,
  onToggleOpen,
  animatePop = false,
  indented = true,
}: CollapsibleTraceProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [popping, setPopping] = useState(animatePop);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);

  const isOpen = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const toggleOpen = () => {
    if (onToggleOpen) onToggleOpen();
    else setInternalOpen((v) => !v);
  };

  useEffect(() => {
    if (!popping) return;
    const id = window.setTimeout(() => setPopping(false), 300);
    return () => window.clearTimeout(id);
  }, [popping]);

  // Keep expanded streaming thinking scrolled to the tail
  useEffect(() => {
    if (!isOpen || status !== 'running' || !bodyScrollRef.current) return;
    const el = bodyScrollRef.current;
    el.scrollTop = el.scrollHeight;
  }, [isOpen, status, detailText, resultText]);

  const isThink = kind === 'think';
  const toolPres = isThink ? null : classifyTool(toolName);
  const durLabel = fmtTraceDuration(durationMs, startedAt, nowMs, status === 'running');
  const readableArgs = isThink ? '' : formatReadableArgs(detailText, toolPres?.isShell);

  const kindLabel = isThink
    ? status === 'running'
      ? '思考中'
      : status === 'error'
        ? '思考中断'
        : '思考过程'
    : toolPres!.label;

  const linePreview = isThink
    ? summary || (status === 'running' ? '正在组织思路…' : '展开查看思考过程')
    : summary || toolName || '';

  const copyPayload = isThink
    ? (detailText || summary).trim()
    : [readableArgs, resultText].filter(Boolean).join('\n\n').trim();

  const handleCopy = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!copyPayload) return;
    if (navigator.clipboard) {
      void navigator.clipboard.writeText(copyPayload).catch(() => {});
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  const stateCls = status === 'running' ? 'is-running' : status === 'error' ? 'is-error' : '';

  return (
    <div className={`trace-row ${indented ? 'is-indented' : ''} ${popping ? 'is-pop' : ''}`}>
      <div className={`trace-card ${isThink ? 'is-think' : 'is-tool'} ${stateCls} ${isOpen ? 'is-open' : ''}`}>
        <button
          type="button"
          className="trace-head"
          onClick={toggleOpen}
          aria-expanded={isOpen}
        >
          <span className="trace-icon" aria-hidden="true">
            {status === 'running' ? (
              <span className="trace-spinner" />
            ) : status === 'error' ? (
              <span className="r">✗</span>
            ) : isThink ? (
              <span className="p">✦</span>
            ) : (
              <span className={toolPres!.glyphCls}>{toolPres!.glyph}</span>
            )}
          </span>

          {agentName && (
            <span
              className={`trace-agent ${onJumpAgent ? 'is-link' : ''}`}
              style={agentColor ? { color: agentColor } : undefined}
              onClick={
                onJumpAgent
                  ? (e) => {
                      e.stopPropagation();
                      onJumpAgent();
                    }
                  : undefined
              }
              title={onJumpAgent ? `查看 ${agentName} 详情` : undefined}
            >
              {agentName}
            </span>
          )}

          <span className={`trace-kind ${isThink && status === 'running' ? 'is-shimmer' : ''}`}>
            {kindLabel}
          </span>

          <span className={`trace-preview ${!isThink ? 'is-mono' : ''}`}>{linePreview}</span>

          {diffFilePath && onOpenDiff && (
            <span
              role="button"
              tabIndex={0}
              className="trace-diff-chip"
              onClick={(e) => {
                e.stopPropagation();
                onOpenDiff(diffFilePath);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  e.stopPropagation();
                  onOpenDiff(diffFilePath);
                }
              }}
            >
              Diff
            </span>
          )}

          <span className="trace-meta">
            {status === 'running' ? (
              <span className="y">{durLabel || '运行中'}</span>
            ) : status === 'error' ? (
              <span className="r">{exitCode !== undefined ? `exit ${exitCode}` : '失败'}{durLabel ? ` · ${durLabel}` : ''}</span>
            ) : (
              <span>{durLabel}</span>
            )}
          </span>

          <Icon name="right" className="trace-chev" />
        </button>

        {isOpen && (
          <div className="trace-body">
            {isThink ? (
              <div className="trace-think-wrap">
                <div className="trace-think-text" ref={bodyScrollRef}>
                  {(detailText || summary).trim() || (status === 'running' ? '等待模型返回推理内容…' : '(无思考内容)')}
                  {status === 'running' && <span className="trace-cursor" />}
                </div>
                {copyPayload && (
                  <div className="trace-foot">
                    <span>{status === 'running' ? '实时流式输出中' : '思考完成'}</span>
                    <button type="button" className="trace-foot-btn" onClick={handleCopy}>
                      {copied ? '✓ 已复制' : '复制思考'}
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="trace-cmd-wrap">
                {(readableArgs || summary) && (
                  <div className="trace-cmd-line">
                    <span className="trace-cmd-prompt">{toolPres?.isShell ? '$' : '›'}</span>
                    <pre className="trace-cmd-args">{readableArgs || summary}</pre>
                  </div>
                )}

                {(resultText || status === 'running') && (
                  <div className={`trace-cmd-out ${status === 'error' ? 'is-err' : ''}`} ref={bodyScrollRef}>
                    {resultText || (status === 'running' ? '正在执行…' : '(无输出)')}
                  </div>
                )}

                <div className="trace-foot">
                  <div className="trace-foot-left">
                    <span className={`trace-status-pill ${status === 'error' ? 'err' : status === 'done' ? 'ok' : 'run'}`}>
                      {status === 'running'
                        ? '运行中'
                        : exitCode !== undefined
                          ? `exit ${exitCode}`
                          : status === 'error'
                            ? '失败'
                            : '成功'}
                    </span>
                    {durLabel && <span>耗时 {durLabel}</span>}
                  </div>
                  <div className="trace-foot-right">
                    {diffFilePath && onOpenDiff && (
                      <button
                        type="button"
                        className="trace-foot-btn y"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenDiff(diffFilePath);
                        }}
                      >
                        查看文件差异 →
                      </button>
                    )}
                    {copyPayload && (
                      <button type="button" className="trace-foot-btn" onClick={handleCopy}>
                        {copied ? '✓ 已复制' : '复制'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
