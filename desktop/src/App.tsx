import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { hydrateFromState, reduce, rootId, syncPricingView } from '@claw-view';
import { TopBar } from './shell/TopBar';
import { CommandPalette, type CommandPaletteMemberItem } from './shell/CommandPalette';
import { ScopedErrorBoundary } from '@claw-web/components/ErrorBoundary';
import { PaneGrip } from './ui/PaneGrip';
import { WorkspaceSessionContext, useWorkspaceSessionState } from './features/sessions/WorkspaceSessionContext';
import { useWorkbenchLayout } from './shell/useWorkbenchLayout';
import { useWorkspaceFiles } from './features/artifacts/useWorkspaceFiles';
import { useBridgeFrames } from './bridge/useBridgeFrames';
import { useSessionManager } from './features/sessions/useSessionManager';
import { useRecentRuns } from './features/sessions/useRecentRuns';
import { useChatActions } from './features/chat/useChatActions';
import { NavDock } from './shell/NavDock';
import { SessionRail } from './features/sessions/SessionRail';
import { LeftRail } from './features/chat/LeftRail';
import { ChatPane } from './features/chat/ChatPane';
import { createDraftSessions } from './features/chat/roomDrafts';
import { WorkDrawer } from './features/artifacts/WorkDrawer';
import { FooterBar } from './shell/FooterBar';
import { CompactModal } from './features/settings/CompactModal';
import { AboutModal } from './features/settings/AboutModal';
import { LanAccessDialog } from './features/settings/LanAccessDialog';
import { PreferencesModal } from './features/settings/PreferencesModal';
import { Modals } from './shell/Modals';
import { collectSlotContributions, type ExtensionsTab } from './features/extensions/slots';
const ModelConfigModal = lazy(() =>
  import('./features/models/ModelConfigModal').then((module) => ({ default: module.ModelConfigModal })),
);
const ExtensionsModal = lazy(() =>
  import('./features/extensions/ExtensionsModal').then((module) => ({ default: module.ExtensionsModal })),
);
import { isTauriRuntime, transport } from './bridge/transport';
import { BridgeSession, isBridgeReady, type BridgePhase } from './bridge/bridgeSession';
import { useBridgeConnection } from './bridge/useBridgeConnection';
import { useRunView } from './bridge/useRunView';
import { useToast } from './shell/useToast';
import { useKeyboardShortcuts } from './shell/useKeyboardShortcuts';
import { selectPreferenceProject, useUserPreferences } from '@claw-web/lib/preferences';
import { countRoomUnread, getDedupedViewItems, memberToRoomId } from '@claw-web/lib/chatModel';
import { actorLabel, collectTouchedFiles, memberActivity, uiTerm } from '@claw-web/lib/format';
import { checkDesktopUpdates, DESKTOP_APP_VERSION, GITHUB_REPO_URL } from './features/settings/updateCheck';
import type {
  BridgeReadyPayload,
  DrawerTab,
  LanStatus,
  LimitsConfig,
  ModalKind,
  ModelProfileInfo,
  PluginCommandInfo,
  ResourceStatusSummary,
  RunSnapshotPayload,
  UpdateCheckResult,
} from './bridge/types';

const ONBOARDING_KEY = 'clawminions.desktop.onboardingDismissed';

