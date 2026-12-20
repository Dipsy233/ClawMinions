import { createContext, useCallback, useContext, useRef, useState } from 'react';

export function useWorkspaceSessionState() {
  const [activeRunId, setActiveRunId] = useState('');
  const [activeSessionKey, setActiveSessionKey] = useState('');
  const [activeWorkspaceKey, setActiveWorkspaceKey] = useState('');
  const activeRunIdRef = useRef('');
  const activeSessionKeyRef = useRef('');
  const activeWorkspaceKeyRef = useRef('');
  const snapshotLoadSeqRef = useRef(0);
  const setFocusedSession = useCallback((runId: string, sessionKey = '') => {
    activeRunIdRef.current = runId.trim(); setActiveRunId(runId.trim());
    activeSessionKeyRef.current = sessionKey.trim(); setActiveSessionKey(sessionKey.trim());
  }, []);
  const setFocusedWorkspaceKey = useCallback((key: string) => {
    activeWorkspaceKeyRef.current = key.trim(); setActiveWorkspaceKey(key.trim());
  }, []);
  return { activeRunId, activeSessionKey, activeWorkspaceKey, activeRunIdRef, activeSessionKeyRef,
    activeWorkspaceKeyRef, snapshotLoadSeqRef, setFocusedSession, setFocusedWorkspaceKey };
}
export const WorkspaceSessionContext = createContext<ReturnType<typeof useWorkspaceSessionState> | null>(null);
export function useWorkspaceSession() {
  const session = useContext(WorkspaceSessionContext);
  if (!session) throw new Error('WorkspaceSessionContext is missing');
  return session;
}
