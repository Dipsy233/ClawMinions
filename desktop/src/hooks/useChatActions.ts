import { useCallback } from 'react';
import { type RunView, rootId } from '@claw-view';
import { transport } from '../lib/transport';
import type { BridgeSession } from '../lib/bridgeSession';
import { questionKey, resolveDefaultDmTarget, resolveRoomMemberId } from '../lib/chatModel';
import { actorLabel, type TouchedFileEntry } from '../lib/format';
import { findBuiltinCommand, parseBudgetCommandArg } from '../lib/slashCommands';
import type {
  AppMode,
  AttachmentRef,
  DrawerTab,
  LimitsConfig,
  SettingsScopeId,
  ModalKind,
  PluginCommandInfo,
  RecentRunSummary,
  ResourceStatusSummary,
  RunSnapshotPayload,
} from '../types/bridge';

export interface UseChatActionsOptions {
  tauriAvailable: boolean;
  mode: AppMode;
  room: string;
  limits: LimitsConfig;
  pluginCommands: PluginCommandInfo[];
  touchedFiles: TouchedFileEntry[];
  selectedFilePath: string;
  autoFollowDmTarget: boolean;
  syncAllModelsOnProfileSwitch: boolean;
  bridgeSession: React.MutableRefObject<BridgeSession>;
  activeRunIdRef: React.MutableRefObject<string>;
  activeSessionKeyRef: React.MutableRefObject<string>;
  activeWorkspaceKeyRef: React.MutableRefObject<string>;
  snapshotLoadSeqRef: React.MutableRefObject<number>;
  viewRef: React.MutableRefObject<RunView>;
  setFocusedSession: (runId: string, sessionKey?: string) => void;
  scheduleViewFlush: () => void;
  setTaskError: (msg: string) => void;
  setModal: (k: ModalKind) => void;
  openExtensions?: (tab: 'plugins' | 'mcp' | 'skills') => void;
  setRoom: React.Dispatch<React.SetStateAction<string>>;
  setDrawerTab: (t: DrawerTab) => void;
  setPanelOpen: (open: boolean) => void;
  setLimits: React.Dispatch<React.SetStateAction<LimitsConfig>>;
  setResources: (res: ResourceStatusSummary | null) => void;
  setRecentRuns: React.Dispatch<React.SetStateAction<RecentRunSummary[]>>;
  applyRunSnapshot: (snap: Partial<RunSnapshotPayload>, fallbackId?: string, fallbackSessionKey?: string) => void;
  syncRunSubscription: (
    runId: string | null,
    sinceSeq?: number,
    options?: { sessionKey?: string | null; workspaceKey?: string | null },
  ) => void;
  resetLiveView: () => void;
  refreshWorkspaceGroups: () => Promise<void>;
  handleNewSession: () => Promise<void>;
  handleResumeRun: (runIdOrDir: string, sessionKey?: string) => Promise<void>;
  handlePickWorkspace: () => Promise<void>;
  handleToggleSessions: () => void;
  toggleRail: () => void;
  handleSwitchMode: (nextMode: AppMode) => void;
  loadLiveFileDiff: (path: string) => Promise<void>;
  autoPickLivePreviewFile: () => void;
  runUpdateCheck: (silent: boolean) => Promise<void>;
  showToast: (text: string, err?: boolean) => void;
}

/**
 * Encapsulates live messaging, per-member controls (stop/retry/compact),
 * configuration/resource mutations, trace export, and slash command routing.
 */
