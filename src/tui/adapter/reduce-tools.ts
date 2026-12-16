import { phrase, type Phrase } from '../model/view-model.js';
import type { ReduceContext } from './reduce-context.js';
import { classifyError, friendlyActivity, parseCapabilityGrants, rootId, str, strList, summarizeToolArgs } from './reduce-utils.js';

export function handleToolStart(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
if (!m) return;
  const toolName = str(d.name);
  const summary = summarizeToolArgs(toolName, d);
  const callId = typeof d.toolCallId === 'string' && d.toolCallId ? d.toolCallId : undefined;
  m.liveThink = undefined;
  m.activity = friendlyActivity(toolName, summary);
  if (m.status !== 'running') m.status = 'running';
  if (callId && !findCallItem('act', callId)) {
    push('act', `${toolName}${summary ? ' ' + summary : ''}`, {
      from: id,
      callId,
      status: 'running',
      startedAt: at,
      toolName,
      toolTarget: summary || undefined,
      toolArgs: typeof d.arguments === 'string' ? d.arguments : undefined,
      detail: typeof d.arguments === 'string' ? d.arguments : undefined,
    });
  }
}

export function handleToolCompleteToolError(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
if (!m) return;
  const dur = e.durationMs ?? 0;
  const startMs = Math.max(0, relEnd - dur);
  const toolName = str(d.name);
  const summary = summarizeToolArgs(toolName, d);
  const failed = e.type === 'tool.error';
  const callId = typeof d.toolCallId === 'string' && d.toolCallId ? d.toolCallId : undefined;
  const argsText = typeof d.arguments === 'string' ? d.arguments : undefined;
  const resultPreview = typeof d.resultPreview === 'string' ? d.resultPreview : undefined;
  const exitCode = typeof d.exitCode === 'number' ? d.exitCode : undefined;
  m.tools++;
  m.toolMs += dur;
  v.toolMs += dur;
  m.spans.push({ kind: 'tool', startMs, endMs: relEnd, label: toolName, failed });

  const existingAct = findCallItem('act', callId);
  if (failed) {
    m.toolErrors++;
    const errMsg = str(d.error);
    if (existingAct) {
      existingAct.status = 'error';
      existingAct.durationMs = dur;
      existingAct.toolResult = errMsg;
      existingAct.at = at;
      if (argsText) { existingAct.toolArgs = argsText; existingAct.detail = argsText; }
    }
    const toolLabel = `${toolName}${summary ? ' ' + summary : ''}`;
    if (/writablePaths|outside writable|not permitted to write/i.test(errMsg)) {
      // An explicit workspace.denied event may already have been counted.
      if (!recent('evt.deniedTool') && !recent('evt.denied')) {
        m.denials++;
        say('err', phrase('evt.deniedTool', { tool: toolLabel, msg: errMsg }), { from: id });
      }
    } else if (/conflict|modified by|stale|re-read/i.test(errMsg)) {
      if (!recent('evt.conflictTool') && !recent('evt.conflict')) {
        m.conflicts++;
        say('warn', phrase('evt.conflictTool', { s: summary || toolName, msg: errMsg }), { from: id });
      }
    } else {
      say('warn', phrase('evt.toolFail', { tool: toolLabel, msg: errMsg.slice(0, 180) }), { from: id });
    }
  } else {
    m.activity = friendlyActivity(toolName, summary);
    if ((toolName === 'write' || toolName === 'edit' || toolName === 'workspace.write' || toolName === 'workspace.edit') && summary && !summary.includes(' ')) {
      const cleanPath = summary.split(':')[0]!;
      if (cleanPath && !m.touchedFiles.includes(cleanPath)) m.touchedFiles.push(cleanPath);
    }
    if ((toolName === 'spawn_team' || toolName === 'org.spawn_team') && /stepBack/.test(summary)) {
      m.stepBack = true;
    }
    if (existingAct) {
      existingAct.text = `${toolName}${summary ? ' ' + summary : ''}`;
      existingAct.status = 'done';
      existingAct.durationMs = dur;
      existingAct.toolName = toolName;
      existingAct.toolTarget = summary || existingAct.toolTarget;
      if (argsText) { existingAct.toolArgs = argsText; existingAct.detail = argsText; }
      if (resultPreview !== undefined) existingAct.toolResult = resultPreview;
      if (exitCode !== undefined) existingAct.exitCode = exitCode;
      existingAct.at = at;
    } else {
      push('act', `${toolName}${summary ? ' ' + summary : ''}`, {
        from: id,
        callId,
        status: 'done',
        startedAt: Math.max(v.startedAt, at - dur),
        durationMs: dur,
        toolName,
        toolTarget: summary || undefined,
        toolArgs: argsText,
        toolResult: resultPreview,
        exitCode,
        detail: argsText,
      });
    }
  }
}

export function handleWorkspaceDenied(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
if (m) m.denials++;
  say('err', phrase('evt.denied', { path: str(d.path), scopes: strList(d.writablePaths).join(', ') }), { from: id });
}

export function handleWorkspaceConflict(ctx: ReduceContext): void {
  const { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent } = ctx;
if (m) m.conflicts++;
  say('warn', phrase('evt.conflict', { path: str(d.path), '@by': str(d.lastWriter) }), { from: id });
}

export const toolHandlers: Record<string, (ctx: ReduceContext) => void> = {
  'tool.start': handleToolStart,
  'tool.complete': handleToolCompleteToolError,
  'tool.error': handleToolCompleteToolError,
  'workspace.denied': handleWorkspaceDenied,
  'workspace.conflict': handleWorkspaceConflict,
};
