import { useLayoutEffect, useRef, useState } from 'react';
import { historyBeforeSeq, prependChatHistory } from '@claw-view';
import { transport } from '../../bridge/transport';
import type { ChatPaneProps } from './types';

/** An older page extends the active projection; it never replays live events or moves the subscription. */
export function useEarlierMessages(
  { view, activeSessionKey: sessionKey, activeWorkspaceKey: workspaceKey, disconnected, switchingSession,
    tauriAvailable, onHistoryChange }: ChatPaneProps,
  reveal: () => boolean,
) {
  const runId = view.runId;
  const disabled = !tauriAvailable || disconnected || switchingSession;
  const beforeSeq = historyBeforeSeq(view);
  const pending = useRef<object | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'failed' | 'skipped'>('idle');
  const latest = useRef(reveal);
  // The reader can keep scrolling, filtering or searching during the IPC round-trip.
  useLayoutEffect(() => { latest.current = reveal; });
  useLayoutEffect(() => {
    setStatus('idle');
    return () => { pending.current = null; };
  }, [view, runId, sessionKey, workspaceKey, disabled]);

  async function load() {
    if (!runId || disabled || beforeSeq === undefined || pending.current) return;
    const request = {};
    pending.current = request;
    setStatus('loading');
    try {
      const page = await transport.getRunHistory(runId, beforeSeq, { sessionKey, workspaceKey });
      if (pending.current !== request) return;
      if (page.runId !== runId || (page.sessionKey && sessionKey && page.sessionKey !== sessionKey)
        || (page.workspaceKey && workspaceKey && page.workspaceKey !== workspaceKey)
        || !prependChatHistory(view, page, beforeSeq)) {
        setStatus('failed');
        return;
      }
      onHistoryChange?.();
      setStatus(latest.current() ? 'idle' : 'skipped');
    } catch {
      if (pending.current === request) setStatus('failed');
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }

  return runId && beforeSeq !== undefined ? { load, disabled: disabled || status === 'loading', status } : undefined;
}
