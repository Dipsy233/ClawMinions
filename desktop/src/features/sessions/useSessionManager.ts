import { useCallback, useRef, useState } from 'react';
import type { RunView } from '@claw-view';
import { sameWorkspace, workspacePathKey, type WorkspaceRef } from './workspaceIdentity';
import { transport } from '../../bridge/transport';
import type { BridgePhase, BridgeSession } from '../../bridge/bridgeSession';
import type {
  BridgeReadyPayload,
  GitChangedFile,
  RecentRunSummary,
  RunSnapshotPayload,
  WorkspaceRunGroup,
} from '../../bridge/types';

const KNOWN_WS_STORAGE_KEY = 'clawminions.desktop.knownWorkspaces';

function readKnownWorkspaces(): string[] {
  try {
    const raw = localStorage.getItem(KNOWN_WS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())) : [];
  } catch {
    return [];
  }
}

function writeKnownWorkspaces(list: string[]): void {
  try {
    localStorage.setItem(KNOWN_WS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    /* ignore storage quota */
  }
}

export function sameWorkspacePath(a: string, b: string): boolean {
  return workspacePathKey(a) === workspacePathKey(b);
}

function mergeWorkspaceHistory(previous: WorkspaceRunGroup[], incoming: WorkspaceRunGroup[]) {
  return incoming.map((group) => {
    if (!group.historyError) return group;
    const old = previous.find((item) => sameWorkspace(group, item));
    return old ? { ...group, runs: old.runs, hasMore: old.hasMore } : group;
  });
}

export interface UseSessionManagerOptions {
  tauriAvailable: boolean;
  workspacePath: string;
  bridgeConnected: boolean;
  bridgeError: string | null;
  bridgeSession: React.MutableRefObject<BridgeSession>;
  activeRunIdRef: React.MutableRefObject<string>;
  activeSessionKeyRef: React.MutableRefObject<string>;
  activeWorkspaceKeyRef: React.MutableRefObject<string>;
  snapshotLoadSeqRef: React.MutableRefObject<number>;
  viewRef: React.MutableRefObject<RunView>;
  setBridgePhase: React.Dispatch<React.SetStateAction<BridgePhase>>;
  setGitFiles: (files: GitChangedFile[]) => void;
  setRecentRuns: React.Dispatch<React.SetStateAction<RecentRunSummary[]>>;
  setRunningRunIds: React.Dispatch<React.SetStateAction<string[]>>;
  setRunningSessionKeys: React.Dispatch<React.SetStateAction<string[]>>;
  setSwitchingSession: (switching: boolean) => void;
  setRoom: React.Dispatch<React.SetStateAction<string>>;
  applyWorkspaceReadyPayload: (payload: BridgeReadyPayload) => void;
  applyRunSnapshot: (snap: Partial<RunSnapshotPayload>, fallbackId?: string, fallbackSessionKey?: string) => void;
  syncRunSubscription: (
    runId: string | null,
    sinceSeq?: number,
    options?: { sessionKey?: string | null; workspaceKey?: string | null },
  ) => void;
  resetLiveView: () => void;
  refreshGitFiles: () => Promise<void>;
  showToast: (text: string, err?: boolean) => void;
}

/**
 * Manages workspace list persistence, cross-workspace history groups,
 * bridge reconnect/switch, and session lifecycle (new/resume/delete/import/export).
 */
export function useSessionManager(opts: UseSessionManagerOptions) {
  const {
    tauriAvailable,
    workspacePath,
    bridgeConnected,
    bridgeError,
    bridgeSession,
    activeRunIdRef,
    activeSessionKeyRef,
    activeWorkspaceKeyRef,
    snapshotLoadSeqRef,
    viewRef,
    setBridgePhase,
    setGitFiles,
    setRecentRuns,
    setRunningRunIds,
    setRunningSessionKeys,
    setSwitchingSession,
    setRoom,
    applyWorkspaceReadyPayload,
    applyRunSnapshot,
    syncRunSubscription,
    resetLiveView,
    refreshGitFiles,
    showToast,
  } = opts;

  const [knownWorkspaces, setKnownWorkspaces] = useState<string[]>(() => readKnownWorkspaces());
  const [workspaceGroups, setWorkspaceGroups] = useState<WorkspaceRunGroup[]>([]);
  const historyLimits = useRef<Record<string, number>>({});
  const historyRequest = useRef(0);
  const knownWsRef = useRef<string[]>(knownWorkspaces);
  knownWsRef.current = knownWorkspaces;
  const workspaceSwitchSeqRef = useRef(0);

  const rememberWorkspace = useCallback((ws: string): string[] => {
    const trimmed = ws.trim();
    if (!trimmed) return knownWsRef.current;
    const exists = knownWsRef.current.some((x) => sameWorkspacePath(x, trimmed));
    const next = exists ? knownWsRef.current : [trimmed, ...knownWsRef.current].slice(0, 20);
    if (!exists) {
      knownWsRef.current = next;
      setKnownWorkspaces(next);
      writeKnownWorkspaces(next);
    }
    return next;
  }, []);

  const requestWorkspaceGroups = useCallback(
    async (workspaces: string[]) => {
      if (!tauriAvailable) return;
      const request = ++historyRequest.current;
      try {
        const groups = await transport.listWorkspacesRuns(workspaces, { ...historyLimits.current });
        // A delayed refresh must not replace a deeper page or restore a removed project.
        if (request !== historyRequest.current) return;
        setWorkspaceGroups((prev) => mergeWorkspaceHistory(prev, groups));
        return groups;
      } catch {
        if (request !== historyRequest.current) return;
        setWorkspaceGroups((prev) => prev.map((group) => ({ ...group, historyError: true })));
      }
    },
    [tauriAvailable],
  );

  const refreshWorkspaceGroups = useCallback(async (workspaces = knownWsRef.current) => {
    await requestWorkspaceGroups(workspaces);
  }, [requestWorkspaceGroups]);

  const loadMoreHistory = useCallback(async (targets: WorkspaceRunGroup[]) => {
    for (const { workspace, runs, historyError } of targets) {
      // Retry the failed depth rather than skipping a page on each attempt.
      if (!historyError) historyLimits.current[workspace] = runs.length + 10;
    }
    const groups = await requestWorkspaceGroups(knownWsRef.current);
    return targets.every((target) => groups?.some((g) => sameWorkspace(g, target) && !g.historyError));
  }, [requestWorkspaceGroups]);

  const handleReconnectBridge = useCallback(
    async (fresh = false) => {
      if (!tauriAvailable || !bridgeError) return;
      const pendingRunId = fresh
        ? null
        : bridgeSession.current.pendingRun || activeRunIdRef.current || viewRef.current.runId || null;
      bridgeSession.current.begin(pendingRunId);
      setBridgePhase({ kind: 'reconnecting', pendingRunId });
      try {
        await transport.init();
        const target = workspacePath || (await transport.getDefaultWorkspace());
        if (!target) throw new Error('未找到工作区');
        resetLiveView();
        await transport.startBridge(target, true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setBridgePhase({ kind: 'error', message: msg, pendingRunId: bridgeSession.current.pendingRun });
        showToast(msg, true);
      }
    },
    [activeRunIdRef, bridgeError, bridgeSession, resetLiveView, setBridgePhase, showToast, tauriAvailable, viewRef, workspacePath],
  );

  const switchWorkspaceTo = useCallback(
    async (targetPath: string, resumeRunIdOrDir?: string, resumeSessionKey?: string) => {
      const trimmed = targetPath.trim();
      if (!trimmed) return;
      const switchSeq = ++workspaceSwitchSeqRef.current;
      const loadSeq = ++snapshotLoadSeqRef.current;
      const nextKnown = rememberWorkspace(trimmed);

      if (!bridgeConnected) {
        // Fallback when Host is not connected yet (error/booting): boot Host directly.
        bridgeSession.current.begin(resumeRunIdOrDir ?? null);
        setBridgePhase({ kind: 'switching_workspace', targetWorkspace: trimmed });
        try {
          resetLiveView();
          setGitFiles([]);
          await transport.startBridge(trimmed);
          if (!resumeRunIdOrDir) {
            showToast(`已切换工作区：${trimmed}`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setBridgePhase({ kind: 'error', message: msg, pendingRunId: bridgeSession.current.pendingRun });
          showToast(msg, true);
        }
        return;
      }

      setSwitchingSession(true);
      setBridgePhase({ kind: 'switching_workspace', targetWorkspace: trimmed });
      try {
        const payload = await transport.selectWorkspace(trimmed);
        if (switchSeq !== workspaceSwitchSeqRef.current) return;
        resetLiveView();
        applyWorkspaceReadyPayload(payload);
        bridgeSession.current.markReadyImmediate();
        setBridgePhase({ kind: 'ready' });
        const targetRun = resumeRunIdOrDir?.trim() || '';
        const targetSessionKey = resumeSessionKey?.trim() || '';
        const targetWorkspaceKey = payload.workspaceKey || activeWorkspaceKeyRef.current || undefined;

        if (targetRun || targetSessionKey) {
          const snap = await transport.getRunSnapshot(targetRun, {
            sessionKey: targetSessionKey || undefined,
            workspaceKey: targetWorkspaceKey,
          });
          if (switchSeq !== workspaceSwitchSeqRef.current || loadSeq !== snapshotLoadSeqRef.current) return;
          applyRunSnapshot(snap, targetRun, targetSessionKey);
          syncRunSubscription(snap.runId || targetRun || null, snap.lastSeq, {
            sessionKey: snap.sessionKey || targetSessionKey || undefined,
            workspaceKey: snap.workspaceKey || targetWorkspaceKey,
          });
          setRoom('dm');
          void refreshGitFiles();
        } else {
          setRoom('dm');
          syncRunSubscription(null, undefined, {
            sessionKey: null,
            workspaceKey: targetWorkspaceKey,
          });
          showToast(`已切换工作区：${trimmed}`);
        }
        void refreshWorkspaceGroups(nextKnown);
      } catch (err) {
        // Exit rejects pending RPCs too; never overwrite the disconnect banner with 'ready'.
        if (switchSeq !== workspaceSwitchSeqRef.current || !bridgeSession.current.ready) return;
        const msg = err instanceof Error ? err.message : String(err);
        setBridgePhase({ kind: 'ready' });
        showToast(msg, true);
      } finally {
        if (switchSeq === workspaceSwitchSeqRef.current) {
          setSwitchingSession(false);
        }
      }
    },
    [
      activeWorkspaceKeyRef,
      applyRunSnapshot,
      applyWorkspaceReadyPayload,
      bridgeConnected,
      bridgeSession,
      refreshGitFiles,
      refreshWorkspaceGroups,
      rememberWorkspace,
      resetLiveView,
      setBridgePhase,
      setGitFiles,
      setRoom,
      setSwitchingSession,
      showToast,
      snapshotLoadSeqRef,
      syncRunSubscription,
    ],
  );

  const handlePickWorkspace = useCallback(async () => {
    let picked: string | null;
    try {
      picked = await transport.pickWorkspaceFolder(workspacePath);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), true);
      return;
    }
    if (!picked) return;
    if (sameWorkspacePath(picked, workspacePath) && bridgeConnected) {
      void refreshWorkspaceGroups();
      return;
    }
    await switchWorkspaceTo(picked);
  }, [bridgeConnected, refreshWorkspaceGroups, showToast, switchWorkspaceTo, workspacePath]);

  const handleNewSession = useCallback(async () => {
    if (!tauriAvailable) return;
    try {
      bridgeSession.current.assertReady();
      // Stateless switch to empty draft canvas: never emit session_reset or disturb other running sessions.
      snapshotLoadSeqRef.current++;
      // A superseded history load no longer owns the busy flag in its finally block.
      setSwitchingSession(false);
      resetLiveView();
      syncRunSubscription(null, undefined, {
        sessionKey: null,
        workspaceKey: activeWorkspaceKeyRef.current || undefined,
      });
      showToast('已开启干净的新会话');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }, [activeWorkspaceKeyRef, bridgeSession, resetLiveView, setSwitchingSession, showToast, snapshotLoadSeqRef, syncRunSubscription, tauriAvailable]);

  const handleResumeRun = useCallback(
    async (runIdOrDir: string, sessionKey?: string) => {
      const target = runIdOrDir.trim();
      const targetSessionKey = sessionKey?.trim() || '';
      if (!target && !targetSessionKey) return;
      const loadSeq = ++snapshotLoadSeqRef.current;
      try {
        bridgeSession.current.assertReady();
        setSwitchingSession(true);
        const snap = await transport.getRunSnapshot(target, {
          sessionKey: targetSessionKey || undefined,
          workspaceKey: activeWorkspaceKeyRef.current || undefined,
        });
        if (loadSeq !== snapshotLoadSeqRef.current) return;
        applyRunSnapshot(snap, target, targetSessionKey);
        syncRunSubscription(snap.runId || target || null, snap.lastSeq, {
          sessionKey: snap.sessionKey || targetSessionKey || undefined,
          workspaceKey: snap.workspaceKey || activeWorkspaceKeyRef.current || undefined,
        });
        setRoom('dm');
        void refreshGitFiles();
      } catch (err) {
        if (loadSeq !== snapshotLoadSeqRef.current) return;
        showToast(err instanceof Error ? err.message : String(err), true);
      } finally {
        if (loadSeq === snapshotLoadSeqRef.current) {
          setSwitchingSession(false);
        }
      }
    },
    [
      activeWorkspaceKeyRef,
      applyRunSnapshot,
      bridgeSession,
      refreshGitFiles,
      setRoom,
      setSwitchingSession,
      showToast,
      snapshotLoadSeqRef,
      syncRunSubscription,
    ],
  );

  const isActiveWorkspace = useCallback((target: WorkspaceRef) =>
    sameWorkspace(target, { workspace: workspacePath, workspaceKey: activeWorkspaceKeyRef.current }),
  [workspacePath, activeWorkspaceKeyRef]);

  const handleNewSessionInWorkspace = useCallback(
    async (target: WorkspaceRef) => {
      if (!tauriAvailable) return;
      if (target.workspace && !isActiveWorkspace(target)) {
        await switchWorkspaceTo(target.workspace);
        return;
      }
      await handleNewSession();
    },
    [handleNewSession, switchWorkspaceTo, tauriAvailable, isActiveWorkspace],
  );

  const handleSelectSessionInWorkspace = useCallback(
    async (target: WorkspaceRef, runIdOrDir: string, runId?: string, sessionKey?: string) => {
      if (!tauriAvailable) return;
      const targetId = runId || runIdOrDir;
      const targetSessionKey = sessionKey?.trim() || '';
      if (isActiveWorkspace(target)) {
        if (targetSessionKey && activeSessionKeyRef.current && activeSessionKeyRef.current === targetSessionKey) {
          return;
        }
        if (!targetSessionKey && targetId && (activeRunIdRef.current === targetId || viewRef.current.runId === targetId)) {
          return;
        }
        await handleResumeRun(runId || runIdOrDir, targetSessionKey || undefined);
        return;
      }
      await switchWorkspaceTo(target.workspace, runId || runIdOrDir, targetSessionKey || undefined);
    },
    [activeRunIdRef, activeSessionKeyRef, handleResumeRun, switchWorkspaceTo, tauriAvailable, viewRef, isActiveWorkspace],
  );

  const handleDeleteSession = useCallback(
    async (target: WorkspaceRef, runId: string, directory?: string, sessionKey?: string) => {
      if (!tauriAvailable) return;
      try {
        const res = await transport.deleteRun(target.workspace, runId, directory, {
          workspaceKey: target.workspaceKey,
          sessionKey: sessionKey || undefined,
        });
        setWorkspaceGroups((prev) =>
          prev.map((g) =>
            sameWorkspace(g, target)
              ? {
                  ...g,
                  runs: g.runs.filter((r) =>
                    sessionKey && r.sessionKey ? r.sessionKey !== sessionKey : r.runId !== runId,
                  ),
                }
              : g,
          ),
        );
        if (sessionKey) {
          setRunningSessionKeys((prev) => prev.filter((sk) => sk !== sessionKey));
        }
        if (isActiveWorkspace(target)) {
          setRecentRuns((prev) =>
            prev.filter((r) => (sessionKey && r.sessionKey ? r.sessionKey !== sessionKey : r.runId !== runId)),
          );
          setRunningRunIds((prev) => prev.filter((id) => id !== runId));
          const isFocused = sessionKey && activeSessionKeyRef.current
            ? activeSessionKeyRef.current === sessionKey
            : res.wasActive || activeRunIdRef.current === runId || viewRef.current.runId === runId;
          if (isFocused) {
            resetLiveView();
            syncRunSubscription(null, undefined, {
              sessionKey: null,
              workspaceKey: activeWorkspaceKeyRef.current || undefined,
            });
          }
        }
        showToast('已删除会话');
        void refreshWorkspaceGroups();
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [
      activeRunIdRef,
      activeSessionKeyRef,
      activeWorkspaceKeyRef,
      refreshWorkspaceGroups,
      resetLiveView,
      setRecentRuns,
      setRunningRunIds,
      setRunningSessionKeys,
      showToast,
      syncRunSubscription,
      tauriAvailable,
      viewRef,
      isActiveWorkspace,
    ],
  );

  const handleRemoveWorkspace = useCallback(
    (target: WorkspaceRef) => {
      const next = knownWsRef.current.filter((w) => !sameWorkspacePath(w, target.workspace));
      knownWsRef.current = next;
      setKnownWorkspaces(next);
      writeKnownWorkspaces(next);
      delete historyLimits.current[target.workspace];
      setWorkspaceGroups((prev) => prev.filter((group) => !sameWorkspace(group, target)));
      if (tauriAvailable && bridgeConnected) {
        void transport.unregisterWorkspace(target.workspace, target.workspaceKey).catch(() => {});
      }
      void refreshWorkspaceGroups(next);
    },
    [bridgeConnected, refreshWorkspaceGroups, tauriAvailable],
  );

  const handleExportSession = useCallback(
    async (runId: string, directory?: string, options?: WorkspaceRef & { sessionKey?: string }) => {
      try {
        bridgeSession.current.assertReady();
        const suggested = `${runId}.clawrun.json`;
        const routing = {
          workspace: options?.workspace,
          workspaceKey: options?.workspaceKey,
          sessionKey: options?.sessionKey,
        };
        if (tauriAvailable) {
          const outputPath = await transport.pickSaveFile(suggested);
          if (!outputPath) return;
          const res = await transport.exportRunArchive({ runId, directory, outputPath, ...routing });
          showToast(`已导出会话（不含附件原文件）至 ${res.path || outputPath}`);
        } else {
          const res = await transport.exportRunArchive({ runId, directory, ...routing });
          if (!res.archive) return;
          const blob = new Blob([JSON.stringify(res.archive, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = res.suggestedName || suggested;
          a.click();
          URL.revokeObjectURL(url);
          showToast(`已导出会话（不含附件原文件）${res.suggestedName || suggested}`);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [bridgeSession, showToast, tauriAvailable],
  );

  const handleImportSession = useCallback(async () => {
    try {
      bridgeSession.current.assertReady();
      const filePath = await transport.pickOpenFile();
      if (!filePath) return;
      const summary = await transport.importRunArchive({
        filePath,
        workspaceKey: activeWorkspaceKeyRef.current || undefined,
      });
      const importedRunId = summary.run?.runId ?? '';
      const importedSessionKey = summary.run?.sessionKey;
      showToast(`已导入会话：${importedRunId || '完成'}`);
      void refreshWorkspaceGroups();
      if (importedRunId) {
        await handleResumeRun(importedRunId, importedSessionKey);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }, [activeWorkspaceKeyRef, bridgeSession, handleResumeRun, refreshWorkspaceGroups, showToast]);

  return {
    workspaceGroups,
    loadMoreHistory,
    rememberWorkspace,
    refreshWorkspaceGroups,
    handleReconnectBridge,
    handlePickWorkspace,
    handleNewSession,
    handleResumeRun,
    handleNewSessionInWorkspace,
    handleSelectSessionInWorkspace,
    handleDeleteSession,
    handleRemoveWorkspace,
    handleExportSession,
    handleImportSession,
  };
}