const DEFAULT_DESKTOP_LIMITS: LimitsConfig = {
  limits: { maxConcurrent: 5, maxTokens: 0, maxMinions: 0 },
  requestTimeoutMs: 300_000,
  streamIdleTimeoutMs: 90_000,
  maxRetries: 2,
  retryBaseDelayMs: 1_000,
  maxRetryDelayMs: 30_000,
};
export function App() {
  const tauriAvailable = useMemo(() => isTauriRuntime(), []);

  const { narrow, sessionsOverlay, closeSessionsOverlay, panelOpen, setPanelOpen,
    sessionsOpen, setSessionsOpen, drawerTab, setDrawerTab, palette, setPalette,
    reading, toggleReading, exitReading, revealChat, rememberPaneTrigger, closePanes } = useWorkbenchLayout();
  const [onboarding, setOnboarding] = useState(() => {
    try { return localStorage.getItem(ONBOARDING_KEY) !== 'true'; } catch { return true; }
  });
  const dismissOnboarding = () => {
    setOnboarding(false);
    try { localStorage.setItem(ONBOARDING_KEY, 'true'); } catch { /* storage unavailable */ }
  };
  const [chatSearch, setChatSearch] = useState<{ query?: string } | null>(null);
  const [roomActionsHost, setRoomActionsHost] = useState<HTMLDivElement | null>(null);
  const [room, setRoomState] = useState<string>('dm');
  const setRoom = useCallback((next: React.SetStateAction<string>) => {
    if (next === 'ledger') { setDrawerTab('trace'); setPanelOpen(true); return; }
    if (typeof next === 'string') revealChat();
    setRoomState(next);
  }, [revealChat, setDrawerTab, setPanelOpen]);
  const [windowMaximized, setWindowMaximized] = useState(false);
  const [modal, setModalState] = useState<ModalKind>(null);
  const setModal = useCallback((next: ModalKind) => {
    if (next === 'runs') { setSessionsOpen(true); return; }
    setModalState(next);
  }, [setSessionsOpen]);
  const [extensionsTab, setExtensionsTab] = useState<ExtensionsTab>('plugins');
  const openExtensions = useCallback((nextTab: ExtensionsTab = 'plugins') => {
    setExtensionsTab(nextTab);
    setModal('resources');
  }, [setModal]);
  const { toast, showToast } = useToast();

  const [taskError, setTaskError] = useState('');

  // Live bridge state
  const { viewRef, pricesRef, viewTick, scheduleViewFlush, clearView } = useRunView();

  // Per-room read tracking for authentic IM unread badges
  const [seenSeqByRoom, setSeenSeqByRoom] = useState<Record<string, number>>({});
  const [replayFloorSeq, setReplayFloorSeq] = useState<number>(-1);

  const { preferences, updatePreferences } = useUserPreferences();
  const [bridgePhase, setBridgePhase] = useState<BridgePhase>(() =>
    tauriAvailable ? { kind: 'booting', stage: 'ipc' } : { kind: 'error', message: '当前浏览器无法连接本机桥接，请打开桌面端运行任务。', pendingRunId: null },
  );
  const bridgeConnected = tauriAvailable && isBridgeReady(bridgePhase);
  const bridgeError = bridgePhase.kind === 'error' ? bridgePhase.message : null;
  const [switchingSession, setSwitchingSession] = useState(false);
  const session = useWorkspaceSessionState();
  const { activeRunId, activeSessionKey, activeWorkspaceKey, activeRunIdRef, activeSessionKeyRef,
    activeWorkspaceKeyRef, snapshotLoadSeqRef, setFocusedSession, setFocusedWorkspaceKey } = session;
  const [appVersion, setAppVersion] = useState(DESKTOP_APP_VERSION);
  const [repoUrl, setRepoUrl] = useState(GITHUB_REPO_URL);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [lanStatus, setLanStatus] = useState<LanStatus | null>(null);
  const [lanDialogOpen, setLanDialogOpen] = useState(false);
  const [lanBusy, setLanBusy] = useState(false);
  const [lanError, setLanError] = useState('');
  const startupUpdateCheckedRef = useRef(false);
  const [workspacePath, setWorkspacePath] = useState('');
  const settingsKey = `${activeWorkspaceKey}:${workspacePath}`;
  React.useLayoutEffect(() => selectPreferenceProject(workspacePath), [workspacePath]);
  const [projectName, setProjectName] = useState('');
  const [globalModelsDir, setGlobalModelsDir] = useState('');
  const [projectModelsDir, setProjectModelsDir] = useState('');
  const [profiles, setProfiles] = useState<ModelProfileInfo[]>([]);
  const [limits, setLimits] = useState<LimitsConfig>(DEFAULT_DESKTOP_LIMITS);
  const [resources, setResources] = useState<ResourceStatusSummary | null>(null);
  const [pluginCommands, setPluginCommands] = useState<PluginCommandInfo[]>([]);
  const { recentRuns, setRecentRuns, refreshRecentRuns } = useRecentRuns(activeWorkspaceKeyRef);
  const [runningRunIds, setRunningRunIds] = useState<string[]>([]);
  const [runningSessionKeys, setRunningSessionKeys] = useState<string[]>([]);
  const bridgeSession = useRef(new BridgeSession());
  const snapshotReceived = useRef(false);

  const getActiveRouting = useCallback(
    () => ({
      sessionKey: activeSessionKeyRef.current || undefined,
      workspaceKey: activeWorkspaceKeyRef.current || undefined,
    }),
    [],
  );

  const {
    gitFiles,
    setGitFiles,
    refreshGitFiles,
    selectedFilePath,
    fileDiff,
    fileDiffLoading,
    diffMoreLoading,
    loadMoreDiff,
    previewFile,
    previewLoading,
    previewError,
    clearFiles,
    loadLiveFileDiff,
    loadLivePreviewFile,
  } = useWorkspaceFiles(tauriAvailable, showToast, getActiveRouting);

  const applyWorkspaceReadyPayload = useCallback(
    (p: BridgeReadyPayload) => {
      setWorkspacePath(p.workspace);
      setFocusedWorkspaceKey(p.workspaceKey ?? '');
      setProjectName(p.projectName);
      if (p.appVersion) setAppVersion(p.appVersion);
      if (p.repoUrl) setRepoUrl(p.repoUrl);
      setGlobalModelsDir(p.globalModelsDir ?? '');
      setProjectModelsDir(p.projectModelsDir ?? '');
      pricesRef.current = p.models ?? {};
      syncPricingView(viewRef.current, pricesRef.current);
      setProfiles(p.profiles ?? []);
      setLimits(p.limits ?? {});
      setResources(p.resources ?? null);
      setPluginCommands(p.pluginCommands ?? []);
      setRecentRuns(p.recentRuns ?? []);
      setRunningRunIds(p.runningRunIds ?? []);
      if (Array.isArray(p.runningSessionKeys)) {
        setRunningSessionKeys(p.runningSessionKeys);
      }
      setGitFiles(p.gitFiles ?? []);
      scheduleViewFlush();
    },
    [pricesRef, setGitFiles, setRecentRuns, scheduleViewFlush, setFocusedWorkspaceKey, viewRef],
  );

  const applyRunSnapshot = useCallback(
    (snap: Partial<RunSnapshotPayload>, fallbackId = '', fallbackSessionKey = '') => {
      const resolvedRunId = (snap.runId || fallbackId || '').trim();
      const resolvedWorkspaceKey = (snap.workspaceKey || activeWorkspaceKeyRef.current || '').trim();
      const resolvedSessionKey = (
        snap.sessionKey ||
        fallbackSessionKey ||
        (resolvedWorkspaceKey && resolvedRunId ? `${resolvedWorkspaceKey}__${resolvedRunId}` : '')
      ).trim();
      clearView();
      setSeenSeqByRoom({});
      setTaskError('');
      setChatSearch(null);
      clearFiles();
      if (snap.workspaceKey) {
        setFocusedWorkspaceKey(snap.workspaceKey);
      }
      setFocusedSession(resolvedRunId, resolvedSessionKey);
      if (Array.isArray(snap.events)) {
        for (const ev of snap.events) {
          reduce(viewRef.current, ev, pricesRef.current);
        }
      }
      if (snap.state) {
        hydrateFromState(viewRef.current, snap.state);
      }
      if (!viewRef.current.runId && resolvedRunId) {
        viewRef.current.runId = resolvedRunId;
      }
      if (snap.running && viewRef.current.status !== 'waiting') {
        viewRef.current.status = 'running';
      }
      const maxSeq =
        viewRef.current.items.length > 0
          ? viewRef.current.items[viewRef.current.items.length - 1]!.seq
          : -1;
      setReplayFloorSeq(maxSeq);
      scheduleViewFlush();
    },
    [clearFiles, clearView, pricesRef, scheduleViewFlush, setFocusedSession, setFocusedWorkspaceKey, viewRef],
  );

  const syncRunSubscription = useCallback(
    (
      runId: string | null,
      sinceSeq?: number,
      options?: { sessionKey?: string | null; workspaceKey?: string | null },
    ) => {
      if (!tauriAvailable) return;
      const targetSessionKey =
        options?.sessionKey !== undefined
          ? options.sessionKey
          : runId
            ? activeSessionKeyRef.current || undefined
            : null;
      const targetWorkspaceKey =
        options?.workspaceKey !== undefined
          ? options.workspaceKey
          : activeWorkspaceKeyRef.current || undefined;
      void transport
        .subscribeRun(runId, sinceSeq, {
          sessionKey: targetSessionKey,
          workspaceKey: targetWorkspaceKey,
        })
        .then((res) => {
          const matchesFocus = targetSessionKey
            ? activeSessionKeyRef.current === targetSessionKey
            : Boolean(runId && activeRunIdRef.current === runId);
          if (res?.resyncRequired && matchesFocus && (runId || targetSessionKey)) {
            void transport
              .getRunSnapshot(runId || '', {
                sessionKey: targetSessionKey || undefined,
                workspaceKey: targetWorkspaceKey || undefined,
              })
              .then((fresh) => {
                const stillFocused = targetSessionKey
                  ? activeSessionKeyRef.current === targetSessionKey
                  : Boolean(runId && activeRunIdRef.current === runId);
                if (stillFocused) {
                  applyRunSnapshot(fresh, runId || '', targetSessionKey || '');
                }
              })
              .catch(() => {});
          }
        })
        .catch(() => { /* tolerate older bridges or mock IPC without subscribeRun */ });
    },
    [applyRunSnapshot, tauriAvailable],
  );

  const resetLiveView = useCallback(() => {
    clearView();
    setFocusedSession('', '');
    setRoom('dm');
    setSeenSeqByRoom({});
    setReplayFloorSeq(-1);
    setTaskError('');
    setChatSearch(null);
    clearFiles();
  }, [clearFiles, clearView, setFocusedSession]);

  const runLanRpc = useCallback(async (method: string, params: Record<string, unknown> = {}) => {
    if (!tauriAvailable) throw new Error('局域网访问仅支持桌面应用');
    setLanBusy(true); setLanError('');
    try { const status = await transport.rpc<LanStatus>(method, params); setLanStatus(status); return status; }
    catch (err) { const message = err instanceof Error ? err.message : String(err); setLanError(message); throw err; }
    finally { setLanBusy(false); }
  }, [tauriAvailable]);

  // Pairing originates on the phone. Keep the device list current while the dialog is visible,
  // without interrupting desktop actions or applying an older snapshot over their result.
  useEffect(() => {
    if (!lanDialogOpen || !lanStatus?.enabled || lanBusy) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void transport.rpc<LanStatus>('getLanStatus', {}).then(status => {
        if (!cancelled) setLanStatus(status);
      }).catch(() => { /* Keep the last snapshot; manual refresh reports bridge errors. */ });
    }, 3500);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [lanDialogOpen, lanStatus, lanBusy]);

  const sessionMgr = useSessionManager({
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
  });
  const {
    workspaceGroups,
    rememberWorkspace,
    refreshWorkspaceGroups,
    handleReconnectBridge,
    handlePickWorkspace,
    handleNewSessionInWorkspace,
    handleSelectSessionInWorkspace,
    handleDeleteSession,
    handleRemoveWorkspace,
    handleNewSession,
    handleResumeRun,
    handleExportSession,
    handleImportSession,
  } = sessionMgr;

  const runUpdateCheck = useCallback(
    async (silent: boolean, versionOverride?: string) => {
      setCheckingUpdate(true);
      try {
        const res = await checkDesktopUpdates(tauriAvailable, versionOverride ?? appVersion);
        setUpdateInfo(res);
        if (res.updateAvailable && res.latestVersion) {
          showToast(`发现新版本 v${res.latestVersion}，点击左下角版本按钮查看更新`);
        } else if (!silent) {
          if (res.status === 'up-to-date') {
            showToast(`当前已是最新版本 (v${res.currentVersion})`);
          } else if (res.status === 'not-published') {
            showToast('GitHub 仓库暂未发布正式版本');
          } else if (res.status === 'error') {
            showToast(`检查更新失败：${res.error || '请检查网络连接'}`, true);
          }
        }
      } finally {
        setCheckingUpdate(false);
      }
    },
    [appVersion, showToast, tauriAvailable],
  );

  // Automatic silent update check on startup in standalone browser preview mode
  useEffect(() => {
    if (tauriAvailable || startupUpdateCheckedRef.current) return;
    startupUpdateCheckedRef.current = true;
    void runUpdateCheck(true);
  }, [tauriAvailable, runUpdateCheck]);

  useBridgeFrames({
    tauriAvailable,
    appVersion,
    bridgeSession,
    snapshotReceived,
    startupUpdateCheckedRef,
    activeRunIdRef,
    activeSessionKeyRef,
    activeWorkspaceKeyRef,
    viewRef,
    pricesRef,
    setBridgePhase,
    setWorkspacePath,
    setProfiles,
    setLimits,
    setResources,
    setPluginCommands,
    setRecentRuns,
    refreshRecentRuns,
    setRunningRunIds,
    setRunningSessionKeys,
    setGitFiles,
    setRoom,
    setReplayFloorSeq,
    setTaskError,
    scheduleViewFlush,
    applyWorkspaceReadyPayload,
    applyRunSnapshot,
    syncRunSubscription,
    resetLiveView,
    rememberWorkspace,
    refreshWorkspaceGroups,
    refreshGitFiles,
    runUpdateCheck,
    showToast,
  });

  // View snapshot bound to viewTick
  const view = useMemo(() => {
    void viewTick;
    return viewRef.current;
  }, [viewTick]);

  const chatCovered = reading || sessionsOverlay || (narrow && panelOpen);
  const markRoomRead = useCallback((id: string, seq: number) => {
    if (chatCovered) return;
    setSeenSeqByRoom(prev => (prev[id] ?? -1) >= seq ? prev : { ...prev, [id]: seq });
  }, [chatCovered]);
  const unreadByRoom = useMemo<Record<string, number>>(() => {
    const deduped = getDedupedViewItems(view);
    const rId = rootId(view);
    const out: Record<string, number> = {};
    const roomsToCheck = [
      'dm',
      'team',
      'root',
      ...view.order.filter((id) => id !== rId).map((id) => `member:${id}`),
    ];
    for (const r of roomsToCheck) {
      if (r === room) continue;
      const seenSeq = Math.max(replayFloorSeq, seenSeqByRoom[r] ?? -1);
      const n = countRoomUnread(view, r, seenSeq, deduped);
      if (n > 0) out[r] = n;
    }
    return out;
  }, [room, view, viewTick, seenSeqByRoom, replayFloorSeq]);

  const disconnected = !bridgeConnected;
  const [draftsFor] = useState(createDraftSessions);
  const roomDrafts = draftsFor(workspacePath, view.runId, disconnected);
  const canControlMembers = tauriAvailable && !disconnected && !switchingSession;
  const active = !disconnected && view.status === 'running';
  const touchedFiles = useMemo(() => collectTouchedFiles(view, gitFiles), [view, gitFiles, viewTick]);
  const previewableFiles = useMemo(
    () => touchedFiles.filter(f => /\.(html?|svg|md|markdown|json|css|tsx?|jsx?|txt)$/i.test(f.path)),
    [touchedFiles],
  );

  const paletteMembers = useMemo<CommandPaletteMemberItem[]>(() => {
    const rId = rootId(view);
    const items: CommandPaletteMemberItem[] = [
      { id: 'dm', label: uiTerm('inbox'), room: 'dm', detail: '收件箱 · 直连交互' },
    ];
    if (view.order.length > 1) {
      items.push({ id: 'team', label: uiTerm('group'), room: 'team', detail: '全队点对点协同流' });
    }
    for (const id of view.order) {
      const m = view.members[id];
      if (!m) continue;
      const targetRoom = memberToRoomId(m.id, rId) ?? 'root';
      items.push({
        id: m.id,
        label: actorLabel(view, m.id),
        room: targetRoom,
        detail: memberActivity(view, m).text,
      });
    }
    return items;
  }, [view, viewTick, preferences.language]);

  const focusCrew = useCallback(() => {
    revealChat();
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.crew-room[aria-current]')?.focus());
  }, [revealChat]);

  function searchChat(query?: string) {
    revealChat();
    setChatSearch({ query });
  }

  useKeyboardShortcuts((e) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (modal || palette || document.querySelector('[role="dialog"]')) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === 'k' || (key === 'f' && e.shiftKey)) {
          closeSessionsOverlay();
          if (key === 'f') void refreshWorkspaceGroups();
          setPalette(key === 'k' ? 'commands' : 'sessions');
        } else if (key === 'f' && !reading) searchChat();
        else if (key === 'b') handleToggleSessions();
        else if (key === 'j') togglePanel();
        else if (key === ',') setModal('budget');
        else if (key === 'l') {
          revealChat();
          requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('#reply textarea')?.focus());
        }
        else if (key === 'n') void handleNewSession();
        else return;
        e.preventDefault();
        return;
      }
      if (sessionsOverlay) {
        if (e.key === 'Escape') closeSessionsOverlay();
        return;
      }

      // Alt+1..9: 1=我的消息, 2=团队群聊, 3..9=当前真实成员
      if (e.altKey && !e.ctrlKey && !e.metaKey && /^[1-9]$/.test(e.key)) {
        const num = Number(e.key);
        if (num === 1) {
          e.preventDefault();
          setRoom('dm');
          return;
        }
        if (num === 2) {
          if (viewRef.current.order.length > 1) {
            e.preventDefault();
            setRoom('team');
          }
          return;
        }
        const current = viewRef.current;
        const rId = rootId(current);
        const memberIds = [rId, ...current.order.filter(id => id !== rId)]
          .filter((id): id is string => Boolean(id && current.members[id]));
        const targetId = memberIds[num - 3];
        if (targetId) {
          e.preventDefault();
          setRoom(memberToRoomId(targetId, rId) ?? 'root');
        }
        return;
      }

      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      const isInput = target && (target.matches('input, textarea, select') || target.isContentEditable);

      if (e.key === 'Escape') {
        if (reading) {
          e.preventDefault();
          exitReading();
          document.querySelector<HTMLButtonElement>('#work .reading-toggle')?.focus({ preventScroll: true });
          return;
        }
        if (isInput) {
          target.blur();
          return;
        }
        if (panelOpen) closePanes();
        else if (room !== 'dm') setRoom('dm');
        return;
      }
  });

  const autoPickLivePreviewFile = useCallback(() => {
    if (previewFile || previewLoading || previewError) return;
    const preferred =
      previewableFiles.find(f => f.path === selectedFilePath) ??
      previewableFiles.find(f => /\.(html?|svg)$/i.test(f.path)) ?? previewableFiles[0];
    if (preferred) void loadLivePreviewFile(preferred.path);
  }, [previewFile, previewLoading, previewError, previewableFiles, selectedFilePath, loadLivePreviewFile]);

  const handleToggleSessions = useCallback(() => {
    if (!sessionsOpen && tauriAvailable) void refreshWorkspaceGroups();
    setSessionsOpen(!sessionsOpen);
  }, [sessionsOpen, tauriAvailable, refreshWorkspaceGroups, setSessionsOpen]);

  const chatActions = useChatActions({
    tauriAvailable,
    room,
    limits,
    pluginCommands,
    selectedFilePath,
    touchedFiles,
    autoFollowDmTarget: preferences.autoFollowDmTarget,
    syncAllModelsOnProfileSwitch: preferences.syncAllModelsOnProfileSwitch,
    bridgeSession,
    activeRunIdRef,
    activeSessionKeyRef,
    activeWorkspaceKeyRef,
    snapshotLoadSeqRef,
    viewRef,
    setFocusedSession,
    scheduleViewFlush,
    setTaskError,
    setModal,
    openExtensions,
    setRoom,
    setDrawerTab,
    setPanelOpen,
    setLimits,
    setResources,
    refreshRecentRuns,
    applyRunSnapshot,
    syncRunSubscription,
    resetLiveView,
    refreshWorkspaceGroups,
    handleNewSession,
    handleResumeRun,
    handlePickWorkspace,
    handleToggleSessions,
    focusCrew,
    loadLiveFileDiff,
    autoPickLivePreviewFile,
    runUpdateCheck,
    showToast,
  });

  const {
    handleSubmitLiveInput,
    handleReplyLiveQuestion,
    handleStopLiveRun,
    handleStopMinion,
    handleRetryMinion,
    handleCompactMinion,
    resolveCurrentCompactTarget,
    handleSwitchProfile,
    handleUpdateLimits,
    handleToggleResource,
    handleReloadResources,
    handleRunPluginCommand,
    handleExportTrace,
    handleRunSlashCommand,
  } = chatActions;

  const workbenchPluginSlots = useMemo(
    () => collectSlotContributions(resources, 'workbench-badge'),
    [resources],
  );

  const handleOpenLiveFile = (path: string) => {
    if (!panelOpen) rememberPaneTrigger();
    setDrawerTab('diff');
    setPanelOpen(true);
    void loadLiveFileDiff(path);
  };

  function togglePanel() {
    if (panelOpen) { closePanes(); return; }
    rememberPaneTrigger();
    if (drawerTab === 'diff' && !selectedFilePath && touchedFiles[0]) void loadLiveFileDiff(touchedFiles[0].path);
    if (drawerTab === 'preview') autoPickLivePreviewFile();
    setPanelOpen(true);
  }
  const hasFiles = touchedFiles.length > 0;

  return (
    <WorkspaceSessionContext.Provider value={session}>
    <div
      className={`app-shell ${sessionsOpen ? 'with-sessions' : ''} ${panelOpen ? 'with-panel' : ''} ${tauriAvailable && !windowMaximized ? 'frameless-bordered' : ''}`}
      onPointerDownCapture={(event) => {
        if (sessionsOverlay && !(event.target as Element).closest('.session-rail, .session-toggle, .pane-shade')) {
          closeSessionsOverlay();
        }
      }}
    >
      <NavDock
        sessionsOpen={sessionsOpen}
        preferencesOpen={modal === 'preferences'}
        appVersion={appVersion}
        hasUpdate={Boolean(updateInfo?.updateAvailable)}
        latestVersion={updateInfo?.latestVersion}
        aboutOpen={modal === 'about'}
        onToggleSessions={handleToggleSessions}
        onOpenModal={(k) => setModal(k)}
      />
      <TopBar
        projectName={projectName}
        workspacePath={workspacePath}
        view={view}
        panelOpen={panelOpen}
        hasFiles={hasFiles}
        tauriAvailable={tauriAvailable}
        bridgeConnected={bridgeConnected}
        bridgePhase={bridgePhase}
        bridgeError={bridgeError}
        taskError={taskError}
        onTogglePanel={togglePanel}
        onCommands={() => setPalette('commands')}
        onPickWorkspace={() => void handlePickWorkspace()}
        onOpenLan={() => { setLanStatus(null); setLanDialogOpen(true); void runLanRpc('getLanStatus').catch(() => {}); }}
        onJumpToAsker={() => setRoom('dm')}
        onMaximizedChange={setWindowMaximized}
      />
      <div className="workbench">
        {!tauriAvailable && <div className="connection-bar" role="status">当前浏览器无法连接本机桥接，请打开桌面端运行任务。</div>}
        {tauriAvailable && disconnected && bridgeError ? <div className="connection-bar failed" role="status">
          <span title={bridgeError}>{bridgeError}</span>
          {bridgeSession.current.pendingRun && <button onClick={() => void handleReconnectBridge(true)}>返回工作区</button>}
          <button onClick={() => void handleReconnectBridge()} aria-label="重新连接">重启服务</button>
        </div> : taskError && <div className="connection-bar failed" role="alert">
          <span title={taskError}>执行失败：{taskError}</span><button onClick={() => setTaskError('')}>关闭</button>
        </div>}
      {onboarding && tauriAvailable && bridgeConnected && <div className="connection-bar onboarding-bar" role="region" aria-label="首次使用引导">
        <span>欢迎使用工作台：确认工作区与模型后，即可在下方直接输入任务目标。</span>
        {tauriAvailable && <button onClick={() => void handlePickWorkspace()}>选择工作区</button>}
        <button onClick={dismissOnboarding} aria-label="关闭首次使用引导">知道了</button>
      </div>}
      <main className={`workspace-grid ${reading ? 'is-reading' : ''}`}>
        {(sessionsOverlay || (narrow && panelOpen)) && <button className="pane-shade" aria-label="收起面板" onClick={closePanes} />}
        <SessionRail
          overlay={sessionsOverlay}
          view={view}
          activeWorkspace={{ workspace: workspacePath, workspaceKey: activeWorkspaceKey }}
          activeSessionKey={activeSessionKey}
          groups={workspaceGroups}
          runningRunIds={runningRunIds}
          runningSessionKeys={runningSessionKeys}
          tauriAvailable={tauriAvailable}
          onClose={closeSessionsOverlay}
          onNewSessionInWorkspace={(ws) => {
            closeSessionsOverlay();
            void handleNewSessionInWorkspace(ws);
          }}
          onSelectSession={(ws, runIdOrDir, runId, sessionKey) => {
            closeSessionsOverlay();
            void handleSelectSessionInWorkspace(ws, runIdOrDir, runId, sessionKey);
          }}
          onDeleteSession={handleDeleteSession}
          onExportSession={(ws, runId, dir, sessionKey) => void handleExportSession(runId, dir, { workspace: ws.workspace, workspaceKey: ws.workspaceKey, sessionKey })}
          onImportSession={() => void handleImportSession()}
          onAddWorkspace={() => void handlePickWorkspace()}
          onRemoveWorkspace={handleRemoveWorkspace}
          onRefreshGroups={() => void refreshWorkspaceGroups()}
          onLoadMore={sessionMgr.loadMoreHistory}
        />
        {sessionsOpen && !narrow && <PaneGrip side="rail" />}
        <div className="chat-lane">
          <LeftRail
            actions={<div className="pane-head-actions" ref={setRoomActionsHost} />}
            key={`${activeSessionKey || activeWorkspaceKey || ''}:${activeRunId || view.runId || ''}`}
            view={view}
            profiles={profiles}
            room={room}
            unreadByRoom={unreadByRoom}
            roomDrafts={roomDrafts}
            onSelectRoom={setRoom}
            onStopMinion={canControlMembers ? handleStopMinion : undefined}
            onRetryMinion={canControlMembers ? handleRetryMinion : undefined}
          />
          <ScopedErrorBoundary scope="对话面板">
          <ChatPane
            actionsHost={roomActionsHost}
            roomDrafts={roomDrafts}
            view={view}
            revision={viewTick}
            room={room}
            seenSeq={Math.max(replayFloorSeq, seenSeqByRoom[room] ?? -1)}
            onRead={markRoomRead}
            onHistoryChange={scheduleViewFlush}
            touchedFiles={touchedFiles}
            disconnected={disconnected}
            bridgePhase={bridgePhase}
            bridgeError={bridgeError}
            switchingSession={switchingSession}
            autoFollowDmTarget={preferences.autoFollowDmTarget}
            resetDirectedTargetAfterSend={preferences.resetDirectedTargetAfterSend}
            chatSearch={chatSearch}
            onChatSearchHandled={() => setChatSearch(null)}
            workspacePath={workspacePath}
            activeSessionKey={activeSessionKey}
            activeWorkspaceKey={activeWorkspaceKey}
            onErrorToast={(msg) => showToast(msg, true)}
            profiles={profiles}
            recentRuns={recentRuns}
            limits={limits}
            resources={resources}
            pluginCommands={pluginCommands}
            tauriAvailable={tauriAvailable}
            onSelectRoom={setRoom}
            onOpenLiveFile={handleOpenLiveFile}
            onSubmitLiveInput={handleSubmitLiveInput}
            onRunSlashCommand={handleRunSlashCommand}
            onReplyLiveQuestion={handleReplyLiveQuestion}
            onStopLiveRun={handleStopLiveRun}
            onRetryMinion={canControlMembers ? handleRetryMinion : undefined}
            onOpenModal={(k) => setModal(k)}
          />
          </ScopedErrorBoundary>
        </div>
        {panelOpen && <ScopedErrorBoundary scope="工作区抽屉"><WorkDrawer
          key={workspacePath}
          reading={reading}
          onToggleReading={toggleReading}
          onFindMessages={path => { setRoom('team'); setChatSearch({ query: path }); }}
          onSelectMemberRoom={memberId => {
            const rId = rootId(view);
            setRoom(memberToRoomId(memberId, rId) ?? 'dm');
          }}
          view={view}
          revision={viewTick}
          tab={drawerTab}
          touchedFiles={touchedFiles}
          activeSessionKey={activeSessionKey}
          activeWorkspaceKey={activeWorkspaceKey}
          workspacePath={workspacePath}
          selectedFilePath={selectedFilePath}
          fileDiff={fileDiff}
          fileDiffLoading={fileDiffLoading}
          diffMoreLoading={diffMoreLoading}
          onLoadMoreDiff={() => void loadMoreDiff()}
          previewableFiles={previewableFiles}
          previewFile={previewFile}
          previewLoading={previewLoading}
          previewError={previewError}
          onSelectTab={(t) => {
            setDrawerTab(t);
            setPanelOpen(true);
            if (t === 'diff' && !selectedFilePath && touchedFiles[0]) {
              void loadLiveFileDiff(touchedFiles[0].path);
            } else if (t === 'preview') {
              autoPickLivePreviewFile();
            }
          }}
          onClose={closePanes}
          onSelectLiveFile={handleOpenLiveFile}
          onRefreshLiveDiff={() => {
            void refreshGitFiles();
            const target = selectedFilePath || touchedFiles[0]?.path;
            if (target) void loadLiveFileDiff(target);
          }}
          onLoadPreviewFile={(p: string, refresh?: boolean) => {
            setDrawerTab('preview');
            void loadLivePreviewFile(p, refresh);
          }}
          onExportTrace={() => void handleExportTrace()}
        /></ScopedErrorBoundary>}
        {panelOpen && !narrow && <PaneGrip side="drawer" />}
      </main>
      </div>
      <FooterBar
        view={view}
        active={active}
        profiles={profiles}
        tauriAvailable={tauriAvailable}
        bridgePhase={bridgePhase}
        pluginSlots={workbenchPluginSlots}
        onRunPluginCommand={handleRunPluginCommand}
        onNotify={showToast}
        onOpenLedger={() => { rememberPaneTrigger(); setRoom('ledger'); }}
        onOpenModal={setModal}
      />
      <LanAccessDialog open={lanDialogOpen} status={lanStatus} busy={lanBusy} error={lanError}
        onClose={() => setLanDialogOpen(false)}
        onStart={async endpoints => { await runLanRpc('startLan', { endpoints }); }}
        onStop={async () => { await runLanRpc('stopLan'); }}
        onRefresh={async () => { await runLanRpc('getLanStatus'); }}
        onRotatePairing={async endpointId => { await runLanRpc('rotateLanPairing', endpointId ? { endpointId } : {}); }}
        onRevokeClient={async clientId => { await runLanRpc('revokeLanClient', { clientId }); }} />
      {modal === 'models' && <Suspense fallback={<div className="toast" role="status">正在打开模型配置…</div>}><ModelConfigModal
        key={settingsKey}
        open={modal === 'models'}
        profiles={profiles}
        loadingProfiles={tauriAvailable && !bridgeConnected && !bridgeError}
        globalModelsDir={globalModelsDir}
        projectModelsDir={projectModelsDir}
        tauriAvailable={tauriAvailable}
        syncAllModels={preferences.syncAllModelsOnProfileSwitch}
        onToggleSyncAllModels={(next) => updatePreferences({ syncAllModelsOnProfileSwitch: next })}
        onClose={() => setModal(null)}
        onSwitchProfile={handleSwitchProfile}
        onReloadResources={handleReloadResources}
        onNotify={showToast}
      /></Suspense>}
      {modal === 'resources' && <Suspense fallback={<div className="toast" role="status">正在打开扩展中心…</div>}><ExtensionsModal
        key={settingsKey}
        open={modal === 'resources'}
        initialTab={extensionsTab}
        resources={resources}
        tauriAvailable={tauriAvailable}
        onClose={() => setModal(null)}
        onResourcesChange={setResources}
        onToggleResource={handleToggleResource}
        onReloadResources={handleReloadResources}
        onRunPluginCommand={handleRunPluginCommand}
        onNotify={showToast}
      /></Suspense>}
      {modal === 'compact' && (
        <CompactModal
          key={settingsKey}
          onClose={() => setModal(null)}
          onSaved={showToast}
          members={view.order
            .map((id) => view.members[id])
            .filter((m): m is NonNullable<typeof m> => Boolean(m))
            .map((m) => ({ id: m.id, name: actorLabel(view, m.id), status: m.status }))}
          defaultTargetId={resolveCurrentCompactTarget()}
          onCompactNow={tauriAvailable && !disconnected ? handleCompactMinion : undefined}
        />
      )}
      {modal === 'preferences' && (
        <PreferencesModal
          key={settingsKey}
          workspace={workspacePath}
          onClose={() => setModal(null)}
        />
      )}
      {modal === 'about' && (
        <AboutModal
          appVersion={appVersion}
          repoUrl={repoUrl}
          updateInfo={updateInfo}
          checking={checkingUpdate}
          onCheckUpdate={() => runUpdateCheck(false)}
          onOpenExternal={(url) =>
            transport.openUrlExternal(url).catch((err) => {
              showToast(err instanceof Error ? err.message : String(err), true);
            })
          }
          onClose={() => setModal(null)}
        />
      )}      <Modals
        key={`modals:${settingsKey}`}
        open={modal === 'compact' || modal === 'about' || modal === 'preferences' || modal === 'resources' ? null : modal}
        recentRuns={recentRuns}
        limits={limits}
        pluginCommands={pluginCommands}
        onClose={() => setModal(null)}
        onResumeRun={handleResumeRun}
        onDeleteRun={(runId, dir, sessionKey) => handleDeleteSession({ workspace: workspacePath, workspaceKey: activeWorkspaceKey }, runId, dir, sessionKey)}
        onUpdateLimits={handleUpdateLimits}
        onRunSlashCommand={handleRunSlashCommand}
      />

      {palette && <CommandPalette
        sessions={palette === 'sessions'}
        onLoadMore={sessionMgr.loadMoreHistory}
        groups={workspaceGroups}
        members={paletteMembers}
        files={touchedFiles}
        onClose={() => setPalette(null)}
        onSearchChat={searchChat}
        onCommand={handleRunSlashCommand}
        onSelectRoom={setRoom}
        onSelectFile={(filePath) => handleOpenLiveFile(filePath)}
        onSelect={(ws, id, sessionKey) => { void handleSelectSessionInWorkspace(ws, id, id, sessionKey); }} />}
      {toast && <div role="status" className={`toast ${toast.err ? 'err' : ''}`}>{toast.text}</div>}
    </div>
    </WorkspaceSessionContext.Provider>
  );
}

export default App;
