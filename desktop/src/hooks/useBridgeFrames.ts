import { useRef } from 'react';
import { type ConvItem, type Prices, type RunView, hydrateFromState, reduce, syncPricingView } from '@claw-view';
import {
  BridgeSession,
  shouldAcceptRunFrame,
  shouldResetOnRunDeleted,
  shouldSurfaceBridgeError,
  type BridgePhase,
} from '../lib/bridgeSession';
import { transport } from '../lib/transport';
import { playDmChime } from '../lib/sound';
import { useBridgeConnection } from './useBridgeConnection';
import type {
  BridgeFrame,
  GitChangedFile,
  LimitsConfig,
  ModelProfileInfo,
  PluginCommandInfo,
  RecentRunSummary,
  ResourceStatusSummary,
  RunSnapshotPayload,
} from '../types/bridge';

const isIncomingDmAlert = (item: ConvItem): boolean =>
  item.kind === 'ask' ||
  item.kind === 'deliver' ||
  item.kind === 'notify' ||
  (item.kind === 'msg' && item.to === 'user');

export interface UseBridgeFramesOptions {
  tauriAvailable: boolean;
  appVersion: string;
  bridgeSession: React.MutableRefObject<BridgeSession>;
  snapshotReceived: React.MutableRefObject<boolean>;
  startupUpdateCheckedRef: React.MutableRefObject<boolean>;
  activeRunIdRef: React.MutableRefObject<string>;
  viewRef: React.MutableRefObject<RunView>;
  pricesRef: React.MutableRefObject<Prices>;
  scheduleViewFlush: (streamingDelta?: boolean) => void;
  setBridgePhase: React.Dispatch<React.SetStateAction<BridgePhase>>;
  setWorkspacePath: (ws: string) => void;
  setProjectName: (name: string) => void;
  setAppVersion: (v: string) => void;
  setRepoUrl: (url: string) => void;
  setGlobalModelsDir: (dir: string) => void;
  setProjectModelsDir: (dir: string) => void;
  setProfiles: (profiles: ModelProfileInfo[]) => void;
  setLimits: (limits: LimitsConfig) => void;
  setResources: (resources: ResourceStatusSummary | null) => void;
  setPluginCommands: (cmds: PluginCommandInfo[]) => void;
  setRecentRuns: React.Dispatch<React.SetStateAction<RecentRunSummary[]>>;
  setRunningRunIds: React.Dispatch<React.SetStateAction<string[]>>;
  setGitFiles: (files: GitChangedFile[]) => void;
  setRoom: React.Dispatch<React.SetStateAction<string>>;
  setReplayFloorSeq: React.Dispatch<React.SetStateAction<number>>;
  setTaskError: (msg: string) => void;
  applyRunSnapshot: (snap: Partial<RunSnapshotPayload>, fallbackId?: string) => void;
  syncRunSubscription: (runId: string | null, sinceSeq?: number) => void;
  resetLiveView: () => void;
  rememberWorkspace: (ws: string) => string[];
  refreshWorkspaceGroups: (wsListOverride?: string[]) => Promise<void>;
  refreshGitFiles: () => Promise<void>;
  runUpdateCheck: (silent: boolean, versionOverride?: string) => Promise<void>;
  showToast: (text: string, err?: boolean) => void;
}

/**
 * Connects to the Tauri/Node desktop bridge and dispatches all incoming NDJSON frames
 * with strict per-runId focus isolation and BridgePhase lifecycle transitions.
 */
export function useBridgeFrames(opts: UseBridgeFramesOptions) {
  const lastStderrRef = useRef('');

  const handleFrame = (frameMsg: BridgeFrame, isCurrent: () => boolean) => {
    const {
      bridgeSession,
      snapshotReceived,
      startupUpdateCheckedRef,
      activeRunIdRef,
      viewRef,
      pricesRef,
      scheduleViewFlush,
      setBridgePhase,
      setWorkspacePath,
      setProjectName,
      setAppVersion,
      setRepoUrl,
      setGlobalModelsDir,
      setProjectModelsDir,
      setProfiles,
      setLimits,
      setResources,
      setPluginCommands,
      setRecentRuns,
      setRunningRunIds,
      setGitFiles,
      setRoom,
      setReplayFloorSeq,
      setTaskError,
      applyRunSnapshot,
      syncRunSubscription,
      resetLiveView,
      rememberWorkspace,
      refreshWorkspaceGroups,
      refreshGitFiles,
      runUpdateCheck,
      showToast,
      appVersion,
    } = opts;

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
      const isStreamingDelta =
        frameMsg.event.type === 'model.delta' ||
        Boolean((frameMsg.event as { ephemeral?: boolean }).ephemeral);
      scheduleViewFlush(isStreamingDelta);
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
  };

  useBridgeConnection({
    enabled: opts.tauriAvailable,
    onStage: (stage, ws) => {
      opts.setBridgePhase((prev) =>
        prev.kind === 'switching_workspace' || prev.kind === 'reconnecting'
          ? prev
          : { kind: 'booting', stage, ...(ws ? { workspace: ws } : {}) },
      );
    },
    onWorkspace: opts.setWorkspacePath,
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      opts.setBridgePhase({ kind: 'error', message: msg, pendingRunId: opts.bridgeSession.current.pendingRun });
      opts.showToast(msg, true);
    },
    onFrame: handleFrame,
    onStderr: (line) => {
      lastStderrRef.current = line;
      if (line.includes('fatal error') || line.includes('Error:')) opts.showToast(line, true);
    },
    onExit: () => {
      opts.bridgeSession.current.disconnect();
      opts.setBridgePhase((prev) => ({
        kind: 'error',
        message: (prev.kind === 'error' && prev.message) || lastStderrRef.current || '后台服务异常退出，请点击重启',
        pendingRunId: opts.bridgeSession.current.pendingRun,
      }));
    },
  });
}
