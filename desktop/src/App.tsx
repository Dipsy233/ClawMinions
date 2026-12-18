import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type ConvItem, reduce, rootId, syncPricingView, hydrateFromState } from '@claw-view';
import { TopBar } from './components/TopBar';
import { CommandPalette } from './components/CommandPalette';
import { PaneGrip } from './components/PaneGrip';
import { useWorkspaceFiles } from './hooks/useWorkspaceFiles';
import { NavDock } from './components/NavDock';
import { SessionRail } from './components/SessionRail';
import { LeftRail } from './components/LeftRail';
import { ChatPane, type DemoFollowUp } from './components/ChatPane';
import { WorkDrawer } from './components/WorkDrawer';
import { FooterBar } from './components/FooterBar';
import { CompactModal } from './components/CompactModal';
import { AboutModal } from './components/AboutModal';
import { LanAccessDialog } from './components/LanAccessDialog';
import { PreferencesModal } from './components/PreferencesModal';
import { Modals } from './components/Modals';
const ModelConfigModal = lazy(() => import('./components/ModelConfigModal').then(module => ({ default: module.ModelConfigModal })));
import { isTauriRuntime, transport } from './lib/transport';
import {
  BridgeSession,
  isBridgeReady,
  shouldAcceptRunFrame,
  shouldResetOnRunDeleted,
  shouldSurfaceBridgeError,
  type BridgePhase,
} from './lib/bridgeSession';
import { useBridgeConnection } from './hooks/useBridgeConnection';
import { useRunView } from './hooks/useRunView';
import { useToast } from './hooks/useToast';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { playDmChime } from './lib/sound';
import { useUserPreferences } from './lib/preferences';
import { countRoomUnread, dedupeViewItems, resolveDefaultDmTarget, resolveRoomMemberId } from './lib/chatModel';
import { actorLabel, collectTouchedFiles } from './lib/format';
import { findBuiltinCommand, parseBudgetCommandArg } from './lib/slashCommands';
import { checkDesktopUpdates, DESKTOP_APP_VERSION, GITHUB_REPO_URL } from './lib/updateCheck';
import { DEMO_CHOICES, DEMO_TIMES, getDemoMessages } from './lib/demoData';
import type {
  AppMode,
  DrawerTab,
  FileDiffPayload,
  GitChangedFile,
  LimitsConfig,
  ModalKind,
  ModelProfileInfo,
  PluginCommandInfo,
  RecentRunSummary,
  ResourceStatusSummary,
  UpdateCheckResult,
  LanStatus,
  WorkspaceFilePayload,
  WorkspaceRunGroup,
} from './types/bridge';

const KNOWN_WS_STORAGE_KEY = 'clawminions.desktop.knownWorkspaces';
const NARROW_WINDOW = '(max-width: 1099px)';
const COMPACT_WINDOW = '(max-width: 1399px)';
const ONBOARDING_KEY = 'clawminions.desktop.onboardingDismissed';

const isIncomingDmAlert = (item: ConvItem): boolean =>
  item.kind === 'ask' ||
  item.kind === 'deliver' ||
  item.kind === 'notify' ||
  (item.kind === 'msg' && item.to === 'user');

const DEFAULT_DESKTOP_LIMITS: LimitsConfig = {
  limits: { maxConcurrent: 4, maxTokens: 0, maxMinions: 0 },
  requestTimeoutMs: 300_000,
  streamIdleTimeoutMs: 90_000,
  maxRetries: 2,
  retryBaseDelayMs: 1_000,
  maxRetryDelayMs: 30_000,
};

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

function sameWorkspacePath(a: string, b: string): boolean {
  return a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();
}

