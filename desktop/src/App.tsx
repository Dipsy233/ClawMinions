import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { initialView, type ConvItem, type RunView, reduce, rootId, syncPricingView, hydrateFromState, type Prices } from '@claw-view';
import { TopBar } from './components/TopBar';
import { NavDock } from './components/NavDock';
import { SessionRail } from './components/SessionRail';
import { LeftRail } from './components/LeftRail';
import { ChatPane, type DemoFollowUp } from './components/ChatPane';
import { WorkDrawer } from './components/WorkDrawer';
import { FooterBar } from './components/FooterBar';
import { CompactModal } from './components/CompactModal';
import { Modals } from './components/Modals';
import { ModelConfigModal } from './components/ModelConfigModal';
import { isTauriRuntime, transport } from './lib/transport';
import { BridgeSession } from './lib/bridgeSession';
import { isDmSoundEnabled, playDmChime, setDmSoundEnabled } from './lib/sound';
import { countRoomUnread, dedupeViewItems } from './lib/chatModel';
import { collectTouchedFiles } from './lib/format';
import { findBuiltinCommand, parseBudgetCommandArg } from './lib/slashCommands';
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
  WorkspaceFilePayload,
  WorkspaceRunGroup,
} from './types/bridge';

const KNOWN_WS_STORAGE_KEY = 'clawminions.desktop.knownWorkspaces';
const NARROW_WINDOW = '(max-width: 1024px)';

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
  const [railOpen, setRailOpen] = useState(true);
  const [panelOpen, setPanelOpen] = useState(false);
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW_WINDOW).matches);
  const railVisible = railOpen && !(narrow && panelOpen);

  useEffect(() => {
    const query = window.matchMedia(NARROW_WINDOW);
    const updateWidth = () => setNarrow(query.matches);
    query.addEventListener('change', updateWidth);
    return () => query.removeEventListener('change', updateWidth);
  }, []);

  const toggleRail = () => {
    if (narrow && panelOpen) setPanelOpen(false);
    setRailOpen(!railVisible);
  };
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('diff');
  const [room, setRoom] = useState<string>('dm');
  const [windowMaximized, setWindowMaximized] = useState(false);
  const [modal, setModal] = useState<ModalKind>(null);
  const [toast, setToast] = useState<{ text: string; err?: boolean } | null>(null);

  // Animation ticker (240ms spinner & kaomoji blink)
  const [frame, setFrame] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Live bridge state
  const viewRef = useRef<RunView>(initialView());
  const pricesRef = useRef<Prices>({});
  const [viewTick, setViewTick] = useState(0);
  const flushTimerRef = useRef<number | null>(null);

  // Per-room read tracking for authentic IM unread badges
  const [seenSeqByRoom, setSeenSeqByRoom] = useState<Record<string, number>>({});
  const [replayFloorSeq, setReplayFloorSeq] = useState<number>(-1);
  const [seenDemoStepByRoom, setSeenDemoStepByRoom] = useState<Record<string, number>>({ dm: 3 });

  const [bridgeConnected, setBridgeConnected] = useState(false);
  const [bridgeError, setBridgeError] = useState<string | null>(null);
  const [workspacePath, setWorkspacePath] = useState('');
  const [projectName, setProjectName] = useState('');
  const [globalModelsDir, setGlobalModelsDir] = useState('');
  const [projectModelsDir, setProjectModelsDir] = useState('');
  const [profiles, setProfiles] = useState<ModelProfileInfo[]>([]);
  const [limits, setLimits] = useState<LimitsConfig>(DEFAULT_DESKTOP_LIMITS);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(isDmSoundEnabled);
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

  // Live diff & preview state
  const [selectedFilePath, setSelectedFilePath] = useState('');
  const [fileDiff, setFileDiff] = useState<FileDiffPayload | null>(null);
  const [fileDiffLoading, setFileDiffLoading] = useState(false);
  const [previewFile, setPreviewFile] = useState<WorkspaceFilePayload | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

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

  const showToast = useCallback((text: string, err = false) => {
    setToast({ text, err });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 4200);
    return () => window.clearTimeout(id);
  }, [toast]);

  const scheduleViewFlush = useCallback(() => {
    if (flushTimerRef.current !== null) return;
    flushTimerRef.current = window.setTimeout(() => {
      flushTimerRef.current = null;
      setViewTick((t) => t + 1);
    }, 40);
  }, []);

  const resetLiveView = useCallback(() => {
    viewRef.current = initialView();
    syncPricingView(viewRef.current, pricesRef.current);
    setViewTick((t) => t + 1);
    setRoom('dm');
    setSeenSeqByRoom({});
    setReplayFloorSeq(-1);
  }, []);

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

  const loadLiveFileDiff = useCallback(
    async (path: string) => {
      if (!tauriAvailable || !path) return;
      setSelectedFilePath(path);
      setFileDiffLoading(true);
      try {
        const res = await transport.getFileDiff(path);
        setFileDiff(res);
      } catch (err) {
        setFileDiff({
          path,
          op: 'M',
          isDiff: false,
          lines: [`读取差异失败: ${err instanceof Error ? err.message : String(err)}`],
        });
      } finally {
        setFileDiffLoading(false);
      }
    },
    [tauriAvailable],
  );

  const loadLivePreviewFile = useCallback(
    async (path: string) => {
      if (!tauriAvailable || !path) return;
      setPreviewLoading(true);
      try {
        const res = await transport.readWorkspaceFile(path);
        setPreviewFile(res);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      } finally {
        setPreviewLoading(false);
      }
    },
    [tauriAvailable, showToast],
  );

  // Connect to Tauri bridge on mount
  useEffect(() => {
    if (!tauriAvailable) return;
    let cancelled = false;

    const lastStderrRef = { line: '' };

    const unFrame = transport.onFrame((frameMsg) => {
      if (cancelled) return;
      if (frameMsg.type === 'ready') {
        const p = frameMsg.payload;
        setBridgeConnected(false);
        setBridgeError(null);
        setWorkspacePath(p.workspace);
        setProjectName(p.projectName);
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

        void bridgeSession.current.restore((runId) => transport.switchSessionToRun(runId))
          .then((restored) => {
            if (cancelled || !restored) return;
            setBridgeConnected(true);
            setRoom('dm');
            void refreshGitFiles();
            void refreshWorkspaceGroups(nextKnown);
          })
          .catch((err) => {
            if (cancelled) return;
            const message = `恢复会话失败：${err instanceof Error ? err.message : String(err)}`;
            setBridgeError(message);
            showToast(message, true);
          });
      } else if (frameMsg.type === 'session_reset') {
        resetLiveView();
      } else if (frameMsg.type === 'models_updated') {
        pricesRef.current = frameMsg.models ?? {};
        syncPricingView(viewRef.current, pricesRef.current);
        setProfiles(frameMsg.profiles ?? []);
        if (frameMsg.limits) setLimits(frameMsg.limits);
        if (frameMsg.resources !== undefined) setResources(frameMsg.resources);
        if (frameMsg.pluginCommands) setPluginCommands(frameMsg.pluginCommands);
        scheduleViewFlush();
      } else if (frameMsg.type === 'events_batch') {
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
      } else if (frameMsg.type === 'background_runs') {
        setRunningRunIds(frameMsg.runningRunIds ?? []);
      } else if (frameMsg.type === 'event') {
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
        if (
          !frameMsg.replay &&
          frameMsg.event.type === 'tool.complete' &&
          (frameMsg.event.data?.name === 'workspace.write' ||
            frameMsg.event.data?.name === 'workspace.edit' ||
            frameMsg.event.data?.name === 'write' ||
            frameMsg.event.data?.name === 'edit')
        ) {
          void refreshGitFiles();
        }
        if (
          !frameMsg.replay &&
          (frameMsg.event.type === 'runtime.start' ||
            frameMsg.event.type === 'runtime.complete' ||
            frameMsg.event.type === 'runtime.stop')
        ) {
          void refreshGitFiles();
          void transport
            .listRecentRuns()
            .then((runs) => setRecentRuns(runs))
            .catch(() => {});
          void refreshWorkspaceGroups();
        }
      } else if (frameMsg.type === 'state') {
        hydrateFromState(viewRef.current, frameMsg.state);
        scheduleViewFlush();
      } else if (frameMsg.type === 'bridge_error') {
        setBridgeError(frameMsg.error);
        showToast(frameMsg.error, true);
      }
    });

    const unErr = transport.onStderr((line) => {
      lastStderrRef.line = line;
      if (line.includes('fatal error') || line.includes('Error:')) {
        setBridgeError(line);
        showToast(line, true);
      }
    });

    const unExit = transport.onExit(() => {
      if (cancelled) return;
      setBridgeConnected(false);
      bridgeSession.current.disconnect();
      setBridgeError((prev) => prev || lastStderrRef.line || '后台运行时进程已退出，请点击重新连接');
    });

    void (async () => {
      try {
        await transport.init();
        const defWs = await transport.getDefaultWorkspace();
        if (cancelled) return;
        setWorkspacePath(defWs);
        setBridgeError(null);
        await transport.startBridge(defWs);
      } catch (err) {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : String(err);
          setBridgeError(msg);
          showToast(msg, true);
        }
      }
    })();

    return () => {
      cancelled = true;
      unFrame();
      unErr();
      unExit();
    };
  }, [tauriAvailable, scheduleViewFlush, resetLiveView, refreshGitFiles, rememberWorkspace, refreshWorkspaceGroups, showToast]);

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

  // Only tick spinner & elapsed timer when work is actually active (avoids idle re-renders)
  const shouldTick =
    mode === 'demo'
      ? demoStep !== 3 && demoStep !== 5
      : view.status === 'running' || (tauriAvailable && !bridgeConnected && !bridgeError);

  useEffect(() => {
    if (!shouldTick) return;
    const id = window.setInterval(() => {
      setFrame((f) => f + 1);
      setNowMs(Date.now());
    }, 240);
    return () => window.clearInterval(id);
  }, [shouldTick]);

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

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      if (sessionsOpen) {
        if (e.key === 'Escape') setSessionsOpen(false);
        return;
      }

      if (modal && e.key !== 'Escape') return;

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
      const isInput = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA');

      if (e.key === 'Escape') {
        if (modal) {
          setModal(null);
          return;
        }
        if (isInput) {
          target.blur();
          return;
        }
        if (panelOpen) setPanelOpen(false);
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
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, modal, room, panelOpen, sessionsOpen, demoStep, goDemoStep]);

  // Resizer for right drawer
  const onDividerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');
  };
  const onDividerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    // The CSS clamp also applies after a window resize or rail toggle.
    const width = Math.round(window.innerWidth - e.clientX);
    document.documentElement.style.setProperty('--drawer-width', `${width}px`);
  };
  const onDividerLostCapture = () => {
    document.body.classList.remove('resizing');
  };
  const onDividerDoubleClick = () => {
    document.documentElement.style.removeProperty('--drawer-width');
  };

  /* ---------------- Live Actions ---------------- */
  const handleReconnectBridge = async () => {
    if (!tauriAvailable) return;
    const target = workspacePath || (await transport.getDefaultWorkspace());
    if (!target) return;
    try {
      setBridgeConnected(false);
      setBridgeError(null);
      bridgeSession.current.begin(viewRef.current.runId || bridgeSession.current.pendingRun);
      resetLiveView();
      await transport.startBridge(target);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setBridgeError(msg);
      showToast(msg, true);
    }
  };

  const switchWorkspaceTo = async (targetPath: string, resumeRunIdOrDir?: string) => {
    const trimmed = targetPath.trim();
    if (!trimmed) return;
    rememberWorkspace(trimmed);
    bridgeSession.current.begin(resumeRunIdOrDir ?? null);
    try {
      setBridgeConnected(false);
      setBridgeError(null);
      resetLiveView();
      setSelectedFilePath('');
      setFileDiff(null);
      setPreviewFile(null);
      await transport.startBridge(trimmed);
      if (!resumeRunIdOrDir) {
        showToast(`已切换工作区：${trimmed}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setBridgeError(msg);
      showToast(msg, true);
    }
  };

  const handlePickWorkspace = async () => {
    const picked = await transport.pickWorkspaceFolder(workspacePath);
    if (!picked) return;
    if (sameWorkspacePath(picked, workspacePath)) {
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
    if (sameWorkspacePath(targetWs, workspacePath) && runId && viewRef.current.runId === runId) {
      return;
    }
    if (!sameWorkspacePath(targetWs, workspacePath)) {
      await switchWorkspaceTo(targetWs, runIdOrDir);
      return;
    }
    await handleResumeRun(runIdOrDir);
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
      await transport.startNewSession();
      resetLiveView();
      showToast('已开启干净的新会话');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleSubmitLiveInput = async (text: string, targetId?: string) => {
    try {
      bridgeSession.current.assertReady();
      // State frames arrive before the restore response; React's batched
      // render may still hold the previous view when the input is submitted.
      const currentView = viewRef.current;
      if (currentView.status === 'idle') {
        await transport.startGoal(text);
      } else if (currentView.status === 'running') {
        await transport.sendFromUser(text, targetId);
      } else {
        await transport.continueRun(text, { targetId });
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
      await transport.replyQuestion(answer);
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
      return false;
    }
  };

  const handleStopLiveRun = async () => {
    try {
      await transport.stopRun('Stopped by user');
      showToast('已发送合作式停止请求');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleResumeRun = async (runIdOrDir: string) => {
    try {
      bridgeSession.current.assertReady();
      await transport.switchSessionToRun(runIdOrDir);
      setRoom('dm');
      void refreshGitFiles();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleSwitchProfile = async (id: string) => {
    try {
      const updated = await transport.switchModelProfile(id);
      showToast(`已切换模型方案：${updated.name}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleToggleSound = useCallback(() => {
    setSoundEnabled((prev) => {
      const next = !prev;
      setDmSoundEnabled(next);
      if (next) playDmChime(true);
      showToast(next ? '已开启私聊提示音' : '已静音私聊提示音');
      return next;
    });
  }, [showToast]);

  const handleUpdateLimits = async (patch: LimitsConfig, persist: boolean) => {
    if (!tauriAvailable) {
      setLimits((prev) => ({
        ...prev,
        ...patch,
        limits: { ...prev.limits, ...patch.limits },
      }));
      showToast('预览模式已暂存请求重试与预算设置（桌面实机中将写入 limits.json）');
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
      const res = await transport.exportTraceReport(outputPath);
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
        case 'compact':
          setModal('compact');
          return;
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
              await transport.startNewSession(arg);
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
    if (previewFile || touchedFiles.length === 0) return;
    const preferred =
      touchedFiles.find((f) => /\.(html?|svg)$/i.test(f.path)) ??
      touchedFiles.find((f) => /\.(md|markdown|json|css|tsx?|jsx?|txt)$/i.test(f.path));
    if (preferred) void loadLivePreviewFile(preferred.path);
  }, [previewFile, touchedFiles, loadLivePreviewFile]);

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
        soundEnabled={soundEnabled}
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
        bridgeError={bridgeError}
        onTogglePanel={() => {
          setPanelOpen((prev) => {
            const next = !prev;
            if (next && mode === 'live') {
              if (drawerTab === 'diff' && !selectedFilePath && touchedFiles[0]) {
                void loadLiveFileDiff(touchedFiles[0].path);
              } else if (drawerTab === 'preview') {
                autoPickLivePreviewFile();
              }
            }
            return next;
          });
        }}
        onPickWorkspace={() => void handlePickWorkspace()}
        onNewSession={() => void handleNewSession()}
        onJumpToAsker={() => {
          setSessionsOpen(false);
          setRoom('dm');
        }}
        onMaximizedChange={setWindowMaximized}
      />

      <main className="workspace-grid">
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
          onAddWorkspace={() => void handlePickWorkspace()}
          onRemoveWorkspace={handleRemoveWorkspace}
          onRefreshGroups={() => void refreshWorkspaceGroups()}
        />

        <LeftRail
          key={`${mode}:${view.runId ?? ''}`}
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
          frame={frame}
          nowMs={nowMs}
          onSelectRoom={setRoom}
          onSelectLiveFile={handleOpenLiveFile}
          onSelectDemoFile={handleOpenDemoFile}
        />

        <ChatPane
          mode={mode}
          view={view}
          room={room}
          touchedFiles={touchedFiles}
          frame={frame}
          nowMs={nowMs}
          workspacePath={workspacePath}
          profiles={profiles}
          recentRuns={recentRuns}
          limits={limits}
          resources={resources}
          pluginCommands={pluginCommands}
          tauriAvailable={tauriAvailable}
          bridgeError={bridgeError}
          onReconnectBridge={() => void handleReconnectBridge()}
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
          onResumeRun={handleResumeRun}
          onOpenModal={(k) => setModal(k)}
          onSwitchMode={handleSwitchMode}
        />

        <WorkDrawer
          mode={mode}
          view={view}
          tab={drawerTab}
          touchedFiles={touchedFiles}
          selectedFilePath={selectedFilePath}
          fileDiff={fileDiff}
          fileDiffLoading={fileDiffLoading}
          previewFile={previewFile}
          previewLoading={previewLoading}
          frame={frame}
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
          onClose={() => setPanelOpen(false)}
          onSelectLiveFile={handleOpenLiveFile}
          onRefreshLiveDiff={() => {
            void refreshGitFiles();
            const target = selectedFilePath || touchedFiles[0]?.path;
            if (target) void loadLiveFileDiff(target);
          }}
          onLoadPreviewFile={(p) => void loadLivePreviewFile(p)}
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
        />

        <div
          id="divider"
          title="拖动调整宽度 · 双击还原"
          onPointerDown={onDividerPointerDown}
          onPointerMove={onDividerPointerMove}
          onLostPointerCapture={onDividerLostCapture}
          onDoubleClick={onDividerDoubleClick}
        />
      </main>

      <FooterBar
        mode={mode}
        view={view}
        nowMs={nowMs}
        profiles={profiles}
        tauriAvailable={tauriAvailable}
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

      <ModelConfigModal
        open={modal === 'models'}
        profiles={profiles}
        globalModelsDir={globalModelsDir}
        projectModelsDir={projectModelsDir}
        tauriAvailable={tauriAvailable}
        onClose={() => setModal(null)}
        onSwitchProfile={handleSwitchProfile}
        onReloadResources={handleReloadResources}
        onNotify={showToast}
      />

      {modal === 'compact' && <CompactModal key={workspacePath} onClose={() => setModal(null)} onSaved={showToast} />}
      <Modals
        open={modal === 'compact' ? null : modal}
        recentRuns={recentRuns}
        limits={limits}
        resources={resources}
        pluginCommands={pluginCommands}
        soundEnabled={soundEnabled}
        onToggleSound={handleToggleSound}
        onClose={() => setModal(null)}
        onResumeRun={handleResumeRun}
        onDeleteRun={(runId, dir) => handleDeleteSession(workspacePath, runId, dir)}
        onUpdateLimits={handleUpdateLimits}
        onToggleResource={handleToggleResource}
        onReloadResources={handleReloadResources}
        onRunSlashCommand={handleRunSlashCommand}
      />

      {toast && <div className={`toast ${toast.err ? 'err' : ''}`}>{toast.text}</div>}
    </div>
  );
}

export default App;
