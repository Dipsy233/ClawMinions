import React, { useEffect, useState } from 'react';
import { transport } from '../../bridge/transport';
import type { MemberProfilePayload } from '../../bridge/types';
import { MessageCopyButton } from './ChatBubble';
import { Icon } from '@claw-web/components/Icons';
import type { RoomMemberProfile } from './types';

/** Mounted only for the selected profile. Older recordings may need a separate lookup. */
export function MemberPrompt({ id, profile }: { id: string; profile: RoomMemberProfile }) {
  const { initialInstructions, instructions, lookup } = profile;
  const { runId, sessionKey, workspaceKey } = lookup ?? {};
  const [record, setRecord] = useState<MemberProfilePayload | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (initialInstructions !== undefined || !runId) return;
    let stale = false;
    setRecord(undefined);
    // Defer past StrictMode's setup/cleanup probe; never commit a late result after switching members.
    queueMicrotask(async () => {
      if (stale) return;
      try {
        const data = await transport.getMemberProfile(runId, id, { sessionKey, workspaceKey });
        if (!stale) setRecord(data.minionId === id ? data : null);
      } catch {
        if (!stale) setRecord(null);
      }
    });
    return () => { stale = true; };
  }, [initialInstructions, id, runId, sessionKey, workspaceKey, attempt]);

  const loading = initialInstructions === undefined && runId && record === undefined;
  const source = initialInstructions !== undefined ? 'original' : record?.source;
  const prompt = initialInstructions ?? record?.initialInstructions;
  const current = source === 'current' ? prompt : instructions;
  const original = source === 'original' || source === 'preview' ? prompt : undefined;
  const showCurrent = current && current !== original && !original?.startsWith(current);
  return (
    <section className="member-prompt">
      <h3><Icon name="terminal" />最初提示词
        {source === 'preview' && <small>仅有预览</small>}
        {!!original && <MessageCopyButton content={original} label="复制" />}
      </h3>
      {loading ? <span role="status">正在读取…</span>
        : original ? <div className="member-prompt-text">{original}</div>
          : record === null ? <span>读取失败，<button className="inline-link" onClick={() => setAttempt((n) => n + 1)}>重试</button></span>
            : <span>未记录最初提示词</span>}
      {!loading && showCurrent && (
        <details open={!original}>
          <summary>{source === 'current' ? '当前提示词' : '当前记录'}</summary>
          <div className="member-prompt-text">{current}</div>
        </details>
      )}
    </section>
  );
}
