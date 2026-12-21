import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useClock } from '../hooks/useClock';
import { Icon, type IconName } from './Icons';
import { MessageCopyButton } from './ChatBubble';
import { buildInlineEditDiffLines, DiffViewer } from './DiffViewer';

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
  icon: IconName;
  isShell?: boolean;
  isFileEdit?: boolean;
}

export function classifyTool(rawName?: string): ToolPresentation {
  const name = (rawName || '').replace(/^(?:workspace|org)\./, '').toLowerCase();
  if (name === 'shell') return { label: '执行命令', icon: 'terminal', isShell: true };
  if (name === 'read') return { label: '读取文件', icon: 'file' };
  if (name === 'write') return { label: '写入文件', icon: 'edit', isFileEdit: true };
  if (name === 'edit') return { label: '编辑文件', icon: 'edit', isFileEdit: true };
  if (name === 'search') return { label: '搜索代码', icon: 'search' };
  if (name === 'ls' || name === 'list') return { label: '浏览目录', icon: 'folder' };
  if (name === 'spawn' || name === 'spawn_team') return { label: '组建团队', icon: 'group' };
  if (name === 'send') return { label: '发送消息', icon: 'chat' };
  if (name === 'wait') return { label: '等待协同', icon: 'clock' };
  if (name === 'configure' || name === 'connect' || name === 'retire' || name === 'members') {
    return { label: '组织调度', icon: 'sliders' };
  }
  if (name === 'snapshot' || name === 'diff' || name === 'restore') {
    return { label: '工作区快照', icon: 'history' };
  }
  if (name === 'skill' || name === 'load' || name === 'activate_tools' || name === 'cap.activate') {
    return { label: '加载能力', icon: 'sparkles' };
  }
  return { label: rawName || '调用工具', icon: 'sliders' };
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

function extractPathFromToolArgs(raw?: string, fallbackPath?: string): string | undefined {
  if (fallbackPath) return fallbackPath;
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const obj = JSON.parse(trimmed) as { path?: unknown };
    return typeof obj.path === 'string' && obj.path.trim() ? obj.path.trim() : undefined;
  } catch {
    return undefined;
  }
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

const MAX_INLINE_DIFF_LINES = 24;

const CollapsibleTraceImpl = function CollapsibleTrace({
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
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);

  const isOpen = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const toggleOpen = () => {
    if (onToggleOpen) onToggleOpen();
    else setInternalOpen((v) => !v);
  };

  // Keep expanded streaming thinking scrolled to the tail
  useEffect(() => {
    if (!isOpen || status !== 'running' || !bodyScrollRef.current) return;
    const el = bodyScrollRef.current;
    el.scrollTop = el.scrollHeight;
  }, [isOpen, status, detailText, resultText]);

  const isThink = kind === 'think';
  const toolPres = isThink ? null : classifyTool(toolName);
  const clock = useClock(status === 'running' && !!startedAt && !nowMs);
  const durLabel = fmtTraceDuration(durationMs, startedAt, nowMs ?? clock, status === 'running');
  const inlineDiffLines = useMemo(
    () => (isOpen && !isThink && toolPres?.isFileEdit ? buildInlineEditDiffLines(detailText) : null),
    [isOpen, isThink, toolPres?.isFileEdit, detailText],
  );
  const readableArgs = !isOpen || isThink || inlineDiffLines ? '' : formatReadableArgs(detailText, toolPres?.isShell);
  const resolvedDiffPath = useMemo(
    () => (toolPres?.isFileEdit ? extractPathFromToolArgs(detailText, diffFilePath) : diffFilePath),
    [toolPres?.isFileEdit, detailText, diffFilePath],
  );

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

  const copyPayload = !isOpen ? '' : isThink
    ? (detailText || summary).trim()
    : inlineDiffLines
      ? [inlineDiffLines.join('\n'), resultText].filter(Boolean).join('\n\n').trim()
      : [readableArgs || summary, resultText].filter(Boolean).join('\n\n').trim();
  const stateCls = status === 'running' ? 'is-running' : status === 'error' ? 'is-error' : 'is-done';
  const statusLabel = status === 'running' ? '运行中' : status === 'error' ? '失败' : '成功';
  const exitLabel = exitCode == null ? statusLabel : `exit ${exitCode}`;
  const meta = status === 'error' ? [exitLabel, durLabel].filter(Boolean).join(' · ') : durLabel;

  return (
    <div className={`trace-row ${indented ? 'is-indented' : ''} ${animatePop ? 'is-pop' : ''}`}>
      <div className={`trace-card ${isThink ? 'is-think' : 'is-tool'} ${stateCls} ${isOpen ? 'is-open' : ''}`}>
        <div className="trace-title">
          {agentName && (onJumpAgent ? (
            <button
              type="button"
              className="trace-agent"
              style={{ color: agentColor }}
              onClick={onJumpAgent}
              title={`查看 ${agentName} 详情`}
            >
              {agentName}
            </button>
          ) : (
            <span className="trace-agent" style={{ color: agentColor }}>{agentName}</span>
          ))}
          <button type="button" className="trace-head" onClick={toggleOpen} aria-expanded={isOpen}>
            {status === 'running' ? (
              <span className="trace-spinner" aria-hidden="true" />
            ) : (
              <Icon name={status === 'error' ? 'x' : toolPres?.icon ?? 'sparkles'} />
            )}
            <span className="trace-kind">{kindLabel}</span>
            <span className="trace-preview">{linePreview}</span>
            {meta && <span className="trace-meta">{meta}</span>}
            <Icon name="right" className="trace-chev" />
          </button>
          {resolvedDiffPath && onOpenDiff && (
            <button
              type="button"
              className="trace-diff-chip"
              title={`查看 ${resolvedDiffPath} 差异`}
              onClick={() => onOpenDiff(resolvedDiffPath)}
            >
              查看差异
            </button>
          )}
        </div>
        {isOpen && (
          <div className="trace-body">
            {isThink ? (
              <div className="trace-think-text" ref={bodyScrollRef}>
                {(detailText || summary).trim() || (status === 'running' ? '等待模型返回推理内容…' : '(无思考内容)')}
                {status === 'running' && <span className="trace-cursor" />}
              </div>
            ) : inlineDiffLines ? (
              <>
                <div className="trace-inline-diff">
                  <DiffViewer
                    path={resolvedDiffPath}
                    lines={inlineDiffLines}
                    maxLines={MAX_INLINE_DIFF_LINES}
                    compact
                    onExpandAll={resolvedDiffPath && onOpenDiff ? () => onOpenDiff(resolvedDiffPath) : undefined}
                  />
                  {resolvedDiffPath && onOpenDiff && (
                    <div className="trace-inline-diff-foot" style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
                      <button
                        type="button"
                        className="trace-diff-chip"
                        onClick={() => onOpenDiff(resolvedDiffPath)}
                      >
                        在侧栏查看完整差异 →
                      </button>
                    </div>
                  )}
                </div>
                {resultText && status === 'error' && (
                  <div className="trace-cmd-out" ref={bodyScrollRef}>
                    {resultText}
                  </div>
                )}
              </>
            ) : (
              <>
                {(readableArgs || summary) && (
                  <div className="trace-cmd-line">
                    <span className="trace-cmd-prompt">{toolPres?.isShell ? '$' : '›'}</span>
                    <pre className="trace-cmd-args">{readableArgs || summary}</pre>
                  </div>
                )}
                {(resultText || status === 'running') && (
                  <div className="trace-cmd-out" ref={bodyScrollRef}>
                    {resultText || '正在执行…'}
                  </div>
                )}
              </>
            )}
            <div className="trace-foot">
              <span className="trace-status">{isThink ? kindLabel : exitLabel}</span>
              {copyPayload && <MessageCopyButton content={copyPayload} label={isThink ? '复制思考' : '复制'} />}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export const CollapsibleTrace = React.memo(CollapsibleTraceImpl, (prev, next) => (
  prev.kind === next.kind &&
  prev.status === next.status &&
  prev.agentName === next.agentName &&
  prev.agentColor === next.agentColor &&
  prev.toolName === next.toolName &&
  prev.summary === next.summary &&
  prev.detailText === next.detailText &&
  prev.resultText === next.resultText &&
  prev.exitCode === next.exitCode &&
  prev.durationMs === next.durationMs &&
  prev.startedAt === next.startedAt &&
  prev.nowMs === next.nowMs &&
  prev.diffFilePath === next.diffFilePath &&
  prev.open === next.open &&
  prev.indented === next.indented &&
  prev.animatePop === next.animatePop &&
  Boolean(prev.onOpenDiff) === Boolean(next.onOpenDiff) &&
  Boolean(prev.onJumpAgent) === Boolean(next.onJumpAgent)
));
