import { isHireTool, phrase } from './view-model.js';
import type { ReduceContext } from './reduce-context.js';
import { friendlyActivity, str, strList, summarizeToolArgs } from './reduce-utils.js';

/** Do not parse the human-readable tool target: paths can contain spaces, colons and numeric suffixes. */
function workspaceWritePath(data: Record<string, unknown>): string | undefined {
  if (typeof data.artifactPath === 'string' && data.artifactPath.trim()) return data.artifactPath;
  const args = data.args ?? data.arguments ?? data.argsPreview;
  if (typeof args === 'object' && args) {
    return 'path' in args && typeof args.path === 'string' ? args.path : undefined;
  }
  if (typeof args !== 'string') return;
  // Older LAN gateways sent only a validated path as the write/edit preview.
  if (!args.trimStart().startsWith('{')) return args === data.argsPreview ? args : undefined;
  try {
    const parsed = JSON.parse(args);
    return typeof parsed.path === 'string' ? parsed.path : undefined;
  } catch {
    // The runner clips long arguments. Only recover a complete leading path string.
    const path = args.match(/^\s*\{\s*"path"\s*:\s*("(?:[^"\\]|\\.)*")\s*,/)?.[1];
    if (path) {
      try { return JSON.parse(path); } catch { /* malformed preview */ }
    }
  }
}

export function handleToolStart(ctx: ReduceContext): void {
  const { at, d, id, m, push, findCallItem } = ctx;
  if (!m) return;
  const toolName = str(d.name);
  const summary = summarizeToolArgs(toolName, d);
  const callId = typeof d.toolCallId === 'string' && d.toolCallId ? d.toolCallId : undefined;
  const sendTo = Array.isArray(d.recipients) ? strList(d.recipients) : undefined;
  m.liveThink = undefined;
  m.liveText = undefined;
  m.liveTool = undefined;
  if (callId && findCallItem('act', callId)?.status === 'running') return;
  (m.activeTools ??= []).push({ callId, name: toolName });
  m.activity = friendlyActivity(toolName);
  m.status = 'running';
  if (callId) {
    push('act', `${toolName}${summary ? ' ' + summary : ''}`, {
      from: id,
      callId,
      status: 'running',
      startedAt: at,
      toolName,
      toolTarget: summary || undefined,
      toolArgs: typeof d.arguments === 'string' ? d.arguments : undefined,
      detail: typeof d.arguments === 'string' ? d.arguments : undefined,
      ...(sendTo?.length ? { sendTo } : {}),
    });
  }
}

export function handleToolCompleteToolError(ctx: ReduceContext): void {
  const { v, e, at, relEnd, d, id, m, push, findCallItem, say, recent } = ctx;
  if (!m) return;
  const dur = e.durationMs ?? 0;
  const startMs = Math.max(0, relEnd - dur);
  const toolName = str(d.name);
  const summary = summarizeToolArgs(toolName, d);
  const failed = e.type === 'tool.error' || d.ok === false;
  const callId = typeof d.toolCallId === 'string' && d.toolCallId ? d.toolCallId : undefined;
  const argsText = typeof d.arguments === 'string' ? d.arguments : undefined;
  const resultPreview = typeof d.resultPreview === 'string' ? d.resultPreview : undefined;
  const exitCode = typeof d.exitCode === 'number' ? d.exitCode : undefined;
  const sendTo = Array.isArray(d.recipients) ? strList(d.recipients) : undefined;
  const sendQueued = d.queued === true ? true : undefined;
  m.tools++;
  m.toolMs += dur;
  v.toolMs += dur;
  m.spans.push({ kind: 'tool', startMs, endMs: relEnd, label: toolName, failed });

  const existingAct = findCallItem('act', callId);
  if (m.activeTools) {
    m.activeTools = m.activeTools.filter(call => call.callId !== callId);
    const last = m.activeTools.at(-1);
    if (!last) m.activeTools = undefined;
    // A wait or user question may already have replaced the tool's activity.
    if (m.status === 'running') m.activity = last ? friendlyActivity(last.name) : undefined;
  }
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
    if (/^(?:workspace\.)?(?:write|edit)$/.test(toolName)) {
      const path = workspaceWritePath(d);
      if (path?.trim() && !m.touchedFiles.includes(path)) m.touchedFiles.push(path);
    }
    if (isHireTool(toolName) && /stepBack/.test(summary)) {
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
      if (sendTo?.length) existingAct.sendTo = sendTo;
      if (sendQueued) existingAct.sendQueued = true;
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
        ...(sendTo?.length ? { sendTo } : {}),
        ...(sendQueued ? { sendQueued: true } : {}),
      });
    }
  }
}

export function handleWorkspaceDenied(ctx: ReduceContext): void {
  const { d, id, m, say } = ctx;
  if (m) m.denials++;
  say('err', phrase('evt.denied', { path: str(d.path), scopes: strList(d.writablePaths).join(', ') }), { from: id });
}

export function handleWorkspaceConflict(ctx: ReduceContext): void {
  const { d, id, m, say } = ctx;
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
