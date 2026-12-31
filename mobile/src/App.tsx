import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { attachmentScope, createAttachmentLoader } from './lib/attachments';
import { questionKey } from '@claw-web/lib/chatModel';
import { submissionKey, type ChatRoomId } from './features/chat/chatControls';
import { useLanConnection } from './features/connection/useLanConnection';
import { triggerHaptic, useMobileSettings } from './features/settings/preferences';
import { ConnectScreen } from './features/connection/ConnectScreen';
import { HistoryScreen } from './components/HistoryScreen';
import { MemberListScreen } from './components/MemberListScreen';
import { ChatScreen } from './features/chat/ChatScreen';
import { ArtifactsPanel } from './components/ArtifactsPanel';
import { ConnectionScreen } from './features/connection/ConnectionScreen';
import { SettingsScreen } from './features/settings/SettingsScreen';

type Screen = 'connect' | 'history' | 'members' | 'chat' | 'artifacts' | 'settings' | 'connection';
type NavDirection = 'forward' | 'back' | 'none';

export default function App() {
  const conn = useLanConnection();
  const { settings, updateSettings, resetSettings } = useMobileSettings();
  const [screen, setScreen] = useState<Screen>(() => (conn.credentials ? 'history' : 'connect'));
  const [navDir, setNavDir] = useState<NavDirection>('none');
  const [settingsReturnScreen, setSettingsReturnScreen] = useState<Screen>('history');
  const [connectionReturnScreen, setConnectionReturnScreen] = useState<Screen>('history');
  const [artifactsReturnScreen, setArtifactsReturnScreen] = useState<Screen>('members');
  const [artifactInitialPath, setArtifactInitialPath] = useState<string>('');
  const [room, setRoom] = useState<ChatRoomId>('dm');
  const [seenSeqByRoom, setSeenSeqByRoom] = useState<Record<string, number>>({});
  const [replayFloorSeq, setReplayFloorSeq] = useState<number>(-1);
  const [busyConn, setBusyConn] = useState(false);

  const prevRunStatusRef = useRef<string>(conn.view.status);
  const prevQuestionKeyRef = useRef<string>('');
  const currentQuestion = questionKey(conn.view);

  const navigate = useCallback((next: Screen, dir: NavDirection) => {
    setNavDir(dir);
    setScreen(next);
  }, []);

  const markRead = useCallback((seq: number) => {
    setSeenSeqByRoom(prev => ((prev[room] ?? -1) >= seq ? prev : { ...prev, [room]: seq }));
  }, [room]);

  // Baseline read watermark when switching to a run so historical replayed messages don't show false unread pills.
  useEffect(() => {
    setSeenSeqByRoom({});
    setReplayFloorSeq(conn.view.items.at(-1)?.seq ?? -1);
    prevRunStatusRef.current = conn.view.status;
    prevQuestionKeyRef.current = currentQuestion;
  }, [conn.activeSessionKey || conn.view.runId]);
  // Haptic alerts when the team asks for user input or finishes the run.
  useEffect(() => {
    const prevStatus = prevRunStatusRef.current;
    const nextStatus = conn.view.status;

    if (conn.status === 'connected') {
      if (nextStatus === 'waiting' && currentQuestion && currentQuestion !== prevQuestionKeyRef.current) {
        triggerHaptic([24, 55, 24], settings.hapticAlerts);
      } else if (prevStatus === 'running' && nextStatus === 'completed') {
        triggerHaptic([18, 40, 28], settings.hapticAlerts);
      }
    }

    prevRunStatusRef.current = nextStatus;
    prevQuestionKeyRef.current = currentQuestion;
  }, [conn.status, conn.view.status, currentQuestion, settings.hapticAlerts]);

  // After pairing succeeds, enter session history automatically.
  useEffect(() => {
    if (conn.status !== 'connected') return;
    // A previously paired browser skips ConnectScreen. Remove the unused QR code here too.
    if (new URLSearchParams(window.location.search).has('pair')) {
      window.history.replaceState(null, '', window.location.pathname + window.location.hash);
    }
    if (screen === 'connect') navigate('history', 'forward');
  }, [conn.status, screen, navigate]);

  // If saved credentials expire/revoke while sitting on history/members, bring user cleanly back to re-pair.
  useEffect(() => {
    if (conn.status === 'unauthorized' && screen !== 'connect' && screen !== 'connection' && screen !== 'settings') {
      navigate('connect', 'back');
    }
  }, [conn.status, screen, navigate]);

  const handleBack = useCallback(() => {
    if (screen === 'chat') {
      navigate('members', 'back');
    } else if (screen === 'artifacts') {
      setArtifactInitialPath('');
      navigate(artifactsReturnScreen, 'back');
    } else if (screen === 'members') {
      navigate('history', 'back');
      void conn.refreshSessions().catch(() => {});
    } else if (screen === 'settings') {
      navigate(settingsReturnScreen, 'back');
    } else if (screen === 'connection') {
      navigate(connectionReturnScreen, 'back');
    }
  }, [screen, artifactsReturnScreen, settingsReturnScreen, connectionReturnScreen, navigate, conn]);

  // Android hardware / gesture back button integration.
  useEffect(() => {
    const onAndroidBack = (event: Event) => {
      if (screen !== 'connect' && screen !== 'history') {
        event.preventDefault();
        handleBack();
      }
    };
    window.addEventListener('android-back', onAndroidBack);
    return () => window.removeEventListener('android-back', onAndroidBack);
  }, [screen, handleBack]);

  async function handlePair(address: string, code: string) {
    await conn.pair(address, code);
    navigate('history', 'forward');
  }

  async function handleSelectRun(sessionKeyOrRunId: string) {
    await conn.selectSession(sessionKeyOrRunId);
    setRoom('dm');
    navigate('members', 'forward');
  }

  async function handleCreateRun(goal?: string, workspaceKey?: string) {
    if (goal?.trim()) {
      await conn.startNewSession(goal.trim(), workspaceKey);
    } else {
      await conn.startNewSession(undefined, workspaceKey);
    }
    setRoom('dm');
    navigate('members', 'forward');
  }
  function handleOpenRoom(nextRoom: ChatRoomId) {
    setRoom(nextRoom);
    navigate('chat', 'forward');
  }

  function handleOpenArtifacts(fromScreen: Screen, filePath?: string) {
    setArtifactsReturnScreen(fromScreen);
    setArtifactInitialPath(filePath ?? '');
    navigate('artifacts', 'forward');
  }

  function handleOpenConnection() {
    setConnectionReturnScreen(screen === 'connection' ? 'history' : screen);
    navigate('connection', 'forward');
  }

  function handleOpenSettings() {
    setSettingsReturnScreen(screen === 'settings' ? 'history' : screen);
    navigate('settings', 'forward');
  }

  const draftScope = JSON.stringify([conn.address, conn.activeSessionKey || conn.activeWorkspaceKey]);
  const scope = attachmentScope(conn);
  const attachmentLoader = useMemo(() => createAttachmentLoader(scope, conn.fetchAttachmentBlob), [scope, conn.fetchAttachmentBlob]);
  const stageKey = screen === 'chat' ? `chat:${scope}:${conn.view.runId}:${room}` : screen;

  return (
    <div className="mobile-root">
      <div key={stageKey} className={`screen-stage nav-${navDir}`}>
        {screen === 'connect' && (
          <ConnectScreen
            initialAddress={conn.address}
            connecting={conn.status === 'connecting'}
            externalError={conn.status === 'unauthorized' ? '配对授权已失效，请输入电脑端最新的 4 位配对码' : conn.error}
            onConnect={handlePair}
          />
        )}

        {screen === 'history' && (
          <HistoryScreen
            projectName={conn.projectName}
            activeSessionKey={conn.activeSessionKey}
            activeWorkspaceKey={conn.activeWorkspaceKey}
            activeWorkspaceName={conn.activeWorkspaceName}
            workspaces={conn.workspaces}
            status={conn.status}
            canControl={conn.canControl}
            loadingRuns={conn.loadingRuns}
            runsError={conn.runsError}
            switchingSession={conn.switchingSession}
            error={conn.error}
            view={conn.view}
            recentRuns={conn.recentRuns}
            runningRunIds={conn.runningRunIds}
            runningSessionKeys={conn.runningSessionKeys}
            onRefresh={conn.refreshSessions}
            onOpenCurrent={() => navigate('members', 'forward')}
            onSelectRun={handleSelectRun}
            onDeleteRun={async sessionKeyOrRunId => { await conn.deleteRun(sessionKeyOrRunId); }}
            onCreateRun={handleCreateRun}
            onOpenConnection={handleOpenConnection}
            onOpenSettings={handleOpenSettings}
            onSwitchPc={() => {
              conn.disconnect();
              navigate('connect', 'back');
            }}
          />
        )}
        {screen === 'members' && (
          <MemberListScreen
            view={conn.view}
            draftScope={draftScope}
            connectionStatus={conn.status}
            seenSeqByRoom={seenSeqByRoom}
            replayFloorSeq={replayFloorSeq}
            canControl={conn.canControl}
            switchingSession={conn.switchingSession}
            onBackToHistory={() => {
              navigate('history', 'back');
              void conn.refreshSessions().catch(() => {});
            }}
            onSelectRoom={handleOpenRoom}
            onOpenArtifacts={() => handleOpenArtifacts('members')}
            onOpenSettings={handleOpenSettings}
            onRetryConnect={() => { void conn.connect(); }}
            onStop={async () => { await conn.stop(); }}
          />
        )}

        {screen === 'chat' && (
          <ChatScreen
            view={conn.view}
            draftScope={draftScope}
            room={room}
            onRead={markRead}
            onLoadHistory={conn.loadOlderChat}
            isCurrentSubmission={key => {
              const state = conn.getSnapshot();
              const liveDraftScope = JSON.stringify([state.address, state.activeSessionKey || state.activeWorkspaceKey]);
              return state.canSend && scope === attachmentScope(state) && key === submissionKey(state.view, liveDraftScope);
            }}
            canSend={conn.canSend}
            connectionStatus={conn.status}
            defaultShowTraces={settings.defaultShowTraces}
            enterToSend={settings.enterToSend}
            autoFollowDmTarget={settings.autoFollowDmTarget}
            resetDirectedTargetAfterSend={settings.resetDirectedTargetAfterSend}
            onBack={() => navigate('members', 'back')}
            onSwitchRoom={handleOpenRoom}
            onOpenArtifacts={filePath => handleOpenArtifacts('chat', filePath)}
            onRetryConnect={() => { void conn.connect(); }}
            onUploadAttachment={conn.uploadAttachment}
            attachmentLoader={attachmentLoader}
            onSend={async (text, targetId, attachments) => { await conn.send(text, targetId, attachments); }}
            onAnswer={async (text, attachments) => { await conn.reply(text, attachments); }}
            onStop={async () => { await conn.stop(); }}
            onStopMinion={async targetId => { await conn.stopMinion(targetId); }}
            onRetryMinion={async targetId => { await conn.retryMinion(targetId); }}
          />
        )}

        {screen === 'artifacts' && (
          <ArtifactsPanel
            key={`${conn.activeSessionKey || conn.view.runId || 'blank'}:${artifactInitialPath}`}
            view={conn.view}
            initialPath={artifactInitialPath || undefined}
            readFile={conn.readArtifact}
            readDiff={conn.readDiff}
            listFiles={conn.listFiles}
            onBack={handleBack}
          />
        )}
        {screen === 'settings' && (
          <SettingsScreen
            settings={settings}
            status={conn.status}
            address={conn.address}
            workspaceKey={conn.activeWorkspaceKey}
            projectName={conn.activeWorkspaceName || conn.projectName}
            appVersion={conn.appVersion}
            profiles={conn.profiles}
            limits={conn.limits}
            resources={conn.resources}
            onUpdate={updateSettings}
            onReset={resetSettings}
            onOpenConnection={handleOpenConnection}
            onBack={handleBack}
            onListModelProfiles={conn.listModelProfiles}
            onGetModelProfileRaw={conn.getModelProfileRaw}
            onSwitchModelProfile={conn.switchModelProfile}
            onSaveModelProfile={conn.saveModelProfile}
            onDeleteModelProfile={conn.deleteModelProfile}
            onFetchRemoteModels={conn.fetchRemoteModels}
            onGetLimitsConfig={conn.getLimitsConfig}
            onUpdateLimitsConfig={conn.updateLimitsConfig}
            onGetCompactConfig={conn.getCompactConfig}
            onUpdateCompactConfig={conn.updateCompactConfig}
            onGetResourceStatus={conn.getResourceStatus}
            onToggleResource={conn.toggleResource}
            onReloadResources={conn.reloadResources}
            onCheckForUpdates={conn.checkForUpdates}
          />
        )}

        {screen === 'connection' && (
          <ConnectionScreen
            status={conn.status}
            address={conn.address}
            projectName={conn.projectName}
            error={conn.error}
            hasCredentials={Boolean(conn.credentials)}
            busy={busyConn}
            onBack={handleBack}
            onReconnect={async () => {
              setBusyConn(true);
              try { await conn.connect(); } finally { setBusyConn(false); }
            }}
            onDisconnect={() => conn.disconnect()}
            onSwitchPc={() => {
              conn.disconnect();
              navigate('connect', 'back');
            }}
            onForget={() => {
              conn.forget();
              navigate('connect', 'back');
            }}
          />
        )}
      </div>
    </div>
  );
}