export function App() {
  const tauriAvailable = useMemo(() => isTauriRuntime(), []);

  // Live vs Demo mode: start Live inside Tauri, Demo in standalone browser preview
  const [mode, setMode] = useState<AppMode>(tauriAvailable ? 'live' : 'demo');

  // History is opened on demand so it never takes space away from the conversation.
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [onboarding, setOnboarding] = useState(() => {
    try { return localStorage.getItem(ONBOARDING_KEY) !== 'true'; } catch { return true; }
  });
  const dismissOnboarding = () => {
    setOnboarding(false);
    try { localStorage.setItem(ONBOARDING_KEY, 'true'); } catch { /* storage unavailable */ }
  };
  const paneTrigger = useRef<HTMLElement | null>(null);
  const rememberPaneTrigger = () => { paneTrigger.current = document.activeElement as HTMLElement | null; };
  const closePanes = () => {
    setPanelOpen(false); setRailOpen(false);
    paneTrigger.current?.focus();
  };
  const [railOpen, setRailOpen] = useState(() => !window.matchMedia(NARROW_WINDOW).matches);
  const [palette, setPalette] = useState<'commands' | 'sessions' | null>(null);
  const [fileSearch, setFileSearch] = useState<{ path: string } | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW_WINDOW).matches);
  const railVisible = railOpen && !(narrow && panelOpen);

  useEffect(() => {
    const query = window.matchMedia(NARROW_WINDOW);
    const compact = window.matchMedia(COMPACT_WINDOW);
    const updateWidth = () => { setNarrow(query.matches); setRailOpen(!query.matches); };
    const updateDrawer = () => { if (compact.matches) setPanelOpen(false); };
    query.addEventListener('change', updateWidth);
    compact.addEventListener('change', updateDrawer);
    return () => { query.removeEventListener('change', updateWidth); compact.removeEventListener('change', updateDrawer); };
  }, []);

  const toggleRail = () => {
    rememberPaneTrigger();
    if (narrow && panelOpen) setPanelOpen(false);
    setRailOpen(!railVisible);
  };
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('diff');
  const [room, setRoom] = useState<string>('dm');
  const [windowMaximized, setWindowMaximized] = useState(false);
  const [modal, setModal] = useState<ModalKind>(null);
  const { toast, showToast } = useToast();

  const [taskError, setTaskError] = useState('');

  // Live bridge state
  const { viewRef, pricesRef, viewTick, scheduleViewFlush, clearView } = useRunView();

  // Per-room read tracking for authentic IM unread badges
  const [seenSeqByRoom, setSeenSeqByRoom] = useState<Record<string, number>>({});
  const [replayFloorSeq, setReplayFloorSeq] = useState<number>(-1);
  const [seenDemoStepByRoom, setSeenDemoStepByRoom] = useState<Record<string, number>>({ dm: 3 });

  const { preferences, updatePreferences, resetPreferences } = useUserPreferences();
  const [bridgePhase, setBridgePhase] = useState<BridgePhase>(() =>
    tauriAvailable ? { kind: 'booting', stage: 'ipc' } : { kind: 'ready' },
  );
  const bridgeConnected = !tauriAvailable || isBridgeReady(bridgePhase);
  const bridgeError = bridgePhase.kind === 'error' ? bridgePhase.message : null;
  const [switchingSession, setSwitchingSession] = useState(false);
  const [activeRunId, setActiveRunId] = useState('');
  const activeRunIdRef = useRef('');
  const setFocusedRunId = useCallback((nextId: string) => {
    activeRunIdRef.current = nextId;
    setActiveRunId(nextId);
  }, []);
  const snapshotLoadSeqRef = useRef(0);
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
  const [projectName, setProjectName] = useState('');
  const [globalModelsDir, setGlobalModelsDir] = useState('');
  const [projectModelsDir, setProjectModelsDir] = useState('');
  const [profiles, setProfiles] = useState<ModelProfileInfo[]>([]);
  const [limits, setLimits] = useState<LimitsConfig>(DEFAULT_DESKTOP_LIMITS);
  const [resources, setResources] = useState<ResourceStatusSummary | null>(null);
  const [pluginCommands, setPluginCommands] = useState<PluginCommandInfo[]>([]);
  const [recentRuns, setRecentRuns] = useState<RecentRunSummary[]>([]);
  const [runningRunIds, setRunningRunIds] = useState<string[]>([]);
  const [knownWorkspaces, setKnownWorkspaces] = useState<string[]>(() => readKnownWorkspaces());
  const [workspaceGroups, setWorkspaceGroups] = useState<WorkspaceRunGroup[]>([]);
  const [gitFiles, setGitFiles] = useState<GitChangedFile[]>([]);
  const knownWsRef = useRef<string[]>(knownWorkspaces);
  knownWsRef.current = knownWorkspaces;
  const bridgeSession = useRef(new BridgeSession());
  const snapshotReceived = useRef(false);

  const { selectedFilePath, fileDiff, fileDiffLoading, previewFile, previewLoading, previewError, clearFiles,
    loadLiveFileDiff, loadLivePreviewFile } = useWorkspaceFiles(tauriAvailable, showToast);
  // Built-in Demo state (mirrors desktop_prototype_v6.2.html)
  const [demoStep, setDemoStep] = useState(3);
  const [demoOption, setDemoOption] = useState(0);
  const [demoDecision, setDemoDecision] = useState<{ id: number; note: string } | null>(null);
  const [demoDraft, setDemoDraft] = useState('');
  const [demoFileIdx, setDemoFileIdx] = useState(1);
  const [demoOld, setDemoOld] = useState(false);
  const [demoWide, setDemoWide] = useState(false);
  const [demoDay, setDemoDay] = useState(false);
  const [demoMenu, setDemoMenu] = useState(false);
  const [demoPlaying, setDemoPlaying] = useState(false);
  const [demoFollowUps, setDemoFollowUps] = useState<DemoFollowUp[]>([]);
  const demoTimerRef = useRef<number | null>(null);

  const applyRunSnapshot = useCallback(
    (snap: { runId?: string; state?: Record<string, unknown>; events?: import('@claw-view').RawEvent[]; running?: boolean }, fallbackId = '') => {
      const resolvedRunId = (snap.runId || fallbackId || '').trim();
      clearView();
      setSeenSeqByRoom({});
      setTaskError('');
      setFileSearch(null);
      clearFiles();
      setFocusedRunId(resolvedRunId);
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
    [clearFiles, clearView, scheduleViewFlush, setFocusedRunId],
  );

  const syncRunSubscription = useCallback((runId: string | null, sinceSeq?: number) => {
    if (!tauriAvailable) return;
    void transport.subscribeRun(runId, sinceSeq)
      .then((res) => {
        if (res?.resyncRequired && runId && activeRunIdRef.current === runId) {
          void transport.getRunSnapshot(runId).then((fresh) => {
            if (activeRunIdRef.current === runId) applyRunSnapshot(fresh, runId);
          }).catch(() => {});
        }
      })
      .catch(() => { /* tolerate older bridges or mock IPC without subscribeRun */ });
  }, [applyRunSnapshot, tauriAvailable]);

  const resetLiveView = useCallback(() => {
    clearView();
    setFocusedRunId('');
    setRoom('dm');
    setSeenSeqByRoom({});
    setReplayFloorSeq(-1);
    setTaskError('');
    setFileSearch(null);
    clearFiles();
  }, [clearFiles, clearView, setFocusedRunId]);

  const runLanRpc = useCallback(async (method: string, params: Record<string, unknown> = {}) => {
    if (!tauriAvailable) throw new Error('局域网访问仅支持桌面应用');
    setLanBusy(true); setLanError('');
    try { const status = await transport.rpc<LanStatus>(method, params); setLanStatus(status); return status; }
    catch (err) { const message = err instanceof Error ? err.message : String(err); setLanError(message); throw err; }
    finally { setLanBusy(false); }
  }, [tauriAvailable]);

  const refreshGitFiles = useCallback(async () => {
    if (!tauriAvailable) return;
    try {
      const files = await transport.listGitChangedFiles();
      setGitFiles(files);
    } catch {
      /* ignore non-git workspace */
    }
  }, [tauriAvailable]);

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

  const refreshWorkspaceGroups = useCallback(
    async (wsListOverride?: string[]) => {
      if (!tauriAvailable) return;
      try {
        const groups = await transport.listWorkspacesRuns(wsListOverride ?? knownWsRef.current);
        setWorkspaceGroups(groups);
      } catch {
        /* ignore if bridge restarting */
      }
    },
    [tauriAvailable],
  );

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

  const lastStderrRef = useRef('');
  useBridgeConnection({
    enabled: tauriAvailable,
    onStage: (stage, ws) => {
      setBridgePhase((prev) =>
        prev.kind === 'switching_workspace' || prev.kind === 'reconnecting'
          ? prev
          : { kind: 'booting', stage, ...(ws ? { workspace: ws } : {}) },
      );
    },
    onWorkspace: setWorkspacePath,
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      setBridgePhase({ kind: 'error', message: msg, pendingRunId: bridgeSession.current.pendingRun });
      showToast(msg, true);
    },
    onFrame: (frameMsg, isCurrent) => {
      if (frameMsg.type === 'ready') {
        const p = frameMsg.payload;
        lastStderrRef.current = '';
        const pending = bridgeSession.current.pendingRun;
        setWorkspacePath(p.workspace);
        setProjectName(p.projectName);
        if (p.appVersion) setAppVersion(p.appVersion);
        if (p.repoUrl) setRepoUrl(p.repoUrl);
        if (!startupUpdateCheckedRef.current) {
          startupUpdateCheckedRef.current = true;
          void runUpdateCheck(true, p.appVersion || appVersion);
        }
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
        setGitFiles(p.gitFiles ?? []);
        scheduleViewFlush();

        const nextKnown = rememberWorkspace(p.workspace);
        void refreshWorkspaceGroups(nextKnown);

        if (!pending) {
          // Fast synchronous transition to ready when no session restore is pending (zero second-pass flicker).
          bridgeSession.current.markReadyImmediate();
          setBridgePhase({ kind: 'ready' });
          setRoom('dm');
          syncRunSubscription(activeRunIdRef.current || null);
          return;
        }

        setBridgePhase({ kind: 'booting', stage: 'hydrating', workspace: p.workspace });
        snapshotReceived.current = false;
        void bridgeSession.current.restore(
          async (runId) => {
            const snap = await transport.getRunSnapshot(runId);
            if (!isCurrent()) return;
            if (!snap || (!snap.state && (!Array.isArray(snap.events) || snap.events.length === 0))) {
              throw new Error('未收到会话快照，请重新连接');
            }
            snapshotReceived.current = true;
            applyRunSnapshot(snap, runId);
            syncRunSubscription(snap.runId || runId, snap.lastSeq);
          },
          () => {
            if (pending && !snapshotReceived.current) throw new Error('未收到会话快照，请重新连接');
          },
        )
          .then((restored) => {
            if (!isCurrent() || !restored) return;
            setBridgePhase({ kind: 'ready' });
            setRoom('dm');
            void refreshGitFiles();
            void refreshWorkspaceGroups(nextKnown);
          })
          .catch((err) => {
            if (!isCurrent()) return;
            const message = `恢复会话失败：${err instanceof Error ? err.message : String(err)}`;
            setBridgePhase({ kind: 'error', message, pendingRunId: bridgeSession.current.pendingRun });
            showToast(message, true);
          });
      } else if (frameMsg.type === 'git_updated') {
        setGitFiles(frameMsg.gitFiles ?? []);
      } else if (frameMsg.type === 'run_deleted') {
        setRecentRuns((prev) => prev.filter((r) => r.runId !== frameMsg.runId));
        setRunningRunIds((prev) => prev.filter((id) => id !== frameMsg.runId));
        if (shouldResetOnRunDeleted(activeRunIdRef.current, frameMsg.runId)) {
          resetLiveView();
        }
      } else if (frameMsg.type === 'session_reset') {
        // Legacy frame: only honor if a concrete non-empty matching runDir is provided, never hijack empty canvas.
        if (frameMsg.runDir && activeRunIdRef.current && frameMsg.runDir.includes(activeRunIdRef.current)) {
          resetLiveView();
        }
      } else if (frameMsg.type === 'models_updated') {
        pricesRef.current = frameMsg.models ?? {};
        syncPricingView(viewRef.current, pricesRef.current);
        setProfiles(frameMsg.profiles ?? []);
        if (frameMsg.limits) setLimits(frameMsg.limits);
        if (frameMsg.resources !== undefined) setResources(frameMsg.resources);
        if (frameMsg.pluginCommands) setPluginCommands(frameMsg.pluginCommands);
        scheduleViewFlush();
      } else if (frameMsg.type === 'runs_updated') {
        if (Array.isArray(frameMsg.recentRuns)) setRecentRuns(frameMsg.recentRuns);
        if (Array.isArray(frameMsg.runningRunIds)) setRunningRunIds(frameMsg.runningRunIds);
        void refreshWorkspaceGroups();
      } else if (frameMsg.type === 'background_runs') {
        setRunningRunIds(frameMsg.runningRunIds ?? []);
      } else if (frameMsg.type === 'events_batch') {
        const frameRunId = frameMsg.runId || frameMsg.events[0]?.runId || '';
        if (!shouldAcceptRunFrame(activeRunIdRef.current, frameRunId)) {
          return;
        }
        const prevItemCount = viewRef.current.items.length;
        for (const ev of frameMsg.events) {
          reduce(viewRef.current, ev, pricesRef.current);
        }
        if (frameMsg.replay) {
          const maxSeq =
            viewRef.current.items.length > 0
              ? viewRef.current.items[viewRef.current.items.length - 1]!.seq
              : -1;
          setReplayFloorSeq((prev) => Math.max(prev, maxSeq));
        } else if (viewRef.current.items.slice(prevItemCount).some(isIncomingDmAlert)) {
          playDmChime();
        }
        scheduleViewFlush();
      } else if (frameMsg.type === 'event') {
        const evRunId = frameMsg.runId || frameMsg.event.runId || '';
        const isLifecycleEvent =
          !frameMsg.replay &&
          (frameMsg.event.type === 'runtime.start' ||
            frameMsg.event.type === 'runtime.complete' ||
            frameMsg.event.type === 'runtime.stop');
        const isFileWriteEvent =
          !frameMsg.replay &&
          frameMsg.event.type === 'tool.complete' &&
          (frameMsg.event.data?.name === 'workspace.write' ||
            frameMsg.event.data?.name === 'workspace.edit' ||
            frameMsg.event.data?.name === 'write' ||
            frameMsg.event.data?.name === 'edit');

        if (isLifecycleEvent) {
          void refreshGitFiles();
          void transport
            .listRecentRuns()
            .then((runs) => setRecentRuns(runs))
            .catch(() => {});
          void refreshWorkspaceGroups();
        }

        if (!shouldAcceptRunFrame(activeRunIdRef.current, evRunId)) {
          return;
        }

        const prevItemCount = viewRef.current.items.length;
        reduce(viewRef.current, frameMsg.event, pricesRef.current);
        if (frameMsg.replay) {
          const maxSeq =
            viewRef.current.items.length > 0
              ? viewRef.current.items[viewRef.current.items.length - 1]!.seq
              : -1;
          setReplayFloorSeq((prev) => Math.max(prev, maxSeq));
        } else if (viewRef.current.items.slice(prevItemCount).some(isIncomingDmAlert)) {
          playDmChime();
        }
        scheduleViewFlush();
        if (isFileWriteEvent) {
          void refreshGitFiles();
        }
      } else if (frameMsg.type === 'state' || frameMsg.type === 'session_snapshot') {
        const rawState = frameMsg.state;
        if (!rawState) return;
        const stateRunId =
          frameMsg.runId ||
          (typeof rawState.runId === 'string' ? rawState.runId : '') ||
          '';
        if (!shouldAcceptRunFrame(activeRunIdRef.current, stateRunId)) {
          return;
        }
        hydrateFromState(viewRef.current, rawState);
        snapshotReceived.current = true;
        scheduleViewFlush();
      } else if (frameMsg.type === 'bridge_error') {
        if (shouldSurfaceBridgeError(activeRunIdRef.current, frameMsg.runId)) {
          setTaskError(frameMsg.error);
        }
      }
    },
    onStderr: (line) => {
      lastStderrRef.current = line;
      if (line.includes('fatal error') || line.includes('Error:')) showToast(line, true);
    },
    onExit: () => {
      bridgeSession.current.disconnect();
      setBridgePhase((prev) => ({
        kind: 'error',
        message: (prev.kind === 'error' && prev.message) || lastStderrRef.current || '后台服务异常退出，请点击重启',
        pendingRunId: bridgeSession.current.pendingRun,
      }));
    },
  });

  // View snapshot bound to viewTick
  const view = useMemo(() => {
    void viewTick;
    return viewRef.current;
  }, [viewTick]);
  // Mark currently viewed room as read whenever room changes or new items arrive
  const latestLiveSeq = view.items.length > 0 ? view.items[view.items.length - 1]!.seq : -1;
  useEffect(() => {
    if (mode === 'live') {
      if (room === 'ledger' || latestLiveSeq < 0) return;
      setSeenSeqByRoom((prev) => {
        if ((prev[room] ?? -1) >= latestLiveSeq) return prev;
        return { ...prev, [room]: latestLiveSeq };
      });
    } else {
      if (room === 'ledger') return;
      setSeenDemoStepByRoom((prev) => {
        if ((prev[room] ?? -1) === demoStep) return prev;
        return { ...prev, [room]: demoStep };
      });
    }
  }, [mode, room, latestLiveSeq, demoStep]);

  // Compute unread counts across all rooms
  const unreadByRoom = useMemo<Record<string, number>>(() => {
    if (mode === 'demo') {
      const out: Record<string, number> = {};
      const ms = getDemoMessages(demoStep, '');
      const checkDemoRoom = (target: string, countFn: (seenStep: number) => number) => {
        if (room === target) return;
        const seenStep = seenDemoStepByRoom[target] ?? 0;
        if (demoStep <= seenStep) return;
        const n = countFn(seenStep);
        if (n > 0) out[target] = n;
      };
      checkDemoRoom('dm', (s) => {
        let n = 0;
        if (demoStep >= 1 && s < 1) n += 1;
        if (demoStep >= 3 && s < 3) n += 1;
        if (demoStep >= 4 && s < 4) n += 1;
        if (demoStep >= 5 && s < 5) n += 1;
        return n;
      });
      checkDemoRoom('root', (s) => {
        const peerCount = ms.filter((a) => a[0] > s && (a[1] === 0 || a[2] === 0)).length;
        let direct = 0;
        if (demoStep >= 1 && s < 1) direct += 1;
        if (demoStep >= 3 && s < 3) direct += 1;
        if (demoStep >= 5 && s < 5) direct += 1;
        return peerCount + direct;
      });
      if (demoStep >= 1) {
        checkDemoRoom('team', (s) => ms.filter((a) => a[0] > s).length + (demoStep >= 5 && s < 5 ? 1 : 0));
        for (const id of [1, 2, 3]) {
          checkDemoRoom(String(id), (s) => {
            const peerCount = ms.filter((a) => a[0] > s && (a[1] === id || a[2] === id)).length;
            const navExtra = id === 2 && demoStep >= 4 && s < 4 ? 1 : 0;
            return peerCount + navExtra;
          });
        }
      }
      return out;
    }

    const deduped = dedupeViewItems(view.items);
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
  }, [mode, room, view, viewTick, seenSeqByRoom, replayFloorSeq, demoStep, seenDemoStepByRoom]);

  const disconnected = mode === 'live' && tauriAvailable && !bridgeConnected;
  const active = !disconnected && mode === 'live' && view.status === 'running';

  const touchedFiles = useMemo(() => collectTouchedFiles(view, gitFiles), [view, gitFiles, viewTick]);

  // Demo derived values
  const demoOpted = demoStep >= 4 && demoDecision ? demoDecision.id : demoOption;
  const demoAnswerText =
    DEMO_CHOICES[demoDecision ? demoDecision.id : demoOption]! +
    (demoDecision?.note ? `。${demoDecision.note}` : '');

  const goDemoStep = useCallback(
    (n: number, auto = false) => {
      if (demoTimerRef.current !== null) {
        window.clearTimeout(demoTimerRef.current);
        demoTimerRef.current = null;
      }
      if (n < demoStep) setSeenDemoStepByRoom({});
      if (n > demoStep && (n === 1 || n === 3 || n === 4 || n === 5)) playDmChime();
      if (n === 0) setRoom((current) => ['root', 'ledger'].includes(current) ? current : 'dm');
      setDemoStep(n);
      if (n >= 4) {
        setDemoDecision((prev) =>
          !prev || prev.id !== demoOption ? { id: demoOption, note: demoDraft } : prev,
        );
      }
      if (n === 3 && demoDecision) {
        setDemoOption(demoDecision.id);
        setDemoDraft(demoDecision.note);
      }
      setDemoOld(false);
      setDemoWide(false);
      setDemoMenu(false);
      setDemoDay(false);
      setDemoPlaying(auto && n !== 3 && n < 5);
    },
    [demoStep, demoOption, demoDraft, demoDecision],
  );

  // Clean effect-driven auto-play for Demo mode (no stale closures, stops cleanly on mode switch)
  useEffect(() => {
    if (mode !== 'demo' || !demoPlaying) return;
    if (demoStep === 3 || demoStep >= 5) {
      setDemoPlaying(false);
      return;
    }
    const id = window.setTimeout(() => {
      goDemoStep(demoStep + 1, true);
    }, 2600);
    demoTimerRef.current = id;
    return () => {
      window.clearTimeout(id);
      if (demoTimerRef.current === id) demoTimerRef.current = null;
    };
  }, [mode, demoPlaying, demoStep, goDemoStep]);

  // The hook owns a single listener; its callback always sees the latest UI state.
  useKeyboardShortcuts((e) => {
      if (e.isComposing || e.defaultPrevented) return;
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
        else if (key === 'l') document.querySelector<HTMLTextAreaElement>('#reply textarea')?.focus();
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
          setRoom('dm');
          return;
        }
        if (num === 2) {
          if (mode === 'demo' ? demoStep >= 1 : viewRef.current.order.length > 1) {
            e.preventDefault();
            setRoom('team');
          }
          return;
        }
        if (num === 3) {
          e.preventDefault();
          setRoom('root');
          return;
        }
        const peerIdx = num - 4;
        if (mode === 'demo') {
          if (demoStep >= 1 && peerIdx >= 0 && peerIdx < 3) {
            e.preventDefault();
            setRoom(String(peerIdx + 1));
          }
          return;
        }
        const rId = rootId(viewRef.current);
        const peers = viewRef.current.order.filter((id) => id !== rId);
        const targetId = peers[peerIdx];
        if (targetId) {
          e.preventDefault();
          setRoom(`member:${targetId}`);
        }
        return;
      }

      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      const isInput = target && (target.matches('input, textarea, select') || target.isContentEditable);

      if (e.key === 'Escape') {
        if (isInput) {
          target.blur();
          return;
        }
        if (panelOpen || (narrow && railVisible)) closePanes();
        else if (room !== 'dm') setRoom('dm');
        return;
      }

      if (isInput || modal) return;

      if (mode === 'demo') {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          const next = Math.min(5, Math.max(0, demoStep + (e.key === 'ArrowLeft' ? -1 : 1)));
          goDemoStep(next);
        } else if (demoStep === 3 && /^[ab]$/i.test(e.key)) {
          const idx = Number(e.key.toLowerCase() === 'b');
          setDemoOption(idx);
          setDemoOld(false);
          setDemoWide(false);
          setDemoMenu(Boolean(idx));
          if (panelOpen) setDrawerTab('preview');
        }
      }
  });

  /* ---------------- Live Actions ---------------- */
  const handleReconnectBridge = async (fresh = false) => {
    if (!tauriAvailable || !bridgeError) return;
    const pendingRunId = fresh ? null : bridgeSession.current.pendingRun || activeRunIdRef.current || viewRef.current.runId || null;
    bridgeSession.current.begin(pendingRunId);
    setBridgePhase({ kind: 'reconnecting', pendingRunId });
    try {
      await transport.init();
      const target = workspacePath || (await transport.getDefaultWorkspace());
      if (!target) throw new Error('未找到工作区');
      resetLiveView();
      await transport.startBridge(target);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setBridgePhase({ kind: 'error', message: msg, pendingRunId: bridgeSession.current.pendingRun });
      showToast(msg, true);
    }
  };

  const switchWorkspaceTo = async (targetPath: string, resumeRunIdOrDir?: string) => {
    const trimmed = targetPath.trim();
    if (!trimmed) return;
    rememberWorkspace(trimmed);
    bridgeSession.current.begin(resumeRunIdOrDir ?? null);
    setBridgePhase({ kind: 'switching_workspace', targetWorkspace: trimmed });
    try {
      resetLiveView();
      setWorkspacePath(trimmed);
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
  };

  const handlePickWorkspace = async () => {
    let picked: string | null;
    try { picked = await transport.pickWorkspaceFolder(workspacePath); }
    catch (error) { showToast(error instanceof Error ? error.message : String(error), true); return; }
    if (!picked) return;
    if (sameWorkspacePath(picked, workspacePath) && bridgeConnected) {
      void refreshWorkspaceGroups();
      return;
    }
    await switchWorkspaceTo(picked);
  };

  const handleNewSessionInWorkspace = async (targetWs: string) => {
    if (!tauriAvailable) return;
    if (targetWs && !sameWorkspacePath(targetWs, workspacePath)) {
      await switchWorkspaceTo(targetWs);
      return;
    }
    await handleNewSession();
  };

  const handleSelectSessionInWorkspace = async (targetWs: string, runIdOrDir: string, runId?: string) => {
    if (!tauriAvailable) return;
    const targetId = runId || runIdOrDir;
    if (sameWorkspacePath(targetWs, workspacePath) && targetId && (activeRunIdRef.current === targetId || viewRef.current.runId === targetId)) {
      return;
    }
    if (!sameWorkspacePath(targetWs, workspacePath)) {
      await switchWorkspaceTo(targetWs, runIdOrDir);
      return;
    }
    await handleResumeRun(runId || runIdOrDir);
  };

  const handleDeleteSession = async (targetWs: string, runId: string, directory?: string) => {
    if (!tauriAvailable) return;
    try {
      const res = await transport.deleteRun(targetWs, runId, directory);
      setWorkspaceGroups((prev) =>
        prev.map((g) =>
          sameWorkspacePath(g.workspace, targetWs)
            ? { ...g, runs: g.runs.filter((r) => r.runId !== runId) }
            : g,
        ),
      );
      if (sameWorkspacePath(targetWs, workspacePath)) {
        setRecentRuns((prev) => prev.filter((r) => r.runId !== runId));
        setRunningRunIds((prev) => prev.filter((id) => id !== runId));
        if (res.wasActive || viewRef.current.runId === runId) {
          resetLiveView();
        }
      }
      showToast('已删除会话');
      void refreshWorkspaceGroups();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleRemoveWorkspace = (targetWs: string) => {
    const next = knownWsRef.current.filter((w) => !sameWorkspacePath(w, targetWs));
    knownWsRef.current = next;
    setKnownWorkspaces(next);
    writeKnownWorkspaces(next);
    void refreshWorkspaceGroups(next);
  };

  const handleToggleSessions = () => {
    if (!sessionsOpen && tauriAvailable) void refreshWorkspaceGroups();
    setSessionsOpen(!sessionsOpen);
  };

  const handleNewSession = async () => {
    if (!tauriAvailable) return;
    try {
      bridgeSession.current.assertReady();
      // Stateless switch to empty draft canvas: never emit session_reset or disturb other running sessions.
      snapshotLoadSeqRef.current++;
      resetLiveView();
      syncRunSubscription(null);
      showToast('已开启干净的新会话');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleSubmitLiveInput = async (text: string, targetId?: string) => {
    try {
      bridgeSession.current.assertReady();
      setTaskError('');
      const currentView = viewRef.current;
      const targetRunId = activeRunIdRef.current || currentView.runId || undefined;
      if (currentView.status === 'idle' || !targetRunId) {
        const loadSeq = ++snapshotLoadSeqRef.current;
        const res = await transport.startGoal(text, { detached: true });
        const createdId = res?.runId?.trim();
        if (createdId && loadSeq === snapshotLoadSeqRef.current) {
          setFocusedRunId(createdId);
          // Hydrate the freshly created run so events emitted before startGoal resolved are never lost.
          try {
            const snap = await transport.getRunSnapshot(createdId);
            if (loadSeq === snapshotLoadSeqRef.current && activeRunIdRef.current === createdId) {
              applyRunSnapshot(snap, createdId);
              syncRunSubscription(snap.runId || createdId, snap.lastSeq);
            }
          } catch {
            if (loadSeq === snapshotLoadSeqRef.current && !viewRef.current.runId) {
              viewRef.current.runId = createdId;
              scheduleViewFlush();
            }
            if (loadSeq === snapshotLoadSeqRef.current && activeRunIdRef.current === createdId) {
              syncRunSubscription(createdId);
            }
          }
        }
      } else if (currentView.status === 'running') {
        await transport.sendFromUser(text, targetId, targetRunId);
      } else {
        await transport.continueRun(text, {
          targetId,
          runId: targetRunId,
          ...(targetId ? { onlyTarget: true } : {}),
        });
      }
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
      return false;
    }
  };

  const handleReplyLiveQuestion = async (answer: string) => {
    try {
      bridgeSession.current.assertReady();
      const targetRunId = activeRunIdRef.current || viewRef.current.runId || undefined;
      await transport.replyQuestion(answer, targetRunId);
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
      return false;
    }
  };

  const handleStopLiveRun = async () => {
    try {
      const targetRunId = activeRunIdRef.current || viewRef.current.runId || undefined;
      await transport.stopRun('Stopped by user', targetRunId);
      showToast('已发送合作式停止请求');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const resolveCurrentCompactTarget = (): string | undefined => {
    const v = viewRef.current;
    const rId = rootId(v);
    const roomMember = resolveRoomMemberId(room, rId);
    if (roomMember && v.members[roomMember]?.status !== 'retired') return roomMember;
    if (room === 'dm') {
      const dmTarget = resolveDefaultDmTarget(v, preferences.autoFollowDmTarget, '');
      if (dmTarget) return dmTarget;
    }
    return rId ?? undefined;
  };

  const handleStopMinion = async (targetId: string) => {
    try {
      const targetRunId = activeRunIdRef.current || viewRef.current.runId || undefined;
      const res = await transport.stopMinion(targetId, 'Stopped by user', targetRunId);
      const label = actorLabel(viewRef.current, res.minionId || targetId);
      showToast(res.wasRunning ? `已请求停止 ${label}` : `${label} 当前未在运行`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleRetryMinion = async (targetId: string) => {
    try {
      bridgeSession.current.assertReady();
      setTaskError('');
      const targetRunId = activeRunIdRef.current || viewRef.current.runId || undefined;
      const res = await transport.retryMinion(targetId, targetRunId);
      showToast(`已原地重试 ${actorLabel(viewRef.current, res.minionId || targetId)}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleCompactMinion = async (targetId?: string, resumeAfter = false) => {
    try {
      bridgeSession.current.assertReady();
      const targetRunId = activeRunIdRef.current || viewRef.current.runId || undefined;
      const resolved = targetId || resolveCurrentCompactTarget();
      if (!resolved) {
        showToast('当前会话尚无可压缩的成员', true);
        return;
      }
      const res = await transport.compactMinion(resolved, { runId: targetRunId, resumeAfter });
      const label = actorLabel(viewRef.current, res.minionId || resolved);
      if (res.applied) {
        const delta = typeof res.before === 'number' && typeof res.after === 'number'
          ? `（${res.before} → ${res.after} 条）`
          : '';
        showToast(`已压缩 ${label} 上下文${delta}`);
      } else if (res.queued) {
        showToast(`${label} 正在执行，已预约在本步完成后压缩`);
      } else {
        showToast(`${label} 暂无需压缩${res.reason ? `：${res.reason}` : ''}`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleExportSession = async (runId: string, directory?: string) => {
    try {
      bridgeSession.current.assertReady();
      const suggested = `${runId}.clawrun.json`;
      if (tauriAvailable) {
        const outputPath = await transport.pickSaveFile(suggested);
        if (!outputPath) return;
        const res = await transport.exportRunArchive({ runId, directory, outputPath });
        showToast(`已导出会话至 ${res.path || outputPath}`);
      } else {
        const res = await transport.exportRunArchive({ runId, directory });
        if (!res.archive) return;
        const blob = new Blob([JSON.stringify(res.archive, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = res.suggestedName || suggested;
        a.click();
        URL.revokeObjectURL(url);
        showToast(`已导出会话 ${res.suggestedName || suggested}`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleImportSession = async () => {
    try {
      bridgeSession.current.assertReady();
      const filePath = await transport.pickOpenFile();
      if (!filePath) return;
      const summary = await transport.importRunArchive({ filePath });
      const importedRunId = summary.run?.runId ?? '';
      showToast(`已导入会话：${importedRunId || '完成'}`);
      void refreshWorkspaceGroups();
      if (importedRunId) {
        await handleResumeRun(importedRunId);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleResumeRun = async (runIdOrDir: string) => {
    const target = runIdOrDir.trim();
    if (!target) return;
    const loadSeq = ++snapshotLoadSeqRef.current;
    try {
      bridgeSession.current.assertReady();
      setSwitchingSession(true);
      const snap = await transport.getRunSnapshot(target);
      if (loadSeq !== snapshotLoadSeqRef.current) return;
      applyRunSnapshot(snap, target);
      syncRunSubscription(snap.runId || target, snap.lastSeq);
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
  };

  const handleSwitchProfile = async (id: string) => {
    try {
      const updated = await transport.switchModelProfile(id, {
        syncAllModels: preferences.syncAllModelsOnProfileSwitch,
      });
      showToast(`已切换模型方案：${updated.name}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleToggleSound = useCallback(() => {
    const next = !preferences.dmSoundEnabled;
    updatePreferences({ dmSoundEnabled: next });
    if (next) playDmChime(true);
    showToast(next ? '已开启私聊提示音' : '已静音私聊提示音');
  }, [preferences.dmSoundEnabled, showToast, updatePreferences]);

  const handleUpdateLimits = async (patch: LimitsConfig, persist: boolean) => {
    if (!tauriAvailable) {
      setLimits((prev) => ({
        ...prev,
        ...patch,
        limits: { ...prev.limits, ...patch.limits },
      }));
      return;
    }
    try {
      const next = await transport.updateLimitsConfig(patch, persist);
      setLimits(next);
      showToast(persist ? '运行与请求重试设置已保存至 limits.json' : '运行与请求重试设置已在当前会话生效');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleToggleResource = async (kind: 'plugin' | 'mcp' | 'skill', id: string) => {
    try {
      const res = await transport.toggleResource(kind, id);
      if (res.resources) setResources(res.resources);
      showToast(`${id} 已${res.enabled ? '启用' : '禁用'}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleReloadResources = async () => {
    try {
      const res = await transport.reloadResources();
      if (res) setResources(res);
      showToast('已热重载配置、模型与扩展');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleExportTrace = async (outputPath?: string) => {
    try {
      const targetRunId = activeRunIdRef.current || viewRef.current.runId || undefined;
      const res = await transport.exportTraceReport(outputPath, targetRunId);
      showToast(`轨迹报告已导出：${res.path}`);
      await transport.openPathExternal(res.path);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };
  const handleRunSlashCommand = async (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('/')) return;

    // Direct `/skill:<name> [task]` invocation
    if (trimmed.toLowerCase().startsWith('/skill:')) {
      if (!tauriAvailable) {
        showToast('调用技能需要在 Tauri 桌面环境中运行', true);
        return;
      }
      const rest = trimmed.slice('/skill:'.length).trim();
      const sp = rest.indexOf(' ');
      const skillName = sp >= 0 ? rest.slice(0, sp).trim() : rest;
      const taskText = sp >= 0 ? rest.slice(sp + 1).trim() : '';
      if (!skillName) {
        setModal('resources');
        return;
      }
      try {
        const expandedPrompt = await transport.expandSkillCommand(skillName, taskText || undefined);
        if (await handleSubmitLiveInput(expandedPrompt)) {
          showToast(`已展开技能 /skill:${skillName} 并发送`);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
      return;
    }

    const sp = trimmed.indexOf(' ');
    const head = (sp >= 0 ? trimmed.slice(1, sp) : trimmed.slice(1)).trim().toLowerCase();
    const arg = sp >= 0 ? trimmed.slice(sp + 1).trim() : '';
    const builtin = findBuiltinCommand(head);

    if (builtin) {
      switch (builtin.name) {
        case 'model':
          if (!arg) {
            setModal('models');
          } else {
            await handleSwitchProfile(arg);
          }
          return;
        case 'compact': {
          const sub = arg.trim().toLowerCase();
          if (sub === 'config' || sub === 'settings') {
            setModal('compact');
            return;
          }
          if (!tauriAvailable) {
            setModal('compact');
            return;
          }
          let target: string | undefined;
          if (arg && sub !== 'now') {
            const needle = arg.replace(/^@/, '').trim().toLowerCase();
            const v = viewRef.current;
            const found = v.order.find((id) => {
              const m = v.members[id];
              return m && (id.toLowerCase() === needle || m.name.toLowerCase() === needle || actorLabel(v, id).toLowerCase() === needle);
            });
            target = found ?? arg.replace(/^@/, '').trim();
          }
          await handleCompactMinion(target);
          return;
        }
        case 'budget': {
          if (!arg) {
            setModal('budget');
            return;
          }
          const parsed = parseBudgetCommandArg(arg);
          if (parsed.error) {
            showToast(parsed.error, true);
            return;
          }
          const patch = parsed.patch && Object.keys(parsed.patch).length > 0 ? parsed.patch : limits;
          await handleUpdateLimits(patch, Boolean(parsed.persist));
          return;
        }
        case 'new':
          if (!tauriAvailable) {
            showToast('新建实时会话需要在 Tauri 桌面环境中运行', true);
            return;
          }
          if (arg) {
            try {
              bridgeSession.current.assertReady();
              const loadSeq = ++snapshotLoadSeqRef.current;
              resetLiveView();
              const res = await transport.startGoal(arg, { detached: true });
              const createdId = res?.runId?.trim();
              if (createdId && loadSeq === snapshotLoadSeqRef.current) {
                setFocusedRunId(createdId);
                try {
                  const snap = await transport.getRunSnapshot(createdId);
                  if (loadSeq === snapshotLoadSeqRef.current && activeRunIdRef.current === createdId) {
                    applyRunSnapshot(snap, createdId);
                    syncRunSubscription(snap.runId || createdId, snap.lastSeq);
                  }
                } catch {
                  if (loadSeq === snapshotLoadSeqRef.current && !viewRef.current.runId) {
                    viewRef.current.runId = createdId;
                    scheduleViewFlush();
                  }
                  if (loadSeq === snapshotLoadSeqRef.current && activeRunIdRef.current === createdId) {
                    syncRunSubscription(createdId);
                  }
                }
              }
              void refreshWorkspaceGroups();
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err), true);
            }
          } else {
            await handleNewSession();
          }
          return;
        case 'resume':
          if (!arg) {
            if (tauriAvailable) {
              void transport.listRecentRuns().then((r) => setRecentRuns(r)).catch(() => {});
            }
            setModal('runs');
          } else {
            await handleResumeRun(arg);
          }
          return;
        case 'stop':
          await handleStopLiveRun();
          return;
        case 'workspace':
          if (!tauriAvailable) {
            showToast('切换本地目录需要在 Tauri 桌面环境中运行', true);
            return;
          }
          await handlePickWorkspace();
          return;
        case 'sessions':
          handleToggleSessions();
          return;
        case 'crew':
          toggleRail();
          return;
        case 'group':
          setRoom('team');
          return;
        case 'stats':
          setRoom('ledger');
          return;
        case 'files':
          setDrawerTab('diff');
          setPanelOpen(true);
          if (mode === 'live' && !selectedFilePath && touchedFiles[0]) {
            void loadLiveFileDiff(touchedFiles[0].path);
          }
          return;
        case 'preview':
          setDrawerTab('preview');
          setPanelOpen(true);
          if (mode === 'live') autoPickLivePreviewFile();
          return;
        case 'trace':
          if (!tauriAvailable) {
            setDrawerTab('trace');
            setPanelOpen(true);
            return;
          }
          await handleExportTrace(arg || undefined);
          return;
        case 'plugins':
          if (!arg) setModal('resources');
          else await handleToggleResource('plugin', arg);
          return;
        case 'mcp':
          if (!arg) setModal('resources');
          else await handleToggleResource('mcp', arg);
          return;
        case 'skills':
          if (!arg) setModal('resources');
          else await handleToggleResource('skill', arg);
          return;
        case 'reload':
          await handleReloadResources();
          return;
        case 'demo':
          handleSwitchMode(mode === 'demo' ? 'live' : 'demo');
          return;
        case 'prefs':
          setModal('preferences');
          return;
        case 'update':
          setModal('about');
          void runUpdateCheck(false);
          return;
        case 'help':
          setModal('help');
          return;
      }
    }

    // Check plugin-registered slash commands
    const pluginCmd = pluginCommands.find(
      (c) => c.name.toLowerCase() === head || c.aliases?.some((a) => a.toLowerCase() === head),
    );
    if (pluginCmd && tauriAvailable) {
      try {
        const res = await transport.runPluginCommand(pluginCmd.name, arg);
        if (res.limits) setLimits(res.limits);
        const msg = [res.output, ...res.notifications].filter(Boolean).join(' · ');
        showToast(msg || `已执行 /${pluginCmd.name}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
      return;
    }

    showToast(`未知命令 /${head}，输入 /help 查看所有可用命令`, true);
  };

  const handleOpenLiveFile = (path: string) => {
    setDrawerTab('diff');
    setPanelOpen(true);
    void loadLiveFileDiff(path);
  };

  const handleOpenDemoFile = (idx: number) => {
    setDemoFileIdx(idx);
    setDrawerTab('diff');
    setPanelOpen(true);
  };

  const handleSwitchMode = (nextMode: AppMode) => {
    if (nextMode !== 'demo') setDemoPlaying(false);
    setMode(nextMode);
    setRoom('dm');
    if (nextMode === 'demo') {
      setDrawerTab('preview');
    } else {
      setDrawerTab('diff');
    }
  };

  const autoPickLivePreviewFile = useCallback(() => {
    if (previewFile || previewError || touchedFiles.length === 0) return;
    const preferred =
      touchedFiles.find((f) => /\.(html?|svg)$/i.test(f.path)) ??
      touchedFiles.find((f) => /\.(md|markdown|json|css|tsx?|jsx?|txt)$/i.test(f.path));
    if (preferred) void loadLivePreviewFile(preferred.path);
  }, [previewFile, previewError, touchedFiles, loadLivePreviewFile]);

  function togglePanel() {
    rememberPaneTrigger();
    if (!panelOpen && mode === 'live') {
      if (drawerTab === 'diff' && !selectedFilePath && touchedFiles[0]) void loadLiveFileDiff(touchedFiles[0].path);
      if (drawerTab === 'preview') autoPickLivePreviewFile();
    }
    setPanelOpen(!panelOpen);
  }
  const hasFiles = mode === 'demo' ? demoStep >= 2 : touchedFiles.length > 0;
  const unreadTotal = Object.values(unreadByRoom).reduce((sum, n) => sum + n, 0);
  const hasPendingAsk = mode === 'demo' ? demoStep === 3 : view.status === 'waiting' && Boolean(view.question);

  return (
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
        railOpen={railVisible}
        sessionsOpen={sessionsOpen}
        unreadTotal={unreadTotal}
        hasPendingAsk={hasPendingAsk}
        soundEnabled={preferences.dmSoundEnabled}
        theme={preferences.theme}
        appearance={preferences.appearance}
        preferencesOpen={modal === 'preferences'}
        appVersion={appVersion}
        hasUpdate={Boolean(updateInfo?.updateAvailable)}
        latestVersion={updateInfo?.latestVersion}
        aboutOpen={modal === 'about'}
        onSelectTheme={(theme) => updatePreferences({ theme })}
        onSelectAppearance={(appearance) => updatePreferences({ appearance })}
        onToggleSound={handleToggleSound}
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
        demoStep={demoStep}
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
        onOpenLan={() => { setLanDialogOpen(true); void runLanRpc('getLanStatus').catch(() => {}); }}
        onJumpToAsker={() => {
          setSessionsOpen(false);
          setRoom('dm');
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
      <main className="workspace-grid">
        {narrow && (railVisible || panelOpen) && <button className="pane-shade" aria-label="收起面板" onClick={closePanes} />}
        <SessionRail
          mode={mode}
          view={view}
          activeWorkspace={workspacePath}
          groups={workspaceGroups}
          runningRunIds={runningRunIds}
          tauriAvailable={tauriAvailable}
          onClose={() => setSessionsOpen(false)}
          onNewSessionInWorkspace={(ws) => {
            setSessionsOpen(false);
            void handleNewSessionInWorkspace(ws);
          }}
          onSelectSession={(ws, runIdOrDir, runId) => {
            setSessionsOpen(false);
            void handleSelectSessionInWorkspace(ws, runIdOrDir, runId);
          }}
          onDeleteSession={(ws, runId, dir) => void handleDeleteSession(ws, runId, dir)}
          onExportSession={(runId, dir) => void handleExportSession(runId, dir)}
          onImportSession={() => void handleImportSession()}
          onAddWorkspace={() => void handlePickWorkspace()}
          onRemoveWorkspace={handleRemoveWorkspace}
          onRefreshGroups={() => void refreshWorkspaceGroups()}
        />

        <LeftRail
          key={`${mode}:${activeRunId || view.runId || ''}`}
          demoFollowUps={demoFollowUps}
          mode={mode}
          view={view}
          profiles={profiles}
          touchedFiles={touchedFiles}
          room={room}
          unreadByRoom={unreadByRoom}
          panelOpen={panelOpen}
          drawerTab={drawerTab}
          selectedFilePath={selectedFilePath}
          demoStep={demoStep}
          demoAnswerText={demoAnswerText}
          demoOpted={demoOpted}
          demoFileIdx={demoFileIdx}
          active={active}
          onSelectRoom={id => { setRoom(id); if (narrow) setRailOpen(false); }}
          onSelectLiveFile={handleOpenLiveFile}
          onSelectDemoFile={handleOpenDemoFile}
          onStopMinion={tauriAvailable && !disconnected ? handleStopMinion : undefined}
          onRetryMinion={tauriAvailable && !disconnected ? handleRetryMinion : undefined}
        />

        {railVisible && !narrow && <PaneGrip side="rail" />}
        <ChatPane
          mode={mode}
          view={view}
          revision={viewTick}
          room={room}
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
          profiles={profiles}
          recentRuns={recentRuns}
          limits={limits}
          resources={resources}
          pluginCommands={pluginCommands}
          tauriAvailable={tauriAvailable}
          demoStep={demoStep}
          demoOption={demoOption}
          demoOpted={demoOpted}
          demoDraft={demoDraft}
          demoAnswerText={demoAnswerText}
          demoFollowUps={demoFollowUps}
          onSelectRoom={setRoom}
          onOpenLiveFile={handleOpenLiveFile}
          onOpenDemoFile={handleOpenDemoFile}
          onOpenPreview={() => {
            setDrawerTab('preview');
            setPanelOpen(true);
            setDemoMenu(demoStep === 3 && Boolean(demoOption));
            setDemoOld(false);
            setDemoWide(false);
          }}
          onSelectDemoOption={(idx) => {
            setDemoOption(idx);
            setDemoOld(false);
            setDemoWide(false);
            setDemoMenu(Boolean(idx));
            if (panelOpen) setDrawerTab('preview');
          }}
          onChangeDemoDraft={setDemoDraft}
          onSubmitDemoAnswer={() => {
            setDemoDecision({ id: demoOption, note: demoDraft.trim() });
            goDemoStep(4, true);
          }}
          onSubmitDemoFollowUp={(text, targetRoom, toIdx) => {
            setDemoFollowUps((prev) => [
              ...prev,
              { t: DEMO_TIMES[demoStep] ?? '02:04', text, room: targetRoom, toIdx },
            ]);
          }}
          onSubmitLiveInput={handleSubmitLiveInput}
          onRunSlashCommand={handleRunSlashCommand}
          onReplyLiveQuestion={handleReplyLiveQuestion}
          onStopLiveRun={handleStopLiveRun}
          onStopMinion={handleStopMinion}
          onRetryMinion={handleRetryMinion}
          onCompactMinion={handleCompactMinion}
          onResumeRun={handleResumeRun}
          onOpenModal={(k) => setModal(k)}
          onSwitchMode={handleSwitchMode}
        />

        {panelOpen && <WorkDrawer
          key={workspacePath}
          onFindMessages={path => { setRoom('team'); setFileSearch({ path }); if (narrow) setPanelOpen(false); }}
          mode={mode}
          view={view}
          tab={drawerTab}
          touchedFiles={touchedFiles}
          selectedFilePath={selectedFilePath}
          fileDiff={fileDiff}
          fileDiffLoading={fileDiffLoading}
          previewFile={previewFile}
          previewLoading={previewLoading}
          previewError={previewError}
          demoStep={demoStep}
          demoOption={demoOption}
          demoOpted={demoOpted}
          demoAnswerText={demoAnswerText}
          demoFileIdx={demoFileIdx}
          demoOld={demoOld}
          demoWide={demoWide}
          demoDay={demoDay}
          demoMenu={demoMenu}
          onSelectTab={(t) => {
            setDrawerTab(t);
            setPanelOpen(true);
            if (mode === 'live' && t === 'diff' && !selectedFilePath && touchedFiles[0]) {
              void loadLiveFileDiff(touchedFiles[0].path);
            } else if (mode === 'live' && t === 'preview') {
              autoPickLivePreviewFile();
            }
          }}
          onClose={() => { setPanelOpen(false); paneTrigger.current?.focus(); }}
          onSelectLiveFile={handleOpenLiveFile}
          onRefreshLiveDiff={() => {
            void refreshGitFiles();
            const target = selectedFilePath || touchedFiles[0]?.path;
            if (target) void loadLiveFileDiff(target);
          }}
          onLoadPreviewFile={(p: string, refresh?: boolean) => void loadLivePreviewFile(p, refresh)}
          onExportTrace={() => void handleExportTrace()}
          onSelectDemoFile={handleOpenDemoFile}
          onToggleDemoOld={(v) => {
            setDemoOld(v);
            setDemoMenu(false);
          }}
          onToggleDemoWide={(v) => {
            setDemoWide(v);
            setDemoMenu(false);
          }}
          onToggleDemoDay={() => setDemoDay((v) => !v)}
          onToggleDemoMenu={() => setDemoMenu((v) => !v)}
        />}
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
        demoStep={demoStep}
        demoPlaying={demoPlaying}
        onSelectDemoStep={(s) => goDemoStep(s)}
        onToggleDemoPlay={() => {
          if (demoPlaying) {
            if (demoTimerRef.current !== null) {
              window.clearTimeout(demoTimerRef.current);
              demoTimerRef.current = null;
            }
            setDemoPlaying(false);
          } else {
            goDemoStep(demoStep >= 5 || demoStep === 3 ? 0 : demoStep + 1, true);
          }
        }}
        onOpenModal={(k) => {
          if (k === 'runs' && tauriAvailable) {
            void transport
              .listRecentRuns()
              .then((r) => setRecentRuns(r))
              .catch(() => {});
          }
          setModal(k);
        }}
        onSwitchMode={handleSwitchMode}
      />

      <LanAccessDialog open={lanDialogOpen} status={lanStatus} busy={lanBusy} error={lanError}
        onClose={() => setLanDialogOpen(false)}
        onStart={async () => { await runLanRpc('startLan'); }}
        onStop={async () => { await runLanRpc('stopLan'); }}
        onRefresh={async () => { await runLanRpc('getLanStatus'); }}
        onRotatePairing={async () => { await runLanRpc('rotateLanPairing'); }}
        onRevokeClient={async clientId => { await runLanRpc('revokeLanClient', { clientId }); }} />

      {modal === 'models' && <Suspense fallback={<div className="toast" role="status">正在打开模型配置…</div>}><ModelConfigModal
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

      {modal === 'compact' && (
        <CompactModal
          key={workspacePath}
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
          preferences={preferences}
          onUpdate={updatePreferences}
          onReset={() => {
            resetPreferences();
            showToast('已恢复默认偏好设置');
          }}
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
        open={modal === 'compact' || modal === 'about' || modal === 'preferences' ? null : modal}
        recentRuns={recentRuns}
        limits={limits}
        resources={resources}
        pluginCommands={pluginCommands}
        soundEnabled={preferences.dmSoundEnabled}
        onToggleSound={handleToggleSound}
        onClose={() => setModal(null)}
        onResumeRun={handleResumeRun}
        onDeleteRun={(runId, dir) => handleDeleteSession(workspacePath, runId, dir)}
        onUpdateLimits={handleUpdateLimits}
        onToggleResource={handleToggleResource}
        onReloadResources={handleReloadResources}
        onRunSlashCommand={handleRunSlashCommand}
      />

      {palette && <CommandPalette sessions={palette === 'sessions'} groups={workspaceGroups}
        onClose={() => setPalette(null)} onCommand={handleRunSlashCommand}
        onSelect={(ws, id) => { handleSwitchMode('live'); void handleSelectSessionInWorkspace(ws, id, id); }} />}
      {toast && <div role="status" className={`toast ${toast.err ? 'err' : ''}`}>{toast.text}</div>}
    </div>
  );
}

export default App;
