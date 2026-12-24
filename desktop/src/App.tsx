import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { hydrateFromState, reduce, rootId, syncPricingView } from '@claw-view';
import { TopBar } from './components/TopBar';
import { CommandPalette, type CommandPaletteMemberItem } from './components/CommandPalette';
import { ScopedErrorBoundary } from './components/ErrorBoundary';
import { PaneGrip } from './components/PaneGrip';
import { WorkspaceSessionContext, useWorkspaceSessionState } from './hooks/WorkspaceSessionContext';
import { useWorkbenchLayout } from './hooks/useWorkbenchLayout';
import { useWorkspaceFiles } from './hooks/useWorkspaceFiles';
import { useDemoPlayback } from './hooks/useDemoPlayback';
import { useBridgeFrames } from './hooks/useBridgeFrames';
import { useSessionManager } from './hooks/useSessionManager';
import { useChatActions } from './hooks/useChatActions';
import { NavDock } from './components/NavDock';
import { SessionRail } from './components/SessionRail';
import { LeftRail } from './components/LeftRail';
import { ChatPane } from './components/ChatPane';
import { WorkDrawer } from './components/WorkDrawer';
import { FooterBar } from './components/FooterBar';
import { DemoTracks } from './components/tracks/DemoTracks';
import { LiveTracks } from './components/tracks/LiveTracks';
import { CompactModal } from './components/CompactModal';
import { AboutModal } from './components/AboutModal';
import { LanAccessDialog } from './components/LanAccessDialog';
import { PreferencesModal } from './components/PreferencesModal';
import { Modals } from './components/Modals';
import { collectSlotContributions, type ExtensionsTab } from './components/extensions/slots';
const ModelConfigModal = lazy(() =>
  import('./components/ModelConfigModal').then((module) => ({ default: module.ModelConfigModal })),
);
const ExtensionsModal = lazy(() =>
  import('./components/extensions/ExtensionsModal').then((module) => ({ default: module.ExtensionsModal })),
);
import { isTauriRuntime, transport } from './lib/transport';
import { BridgeSession, isBridgeReady, type BridgePhase } from './lib/bridgeSession';
import { useBridgeConnection } from './hooks/useBridgeConnection';
import { useRunView } from './hooks/useRunView';
import { useToast } from './hooks/useToast';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { selectPreferenceProject, useUserPreferences } from './lib/preferences';
import { countRoomUnread, getDedupedViewItems, memberToRoomId } from './lib/chatModel';
import { actorLabel, collectTouchedFiles, memberActivity, uiTerm } from './lib/format';
import { demoCrew, hasDemoTeam, isDemoAsking, type DemoChoice } from './lib/demoData';
import { checkDesktopUpdates, DESKTOP_APP_VERSION, GITHUB_REPO_URL } from './lib/updateCheck';
import type {
  AppMode,
  BridgeReadyPayload,
  DrawerTab,
  GitChangedFile,
  LanStatus,
  LimitsConfig,
  ModalKind,
  ModelProfileInfo,
  PluginCommandInfo,
  RecentRunSummary,
  ResourceStatusSummary,
  RunSnapshotPayload,
  UpdateCheckResult,
} from './types/bridge';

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

  // Live vs Demo mode: start Live inside Tauri, Demo in standalone browser preview
  const [mode, setMode] = useState<AppMode>(tauriAvailable ? 'live' : 'demo');

  const { narrow, miniRail, railVisible, railOverlay, expandRail, panelOpen, setPanelOpen,
    sessionsOpen, setSessionsOpen, drawerTab, setDrawerTab, palette, setPalette,
    reading, toggleReading, exitReading, revealChat, rememberPaneTrigger, closePanes, toggleRail } = useWorkbenchLayout();
  const [onboarding, setOnboarding] = useState(() => {
    try { return localStorage.getItem(ONBOARDING_KEY) !== 'true'; } catch { return true; }
  });
  const dismissOnboarding = () => {
    setOnboarding(false);
    try { localStorage.setItem(ONBOARDING_KEY, 'true'); } catch { /* storage unavailable */ }
  };
  const [fileSearch, setFileSearch] = useState<{ path: string } | null>(null);
  // The demo opens where all of its members are talking.
  const [room, setRoomState] = useState<string>(tauriAvailable ? 'dm' : 'team');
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
  }, []);
  const [extensionsTab, setExtensionsTab] = useState<ExtensionsTab>('plugins');
  const openExtensions = useCallback((nextTab: ExtensionsTab = 'plugins') => {
    setExtensionsTab(nextTab);
    setModal('resources');
  }, []);
  const { toast, showToast } = useToast();

  const [taskError, setTaskError] = useState('');

  // Live bridge state
  const { viewRef, pricesRef, viewTick, scheduleViewFlush, clearView } = useRunView();

  // Per-room read tracking for authentic IM unread badges
  const [seenSeqByRoom, setSeenSeqByRoom] = useState<Record<string, number>>({});
  const [replayFloorSeq, setReplayFloorSeq] = useState<number>(-1);

  const { preferences, updatePreferences } = useUserPreferences();
  const [bridgePhase, setBridgePhase] = useState<BridgePhase>(() =>
    tauriAvailable ? { kind: 'booting', stage: 'ipc' } : { kind: 'ready' },
  );
  const bridgeConnected = !tauriAvailable || isBridgeReady(bridgePhase);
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
  const [recentRuns, setRecentRuns] = useState<RecentRunSummary[]>([]);
  const [runningRunIds, setRunningRunIds] = useState<string[]>([]);
  const [runningSessionKeys, setRunningSessionKeys] = useState<string[]>([]);
  const [gitFiles, setGitFiles] = useState<GitChangedFile[]>([]);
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

  const demo = useDemoPlayback({
    mode,
    room,
    // The two options are easiest to compare in the preview, where there is room for it.
    onReachQuestion: () => {
      if (panelOpen || !window.matchMedia('(min-width: 1280px)').matches) return;
      setDrawerTab('preview');
      setPanelOpen(true);
    },
  });
  const { moment: demoMoment } = demo;
  /** Instant of the live run picked on the tracks. */
  const [lookAt, setLookAt] = useState<{ at: number } | null>(null);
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
    [pricesRef, scheduleViewFlush, setFocusedWorkspaceKey, viewRef],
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
      setFileSearch(null);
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
    setFileSearch(null);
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

  const refreshGitFiles = useCallback(async () => {
    if (!tauriAvailable) return;
    try {
      const files = await transport.listGitChangedFiles({
        workspaceKey: activeWorkspaceKeyRef.current || undefined,
      });
      setGitFiles(files);
    } catch {
      /* ignore non-git workspace */
    }
  }, [tauriAvailable]);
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

  const chatCovered = reading || (narrow && panelOpen);
  const markRoomRead = useCallback((id: string, seq: number) => {
    if (chatCovered) return;
    setSeenSeqByRoom(prev => (prev[id] ?? -1) >= seq ? prev : { ...prev, [id]: seq });
  }, [chatCovered]);
  const unreadByRoom = useMemo<Record<string, number>>(() => {
    if (mode === 'demo') return demo.unreadByRoom;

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
  }, [mode, room, view, viewTick, seenSeqByRoom, replayFloorSeq, demo.unreadByRoom]);

  const disconnected = mode === 'live' && tauriAvailable && !bridgeConnected;
  const canControlMembers = mode === 'live' && tauriAvailable && !disconnected && !switchingSession;
  const active = !disconnected && mode === 'live' && view.status === 'running';
  const touchedFiles = useMemo(() => collectTouchedFiles(view, gitFiles), [view, gitFiles, viewTick]);
  const previewableFiles = useMemo(
    () => touchedFiles.filter(f => /\.(html?|svg|md|markdown|json|css|tsx?|jsx?|txt)$/i.test(f.path)),
    [touchedFiles],
  );

  const paletteMembers = useMemo<CommandPaletteMemberItem[]>(() => {
    if (mode === 'demo') {
      return [
        { id: 'dm', label: uiTerm('inbox'), room: 'dm', detail: '与成员直连往来' },
        ...(hasDemoTeam(demoMoment) ? [{ id: 'team', label: uiTerm('group'), room: 'team', detail: '全队点对点协同流' }] : []),
        ...demoCrew(demoMoment).map((c) => ({
          id: String(c.id),
          label: c.name,
          room: c.id === 0 ? 'root' : String(c.id),
          detail: c.role,
        })),
      ];
    }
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
  }, [mode, mode === 'demo' && hasDemoTeam(demoMoment), view, viewTick, preferences.wordStyle, preferences.language]);

  function selectWorkbenchRoom(id: string) {
    if (railOverlay) closePanes();
    setRoom(id);
  }

  useKeyboardShortcuts((e) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (modal || palette || document.querySelector('[role="dialog"]')) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === 'k' || (key === 'f' && e.shiftKey)) {
          setSessionsOpen(false);
          if (key === 'f') void refreshWorkspaceGroups();
          setPalette(key === 'k' ? 'commands' : 'sessions');
        } else if (key === 'b') toggleRail();
        else if (key === 'j') togglePanel();
        else if (key === ',') setModal('budget');
        else if (key === 'l') {
          revealChat();
          requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('#reply textarea')?.focus());
        }
        else if (key === 'n' && mode === 'live') void handleNewSession();
        else return;
        e.preventDefault();
        return;
      }
      if (sessionsOpen) {
        if (e.key === 'Escape') setSessionsOpen(false);
        return;
      }

      // Alt+1..9 quick room switching: 1=我的消息, 2=团队群聊, 3=领队, 4..9=其他成员
      if (e.altKey && !e.ctrlKey && !e.metaKey && /^[1-9]$/.test(e.key)) {
        const num = Number(e.key);
        if (num === 1) {
          e.preventDefault();
          selectWorkbenchRoom('dm');
          return;
        }
        if (num === 2) {
          if (mode === 'demo' ? hasDemoTeam(demoMoment) : viewRef.current.order.length > 1) {
            e.preventDefault();
            selectWorkbenchRoom('team');
          }
          return;
        }
        if (num === 3) {
          e.preventDefault();
          selectWorkbenchRoom('root');
          return;
        }
        const peerIdx = num - 4;
        if (mode === 'demo') {
          if (hasDemoTeam(demoMoment) && peerIdx >= 0 && peerIdx < 3) {
            e.preventDefault();
            selectWorkbenchRoom(String(peerIdx + 1));
          }
          return;
        }
        const rId = rootId(viewRef.current);
        const peers = viewRef.current.order.filter((id) => id !== rId);
        const targetId = peers[peerIdx];
        if (targetId) {
          e.preventDefault();
          selectWorkbenchRoom(`member:${targetId}`);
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
        if (railOverlay) { closePanes(); return; }
        if (isInput) {
          target.blur();
          return;
        }
        if (panelOpen) closePanes();
        else if (room !== 'dm') setRoom('dm');
        return;
      }

      if (isInput || modal || target?.closest('#work')) return;

      if (mode === 'demo') {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          demo.stepPhase(e.key === 'ArrowLeft' ? -1 : 1);
        } else if (e.key === ' ' && !target?.closest('button, a, summary, [role]')) {
          e.preventDefault();
          demo.togglePlay();
        } else if (isDemoAsking(demoMoment) && /^[ab]$/i.test(e.key)) {
          selectDemoOption(e.key.toLowerCase() === 'b' ? 1 : 0);
        }
      }
  });

  const selectDemoOption = (choice: DemoChoice) => demo.selectOption(choice, () => {
    if (panelOpen) setDrawerTab('preview');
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
    setSessionsOpen((prev) => !prev);
  }, [sessionsOpen, tauriAvailable, refreshWorkspaceGroups]);

  const handleSwitchMode = useCallback((nextMode: AppMode) => {
    if (nextMode !== 'demo') demo.pause();
    setMode(nextMode);
    setRoom(nextMode === 'demo' ? 'team' : 'dm');
    setDrawerTab(nextMode === 'demo' ? 'preview' : 'diff');
  }, [demo.pause]);

  const chatActions = useChatActions({
    tauriAvailable,
    mode,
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
    setRecentRuns,
    applyRunSnapshot,
    syncRunSubscription,
    resetLiveView,
    refreshWorkspaceGroups,
    handleNewSession,
    handleResumeRun,
    handlePickWorkspace,
    handleToggleSessions,
    toggleRail,
    handleSwitchMode,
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

  const handleOpenDemoFile = (idx: number) => {
    if (!panelOpen) rememberPaneTrigger();
    demo.setFileIdx(idx);
    setDrawerTab('diff');
    setPanelOpen(true);
  };

  /** Clicking a track moves everything under it; panes the user closed stay closed when there is no room. */
  const showFileOnTracks = (open: () => void) => { if (panelOpen || !narrow) open(); };
  const seekLiveRun = (at: number) => {
    setLookAt({ at });
    const written = view.items.findLast((item) => item.kind === 'act' && item.at <= at && item.toolTarget
      && touchedFiles.some((file) => file.path === item.toolTarget));
    if (written?.toolTarget && panelOpen && drawerTab === 'diff') void loadLiveFileDiff(written.toolTarget);
  };
  const focusAnswer = () => {
    if (!['dm', 'team', 'root'].includes(room)) selectWorkbenchRoom('dm');
    else revealChat();
    requestAnimationFrame(() => document.querySelector<HTMLElement>('#reply .choice, #reply textarea')?.focus());
  };

  function togglePanel() {
    if (panelOpen) { closePanes(); return; }
    rememberPaneTrigger();
    if (mode === 'live') {
      if (drawerTab === 'diff' && !selectedFilePath && touchedFiles[0]) void loadLiveFileDiff(touchedFiles[0].path);
      if (drawerTab === 'preview') autoPickLivePreviewFile();
    }
    setPanelOpen(true);
  }
  const hasFiles = mode === 'demo' ? demoMoment.clock >= 36 : touchedFiles.length > 0;
  const unreadTotal = Object.values(unreadByRoom).reduce((sum, n) => sum + n, 0);
  const hasPendingAsk = mode === 'demo' ? isDemoAsking(demoMoment) : view.status === 'waiting' && Boolean(view.question);

  return (
    <WorkspaceSessionContext.Provider value={session}>
    <div
      className={`app-shell ${sessionsOpen ? 'with-sessions' : ''} ${panelOpen ? 'with-panel' : ''} ${railVisible ? '' : 'slim'} ${tauriAvailable && !windowMaximized ? 'frameless-bordered' : ''}`}
      onPointerDownCapture={(event) => {
        if (sessionsOpen && !(event.target as Element).closest('.session-rail, .session-toggle')) {
          setSessionsOpen(false);
        }
      }}
    >
      <NavDock
        mode={mode}
        tauriAvailable={tauriAvailable}
        railOpen={railVisible && !reading}
        sessionsOpen={sessionsOpen}
        unreadTotal={unreadTotal}
        hasPendingAsk={hasPendingAsk}
        preferencesOpen={modal === 'preferences'}
        appVersion={appVersion}
        hasUpdate={Boolean(updateInfo?.updateAvailable)}
        latestVersion={updateInfo?.latestVersion}
        aboutOpen={modal === 'about'}
        onToggleRail={toggleRail}
        onToggleSessions={handleToggleSessions}
        onOpenModal={(k) => setModal(k)}
        onSwitchMode={handleSwitchMode}
      />

      <TopBar
        mode={mode}
        projectName={projectName}
        workspacePath={workspacePath}
        view={view}
        demoMoment={demoMoment}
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
        onNewSession={() => void handleNewSession()}
        onOpenLan={() => { setLanStatus(null); setLanDialogOpen(true); void runLanRpc('getLanStatus').catch(() => {}); }}
        onJumpToAsker={() => {
          setSessionsOpen(false);
          selectWorkbenchRoom('dm');
        }}
        onMaximizedChange={setWindowMaximized}
      />

      <div className="workbench">
        {disconnected && bridgeError ? <div className="connection-bar failed" role="status">
          <span title={bridgeError}>{bridgeError}</span>
          {bridgeSession.current.pendingRun && <button onClick={() => void handleReconnectBridge(true)}>返回工作区</button>}
          <button onClick={() => void handleReconnectBridge()} aria-label="重新连接">重启服务</button>
        </div> : mode === 'live' && taskError && <div className="connection-bar failed" role="alert">
          <span title={taskError}>执行失败：{taskError}</span><button onClick={() => setTaskError('')}>关闭</button>
        </div>}
      {onboarding && (!tauriAvailable || bridgeConnected) && <div className="connection-bar onboarding-bar" role="region" aria-label="首次使用引导">
        <span>{tauriAvailable ? '欢迎使用工作台：确认工作区与模型后，即可在下方直接输入任务目标。' : '欢迎体验工作台：当前为离线交互演示，运行真实任务请打开桌面端。'}</span>
        {tauriAvailable && <button onClick={() => void handlePickWorkspace()}>选择工作区</button>}
        <button onClick={dismissOnboarding} aria-label="关闭首次使用引导">知道了</button>
      </div>}
      <main className={`workspace-grid ${reading ? 'is-reading' : ''} ${miniRail && railVisible ? 'with-avatar-track' : ''}`}>
        {(railOverlay || (narrow && panelOpen)) && <button className="pane-shade" aria-label="收起面板" onClick={closePanes} />}
        <SessionRail
          mode={mode}
          view={view}
          activeWorkspace={workspacePath}
          activeSessionKey={activeSessionKey}
          groups={workspaceGroups}
          runningRunIds={runningRunIds}
          runningSessionKeys={runningSessionKeys}
          tauriAvailable={tauriAvailable}
          onClose={() => setSessionsOpen(false)}
          onNewSessionInWorkspace={(ws) => {
            setSessionsOpen(false);
            void handleNewSessionInWorkspace(ws);
          }}
          onSelectSession={(ws, runIdOrDir, runId, sessionKey) => {
            setSessionsOpen(false);
            void handleSelectSessionInWorkspace(ws, runIdOrDir, runId, sessionKey);
          }}
          onDeleteSession={(ws, runId, dir, sessionKey) => void handleDeleteSession(ws, runId, dir, sessionKey)}
          onExportSession={(ws, runId, dir, sessionKey) => void handleExportSession(runId, dir, { workspace: ws, sessionKey })}
          onImportSession={() => void handleImportSession()}
          onAddWorkspace={() => void handlePickWorkspace()}
          onRemoveWorkspace={handleRemoveWorkspace}
          onRefreshGroups={() => void refreshWorkspaceGroups()}
        />

        <LeftRail
          compact={miniRail}
          overlay={railOverlay}
          onToggleOverlay={railOverlay ? closePanes : expandRail}
          key={`${mode}:${activeSessionKey || activeWorkspaceKey || ''}:${activeRunId || view.runId || ''}`}
          demoFollowUps={demo.followUps}
          mode={mode}
          view={view}
          profiles={profiles}
          room={room}
          unreadByRoom={unreadByRoom}
          workspacePath={workspacePath}
          demoMoment={demoMoment}
          active={active}
          onSelectRoom={selectWorkbenchRoom}
          onStopMinion={canControlMembers ? handleStopMinion : undefined}
          onRetryMinion={canControlMembers ? handleRetryMinion : undefined}
        />

        {railVisible && !narrow && <PaneGrip side="rail" />}
        {mode === 'demo' ? (
          <DemoTracks
            demo={demo}
            onOpenMember={selectWorkbenchRoom}
            onOpenFile={(index) => showFileOnTracks(() => handleOpenDemoFile(index))}
            onAnswer={focusAnswer}
          />
        ) : view.order.length > 0 && (
          <LiveTracks
            view={view}
            revision={viewTick}
            onSeek={seekLiveRun}
            onFollow={() => setLookAt(null)}
            onOpenMember={selectWorkbenchRoom}
            onOpenFile={(path) => showFileOnTracks(() => handleOpenLiveFile(path))}
            onAnswer={focusAnswer}
          />
        )}
        <ScopedErrorBoundary scope="对话面板">
        <ChatPane
          mode={mode}
          view={view}
          revision={viewTick}
          room={room}
          seenSeq={Math.max(replayFloorSeq, seenSeqByRoom[room] ?? -1)}
          onRead={markRoomRead}
          touchedFiles={touchedFiles}
          disconnected={disconnected}
          bridgePhase={bridgePhase}
          bridgeError={bridgeError}
          switchingSession={switchingSession}
          autoFollowDmTarget={preferences.autoFollowDmTarget}
          resetDirectedTargetAfterSend={preferences.resetDirectedTargetAfterSend}
          fileSearch={fileSearch}
          onFileSearchHandled={() => setFileSearch(null)}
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
          lookAt={lookAt}
          demoMoment={demoMoment}
          demoOption={demo.option}
          demoDraft={demo.draft}
          demoFollowUps={demo.followUps}
          onSelectRoom={setRoom}
          onOpenLiveFile={handleOpenLiveFile}
          onOpenDemoFile={handleOpenDemoFile}
          onOpenPreview={() => {
            if (!panelOpen) rememberPaneTrigger();
            setDrawerTab('preview');
            setPanelOpen(true);
            demo.selectOption(demo.option);
          }}
          onSelectDemoOption={selectDemoOption}
          onChangeDemoDraft={demo.setDraft}
          onSubmitDemoAnswer={demo.submitAnswer}
          onSubmitDemoFollowUp={demo.submitFollowUp}
          onSubmitLiveInput={handleSubmitLiveInput}
          onRunSlashCommand={handleRunSlashCommand}
          onReplyLiveQuestion={handleReplyLiveQuestion}
          onStopLiveRun={handleStopLiveRun}
          onStopMinion={canControlMembers ? handleStopMinion : undefined}
          onRetryMinion={canControlMembers ? handleRetryMinion : undefined}
          onCompactMinion={canControlMembers ? handleCompactMinion : undefined}
          onResumeRun={handleResumeRun}
          onOpenModal={(k) => setModal(k)}
          onSwitchMode={handleSwitchMode}
        />
        </ScopedErrorBoundary>

        {panelOpen && <ScopedErrorBoundary scope="工作区抽屉"><WorkDrawer
          key={workspacePath}
          reading={reading}
          onToggleReading={toggleReading}
          onFindMessages={path => { selectWorkbenchRoom('team'); setFileSearch({ path }); }}
          onSelectMemberRoom={memberId => {
            const rId = rootId(view);
            selectWorkbenchRoom(memberToRoomId(memberId, rId) ?? 'dm');
          }}
          mode={mode}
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
          demoMoment={demoMoment}
          demoOption={demo.option}
          demoFileIdx={demo.fileIdx}
          demoOld={demo.preview.old}
          demoWide={demo.preview.wide}
          demoDay={demo.preview.day}
          demoMenu={demo.preview.menu}
          onSelectTab={(t) => {
            setDrawerTab(t);
            setPanelOpen(true);
            if (mode === 'live' && t === 'diff' && !selectedFilePath && touchedFiles[0]) {
              void loadLiveFileDiff(touchedFiles[0].path);
            } else if (mode === 'live' && t === 'preview') {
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
          onSelectDemoFile={handleOpenDemoFile}
          onToggleDemoOld={(v) => {
            demo.setOld(v);
            demo.setMenu(false);
          }}
          onToggleDemoWide={(v) => {
            demo.setWide(v);
            demo.setMenu(false);
          }}
          onToggleDemoDay={() => demo.setDay((v) => !v)}
          onToggleDemoMenu={() => demo.setMenu((v) => !v)}
        /></ScopedErrorBoundary>}
        {panelOpen && !narrow && <PaneGrip side="drawer" />}
      </main>
      </div>

      <FooterBar
        mode={mode}
        view={view}
        active={active}
        profiles={profiles}
        tauriAvailable={tauriAvailable}
        bridgePhase={bridgePhase}
        pluginSlots={workbenchPluginSlots}
        onRunPluginCommand={handleRunPluginCommand}
        onNotify={showToast}
        demoMoment={demoMoment}
        onOpenModal={(k) => {
          if (k === 'runs' && tauriAvailable) {
            void transport
              .listRecentRuns({ workspaceKey: activeWorkspaceKeyRef.current || undefined })
              .then((r) => setRecentRuns(r))
              .catch(() => {});
          }
          if (k === 'resources') {
            openExtensions('plugins');
            return;
          }
          setModal(k);
        }}
        onSwitchMode={handleSwitchMode}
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
      )}
      <Modals
        key={`modals:${settingsKey}`}
        open={modal === 'compact' || modal === 'about' || modal === 'preferences' || modal === 'resources' ? null : modal}
        recentRuns={recentRuns}
        limits={limits}
        pluginCommands={pluginCommands}
        onClose={() => setModal(null)}
        onResumeRun={handleResumeRun}
        onDeleteRun={(runId, dir, sessionKey) => handleDeleteSession(workspacePath, runId, dir, sessionKey)}
        onUpdateLimits={handleUpdateLimits}
        onRunSlashCommand={handleRunSlashCommand}
      />

      {palette && <CommandPalette
        sessions={palette === 'sessions'}
        groups={workspaceGroups}
        members={paletteMembers}
        files={touchedFiles}
        onClose={() => setPalette(null)}
        onCommand={handleRunSlashCommand}
        onSelectRoom={selectWorkbenchRoom}
        onSelectFile={(filePath) => handleOpenLiveFile(filePath)}
        onSelect={(ws, id, sessionKey) => { handleSwitchMode('live'); void handleSelectSessionInWorkspace(ws, id, id, sessionKey); }} />}
      {toast && <div role="status" className={`toast ${toast.err ? 'err' : ''}`}>{toast.text}</div>}
    </div>
    </WorkspaceSessionContext.Provider>
  );
}

export default App;