export function useChatActions(opts: UseChatActionsOptions) {
  const {
    tauriAvailable,
    mode,
    room,
    limits,
    pluginCommands,
    touchedFiles,
    selectedFilePath,
    autoFollowDmTarget,
    syncAllModelsOnProfileSwitch,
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
  } = opts;

  const hydrateFreshRun = useCallback(
    async (createdId: string, loadSeq: number, createdSessionKey?: string, createdWorkspaceKey?: string) => {
      const targetWorkspaceKey = createdWorkspaceKey || activeWorkspaceKeyRef.current || undefined;
      const targetSessionKey = createdSessionKey?.trim() || '';
      setFocusedSession(createdId, targetSessionKey);
      try {
        const snap = await transport.getRunSnapshot(createdId, {
          sessionKey: targetSessionKey || undefined,
          workspaceKey: targetWorkspaceKey,
        });
        const stillFocused = targetSessionKey
          ? activeSessionKeyRef.current === targetSessionKey || activeRunIdRef.current === createdId
          : activeRunIdRef.current === createdId;
        if (loadSeq === snapshotLoadSeqRef.current && stillFocused) {
          applyRunSnapshot(snap, createdId, targetSessionKey);
          syncRunSubscription(snap.runId || createdId, snap.lastSeq, {
            sessionKey: snap.sessionKey || targetSessionKey || undefined,
            workspaceKey: snap.workspaceKey || targetWorkspaceKey,
          });
        }
      } catch {
        if (loadSeq === snapshotLoadSeqRef.current && !viewRef.current.runId) {
          viewRef.current.runId = createdId;
          scheduleViewFlush();
        }
        if (loadSeq === snapshotLoadSeqRef.current && activeRunIdRef.current === createdId) {
          syncRunSubscription(createdId, undefined, {
            sessionKey: targetSessionKey || undefined,
            workspaceKey: targetWorkspaceKey,
          });
        }
      }
    },
    [
      activeRunIdRef,
      activeSessionKeyRef,
      activeWorkspaceKeyRef,
      applyRunSnapshot,
      scheduleViewFlush,
      setFocusedSession,
      snapshotLoadSeqRef,
      syncRunSubscription,
      viewRef,
    ],
  );

  const handleSubmitLiveInput = useCallback(
    async (text: string, targetIds?: string[], attachments?: AttachmentRef[]) => {
      try {
        bridgeSession.current.assertReady();
        setTaskError('');
        const currentView = viewRef.current;
        const targetRunId = activeRunIdRef.current || currentView.runId || undefined;
        const targetSessionKey = activeSessionKeyRef.current || undefined;
        const targetWorkspaceKey = activeWorkspaceKeyRef.current || undefined;
        const cleanAttachments = attachments && attachments.length > 0 ? attachments : undefined;
        const effectiveText = text.trim() || (cleanAttachments ? '请查看附件图片。' : '');
        const target = targetIds && targetIds.length > 1 ? targetIds : targetIds?.[0];
        if (currentView.status === 'idle' || !targetRunId) {
          const loadSeq = ++snapshotLoadSeqRef.current;
          const res = await transport.startGoal(effectiveText, {
            detached: true,
            workspaceKey: targetWorkspaceKey,
            ...(cleanAttachments ? { attachments: cleanAttachments } : {}),
          });
          const createdId = res?.runId?.trim();
          if (createdId && loadSeq === snapshotLoadSeqRef.current) {
            await hydrateFreshRun(createdId, loadSeq, res?.sessionKey, res?.workspaceKey);
          }
        } else if (currentView.status === 'running') {
          await transport.sendFromUser(effectiveText, target, targetRunId, {
            sessionKey: targetSessionKey,
            workspaceKey: targetWorkspaceKey,
            ...(cleanAttachments ? { attachments: cleanAttachments } : {}),
          });
        } else {
          await transport.continueRun(effectiveText, {
            ...(Array.isArray(target) ? { targetIds: target } : { targetId: target }),
            runId: targetRunId,
            sessionKey: targetSessionKey,
            workspaceKey: targetWorkspaceKey,
            ...(target ? { onlyTarget: true } : {}),
            ...(cleanAttachments ? { attachments: cleanAttachments } : {}),
          });
        }
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
        return false;
      }
    },
    [
      activeRunIdRef,
      activeSessionKeyRef,
      activeWorkspaceKeyRef,
      bridgeSession,
      hydrateFreshRun,
      setTaskError,
      showToast,
      snapshotLoadSeqRef,
      viewRef,
    ],
  );

  const handleReplyLiveQuestion = useCallback(
    async (answer: string, renderedQuestion: string, attachments?: AttachmentRef[]) => {
      try {
        bridgeSession.current.assertReady();
        // A bridge frame can update the live view before the old answer form unmounts.
        const current = viewRef.current;
        const targetRunId = activeRunIdRef.current || current.runId || undefined;
        if (!current.question || renderedQuestion !== questionKey(current) || targetRunId !== current.runId) {
          throw new Error('会话或问题已变更，未发送。请核对后重试。');
        }
        const cleanAttachments = attachments && attachments.length > 0 ? attachments : undefined;
        const effectiveAnswer = answer.trim() || (cleanAttachments ? '请查看附件图片。' : '');
        await transport.replyQuestion(effectiveAnswer, targetRunId, {
          expectedQuestion: { text: current.question.text, at: current.question.at },
          sessionKey: activeSessionKeyRef.current || undefined,
          workspaceKey: activeWorkspaceKeyRef.current || undefined,
          ...(cleanAttachments ? { attachments: cleanAttachments } : {}),
        });
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
        return false;
      }
    },
    [activeRunIdRef, activeSessionKeyRef, activeWorkspaceKeyRef, bridgeSession, showToast, viewRef],
  );

  const handleStopLiveRun = useCallback(async () => {
    try {
      const targetRunId = activeRunIdRef.current || viewRef.current.runId || undefined;
      await transport.stopRun('Stopped by user', targetRunId, {
        sessionKey: activeSessionKeyRef.current || undefined,
        workspaceKey: activeWorkspaceKeyRef.current || undefined,
      });
      showToast('已发送合作式停止请求');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }, [activeRunIdRef, activeSessionKeyRef, activeWorkspaceKeyRef, showToast, viewRef]);

  const resolveCurrentCompactTarget = useCallback((): string | undefined => {
    const v = viewRef.current;
    const rId = rootId(v);
    const roomMember = resolveRoomMemberId(room, rId);
    if (roomMember && v.members[roomMember]?.status !== 'retired') return roomMember;
    if (room === 'dm') {
      const dmTarget = resolveDefaultDmTarget(v, autoFollowDmTarget, '');
      if (dmTarget) return dmTarget;
    }
    return rId ?? undefined;
  }, [autoFollowDmTarget, room, viewRef]);

  const handleStopMinion = useCallback(
    async (targetId: string) => {
      try {
        const targetRunId = activeRunIdRef.current || viewRef.current.runId || undefined;
        const res = await transport.stopMinion(targetId, 'Stopped by user', targetRunId, {
          sessionKey: activeSessionKeyRef.current || undefined,
          workspaceKey: activeWorkspaceKeyRef.current || undefined,
        });
        const label = actorLabel(viewRef.current, res.minionId || targetId);
        showToast(res.wasRunning ? `已请求停止 ${label}` : `${label} 当前未在运行`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeRunIdRef, activeSessionKeyRef, activeWorkspaceKeyRef, showToast, viewRef],
  );

  const handleRetryMinion = useCallback(
    async (targetId: string) => {
      try {
        bridgeSession.current.assertReady();
        if (!viewRef.current.members[targetId]?.retryable) {
          showToast('该成员当前不可原地重试', true);
          return;
        }
        setTaskError('');
        const targetRunId = activeRunIdRef.current || viewRef.current.runId || undefined;
        const res = await transport.retryMinion(targetId, targetRunId, {
          sessionKey: activeSessionKeyRef.current || undefined,
          workspaceKey: activeWorkspaceKeyRef.current || undefined,
        });
        if (!res.ok) throw new Error('原地重试请求未被受理');
        showToast(`已受理 ${actorLabel(viewRef.current, res.minionId || targetId)} 的原地重试请求`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeRunIdRef, activeSessionKeyRef, activeWorkspaceKeyRef, bridgeSession, setTaskError, showToast, viewRef],
  );

  const handleCompactMinion = useCallback(
    async (targetId?: string, resumeAfter = false) => {
      try {
        bridgeSession.current.assertReady();
        const targetRunId = activeRunIdRef.current || viewRef.current.runId || undefined;
        const resolved = targetId || resolveCurrentCompactTarget();
        if (!resolved) {
          showToast('当前会话尚无可压缩的成员', true);
          return;
        }
        const res = await transport.compactMinion(resolved, {
          runId: targetRunId,
          resumeAfter,
          sessionKey: activeSessionKeyRef.current || undefined,
          workspaceKey: activeWorkspaceKeyRef.current || undefined,
        });
        const label = actorLabel(viewRef.current, res.minionId || resolved);
        if (res.applied) {
          const delta =
            typeof res.before === 'number' && typeof res.after === 'number'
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
    },
    [
      activeRunIdRef,
      activeSessionKeyRef,
      activeWorkspaceKeyRef,
      bridgeSession,
      resolveCurrentCompactTarget,
      showToast,
      viewRef,
    ],
  );

  const handleSwitchProfile = useCallback(
    async (id: string, scope?: SettingsScopeId | 'inherit') => {
      const workspaceKey = activeWorkspaceKeyRef.current;
      try {
        const updated = await transport.switchModelProfile(id, {
          workspaceKey, scope,
          syncAllModels: syncAllModelsOnProfileSwitch,
        });
        if (workspaceKey !== activeWorkspaceKeyRef.current) return;
        showToast(`已更新模型选择，当前生效：${updated?.name ?? '默认'}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeWorkspaceKeyRef, showToast, syncAllModelsOnProfileSwitch],
  );

  const handleUpdateLimits = useCallback(
    async (patch: LimitsConfig, persist: boolean, scope?: SettingsScopeId, reset?: boolean, unset?: string[]) => {
      if (!tauriAvailable) {
        setLimits((prev) => ({
          ...prev,
          ...patch,
          limits: { ...prev.limits, ...patch.limits },
        }));
        return;
      }
      try {
        const workspaceKey = activeWorkspaceKeyRef.current;
        const next = await transport.updateLimitsConfig(patch, persist, { workspaceKey, scope, reset, unset });
        if (workspaceKey !== activeWorkspaceKeyRef.current) return;
        setLimits(next);
        showToast(persist ? '运行与请求重试设置已保存至 limits.json' : '运行与请求重试设置已在当前会话生效');
      } catch (err) {
        if (scope) throw err;
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeWorkspaceKeyRef, setLimits, showToast, tauriAvailable],
  );

  const handleToggleResource = useCallback(
    async (kind: 'plugin' | 'mcp' | 'skill', id: string, enabled?: boolean, scope?: SettingsScopeId | 'inherit') => {
      try {
        const workspaceKey = activeWorkspaceKeyRef.current;
        const res = await transport.toggleResource(kind, id, enabled, { workspaceKey, scope });
        if (workspaceKey !== activeWorkspaceKeyRef.current) return;
        if (res.resources) setResources(res.resources);
        showToast(`${id} 当前${res.enabled ? '启用' : '禁用'}`);
      } catch (err) {
        if (scope) throw err;
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeWorkspaceKeyRef, setResources, showToast],
  );

  const handleReloadResources = useCallback(async () => {
    try {
      const res = await transport.reloadResources();
      if (res) setResources(res);
      showToast('已热重载配置、模型与扩展');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }, [setResources, showToast]);

  const handleExportTrace = useCallback(
    async (outputPath?: string) => {
      try {
        const targetRunId = activeRunIdRef.current || viewRef.current.runId || undefined;
        const res = await transport.exportTraceReport(outputPath, targetRunId, {
          sessionKey: activeSessionKeyRef.current || undefined,
          workspaceKey: activeWorkspaceKeyRef.current || undefined,
        });
        showToast(`轨迹报告已导出：${res.path}`);
        await transport.openPathExternal(res.path);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [activeRunIdRef, activeSessionKeyRef, activeWorkspaceKeyRef, showToast, viewRef],
  );

  const handleRunSlashCommand = useCallback(
    async (rawLine: string) => {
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
            if (!arg) setModal('models');
            else await handleSwitchProfile(arg);
            return;
          case 'compact': {
            const sub = arg.trim().toLowerCase();
            if (sub === 'config' || sub === 'settings' || !tauriAvailable) {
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
                const res = await transport.startGoal(arg, {
                  detached: true,
                  workspaceKey: activeWorkspaceKeyRef.current || undefined,
                });
                const createdId = res?.runId?.trim();
                if (createdId && loadSeq === snapshotLoadSeqRef.current) {
                  await hydrateFreshRun(createdId, loadSeq, res?.sessionKey, res?.workspaceKey);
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
                void transport
                  .listRecentRuns({ workspaceKey: activeWorkspaceKeyRef.current || undefined })
                  .then((r) => setRecentRuns(r))
                  .catch(() => {});
              }
              setModal('runs');
            } else {
              await handleResumeRun(arg);
            }
            return;
          case 'retry': {
            if (!tauriAvailable) {
              showToast('原地重试需要在 Tauri 桌面环境中运行', true);
              return;
            }
            const v = viewRef.current;
            let target: string | undefined;
            if (arg) {
              const needle = arg.replace(/^@/, '').trim().toLowerCase();
              const found = v.order.find((id) => {
                const m = v.members[id];
                return m && (id.toLowerCase() === needle || m.name.toLowerCase() === needle || actorLabel(v, id).toLowerCase() === needle);
              });
              target = found ?? arg.replace(/^@/, '').trim();
            } else {
              const eligible = v.order.filter((id) => v.members[id]?.retryable);
              const focused = resolveCurrentCompactTarget();
              target = eligible.find((id) => v.members[id]?.status === 'failed')
                ?? eligible.find((id) => id === focused) ?? eligible[0];
            }
            if (!target) {
              showToast('当前会话尚无可原地重试的成员', true);
              return;
            }
            await handleRetryMinion(target);
            return;
          }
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
            if (!arg) {
              if (openExtensions) openExtensions('plugins');
              else setModal('resources');
            } else {
              await handleToggleResource('plugin', arg);
            }
            return;
          case 'mcp':
            if (!arg) {
              if (openExtensions) openExtensions('mcp');
              else setModal('resources');
            } else {
              await handleToggleResource('mcp', arg);
            }
            return;
          case 'skills':
            if (!arg) {
              if (openExtensions) openExtensions('skills');
              else setModal('resources');
            } else {
              await handleToggleResource('skill', arg);
            }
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
    },
    [
      activeWorkspaceKeyRef,
      autoPickLivePreviewFile,
      bridgeSession,
      handleCompactMinion,
      handleExportTrace,
      handleNewSession,
      handlePickWorkspace,
      handleReloadResources,
      handleResumeRun,
      handleRetryMinion,
      handleStopLiveRun,
      handleSubmitLiveInput,
      handleSwitchMode,
      handleSwitchProfile,
      handleToggleResource,
      handleToggleSessions,
      handleUpdateLimits,
      hydrateFreshRun,
      limits,
      loadLiveFileDiff,
      mode,
      openExtensions,
      pluginCommands,
      refreshWorkspaceGroups,
      resetLiveView,
      resolveCurrentCompactTarget,
      runUpdateCheck,
      selectedFilePath,
      setDrawerTab,
      setLimits,
      setModal,
      setPanelOpen,
      setRecentRuns,
      setRoom,
      showToast,
      snapshotLoadSeqRef,
      tauriAvailable,
      toggleRail,
      touchedFiles,
      viewRef,
    ],
  );

  const handleRunPluginCommand = useCallback(
    async (name: string, args = '') => {
      if (!tauriAvailable) {
        showToast('执行插件命令需要在 Tauri 桌面环境中运行', true);
        return;
      }
      try {
        const res = await transport.runPluginCommand(name, args);
        if (res.limits) setLimits(res.limits);
        const msg = [res.output, ...(res.notifications ?? [])].filter(Boolean).join(' · ');
        showToast(msg || `已执行 /${name}`);
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(msg, true);
        throw err;
      }
    },
    [setLimits, showToast, tauriAvailable],
  );

  return {
    resolveCurrentCompactTarget,
    handleSubmitLiveInput,
    handleReplyLiveQuestion,
    handleStopLiveRun,
    handleStopMinion,
    handleRetryMinion,
    handleCompactMinion,
    handleSwitchProfile,
    handleUpdateLimits,
    handleToggleResource,
    handleReloadResources,
    handleRunPluginCommand,
    handleExportTrace,
    handleRunSlashCommand,
  };
}
