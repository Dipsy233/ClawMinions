import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { type Member, rootId } from '@claw-view';
import { Avatar } from './Avatar';
import { Icon } from './Icons';
import { resolveMemberVisual } from '../lib/avatars';
import { buildRoomFeed, countRoomUnread, resolveRoomMemberId, type MessageFilter } from '../lib/chatModel';
import { buildDraftScopeKey, setDraftPreview } from '../lib/draftPreviewStore';
import { ChatComposer, type ComposerHandle, type Draft, type Recipient } from './ChatComposer';
import { actorLabel, memberStatusText, uiTerm } from '../lib/format';
import { demoCrew, hasDemoTeam } from '../lib/demoData';
import { buildDemoConversation } from './chat/DemoRoom';
import { buildLiveConversation } from './chat/LiveRoom';
import { RoomShell } from './chat/RoomShell';
import { FrozenFeedChunk, LiveTailChunk } from './chat/FeedChunks';
import { getActiveWordConfig } from '../lib/format';
import { type ChatPaneProps, type DemoFollowUp } from './chat/types';
import { useRoomHistory, type RoomHistory } from '../hooks/useRoomHistory';

export type { ChatPaneProps, DemoFollowUp };

export function ChatPane(props: ChatPaneProps) {
  const [drafts] = useState(() => new Map<string, Draft>());
  const [rooms] = useState(() => new Map<string, RoomHistory>());
  // A reconnect clears the view while awaiting its snapshot; keep the draft's run namespace.
  const lastSession = useRef({ workspace: props.workspacePath, runId: props.view.runId });
  if (lastSession.current.workspace !== props.workspacePath || props.view.runId || !props.disconnected) {
    lastSession.current = { workspace: props.workspacePath, runId: props.view.runId };
  }
  const effectiveRunId = props.view.runId || lastSession.current.runId;
  const session = props.mode === 'demo' ? 'demo' : [props.workspacePath, effectiveRunId];
  const key = JSON.stringify([session, props.room]);
  if (!rooms.has(key)) rooms.set(key, {});
  return (
    <ChatRoom
      key={key}
      {...props}
      effectiveRunId={effectiveRunId}
      drafts={drafts}
      draftKey={key}
      saved={rooms.get(key)!}
    />
  );
}

function ChatRoom(
  props: ChatPaneProps & {
    effectiveRunId?: string;
    drafts: Map<string, Draft>;
    draftKey: string;
    saved: RoomHistory;
  },
) {
  const {
    mode, view, room, revision, disconnected, bridgeError, switchingSession, resetDirectedTargetAfterSend = true,
    workspacePath, activeSessionKey, activeWorkspaceKey, onErrorToast,
    profiles = [], recentRuns = [], limits = {}, resources = null, pluginCommands = [], touchedFiles = [],
    tauriAvailable, demoMoment: demo, lookAt, onSelectRoom, onSubmitDemoFollowUp, onSubmitLiveInput, onRunSlashCommand,
    onStopLiveRun, effectiveRunId, seenSeq, onRead, drafts, draftKey, saved,
  } = props;

  const routing = useMemo(
    () => ({
      ...(activeSessionKey ? { sessionKey: activeSessionKey } : {}),
      ...(activeWorkspaceKey ? { workspaceKey: activeWorkspaceKey } : {}),
    }),
    [activeSessionKey, activeWorkspaceKey],
  );
  const composerRef = useRef<ComposerHandle>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scroll = useRef(() => {});
  const jumpRef = useRef<(entryKey: string) => void>(() => {});
  const scrollToBottom = () => scroll.current();

  const [tracesEnabled, setTracesEnabled] = useState(saved.traces ?? true);
  const [systemEnabled, setSystemEnabled] = useState(saved.system ?? true);
  const [searchOpen, setSearchOpen] = useState(saved.searching ?? false);
  const [searchQuery, setSearchQuery] = useState(saved.query ?? '');
  const [typeFilter, setTypeFilter] = useState<MessageFilter>(saved.typeFilter ?? '');
  const [teamMemberFilter, setTeamMemberFilter] = useState(saved.filter ?? '');
  const [pairFilter, setPairFilter] = useState<[string, string] | null>(null);

  const currentFilters = useRef({ typeFilter, teamMemberFilter, pairFilter });
  currentFilters.current = { typeFilter, teamMemberFilter, pairFilter };
  const filterSnapshot = useRef<typeof currentFilters.current | undefined>(undefined);
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;

  const [expandedTraces, setExpandedTraces] = useState<Record<string, boolean>>(saved.expanded ?? {});
  const [baseline] = useState(() => view.items.at(-1)?.seq ?? -1);

  const rId = rootId(view);
  const activeMemberId = resolveRoomMemberId(room, rId);
  const activeMember = activeMemberId ? view.members[activeMemberId] : undefined;
  const safeLiveRoom =
    room === 'dm' || room === 'team' || room === 'root' || (room.startsWith('member:') && activeMember)
      ? room
      : 'dm';
  const safeDemoRoom =
    room === 'dm' || room === 'root' || (mode === 'demo' && hasDemoTeam(demo) && ['team', '1', '2', '3'].includes(room))
      ? room
      : 'dm';
  const activeRoom = mode === 'demo' ? safeDemoRoom : safeLiveRoom;
  const inbox = activeRoom === 'dm';
  const group = activeRoom === 'team';

  // Freeze the divider on entry; the badge and jump button share the live watermark.
  const [unreadBaseline] = useState(() => seenSeq < baseline ? seenSeq : -1);

  const showTraces = tracesEnabled || typeFilter === 'trace';
  const showSystem = systemEnabled || typeFilter === 'system' || Boolean(searchQuery.trim());

  const activeProfile = profiles.find((p) => p.active) ?? profiles[0];
  const resolveMemberActualModel = (aliasOrModel?: string): string | undefined => {
    if (!aliasOrModel) return activeProfile?.defaultModel;
    const mapped = activeProfile?.models?.[aliasOrModel]?.model;
    return mapped || (aliasOrModel === 'default' ? activeProfile?.defaultModel : aliasOrModel);
  };

  const allMentionOptions: Recipient[] = useMemo(() => {
    const leaderTerm = uiTerm('root');
    if (mode === 'demo') {
      return demoCrew(demo).map((m) => ({
        id: String(m.id),
        label: m.name,
        color: m.color,
        face: m.face,
        cls: m.cls,
        desc: m.role,
        isLeader: m.id === 0,
        canDirectReply: m.id === 0 || m.id === 2,
        roleBadgeLabel: m.id === 0 ? leaderTerm : m.id === 2 ? '直连' : '内部邮箱',
        modelName: m.model,
        aliases: m.id === 0 ? [leaderTerm, '领队', 'orchestrator', 'root', '0'] : [m.name, String(m.id)],
      }));
    }
    const members = view.order
      .map((id) => view.members[id])
      .filter((m): m is Member => Boolean(m && m.status !== 'retired'));
    if (!members.length) {
      return [{
        id: '__root__',
        label: leaderTerm,
        ...resolveMemberVisual(view, undefined, true),
        desc: '统筹协调与交付',
        isLeader: true,
        canDirectReply: true,
        roleBadgeLabel: leaderTerm,
        modelName: resolveMemberActualModel('default'),
        aliases: [leaderTerm, '领队', 'root', 'orchestrator'],
      }];
    }
    return members.map((m) => {
      const isLeader = m.id === rId;
      const canDirect = isLeader || Boolean(m.contacts?.includes('user'));
      return {
        id: m.id,
        label: actorLabel(view, m.id),
        ...resolveMemberVisual(view, m, isLeader),
        desc: memberStatusText(view, m),
        waitingForPeers: Boolean(m.waitState?.waitingFor.length),
        isLeader,
        canDirectReply: canDirect,
        roleBadgeLabel: isLeader ? leaderTerm : canDirect ? '直连' : '内部邮箱',
        modelName: resolveMemberActualModel(m.model),
        aliases: [m.name, m.id, ...(isLeader ? [leaderTerm, '领队', 'root', 'orchestrator'] : [])],
      };
    });
  }, [mode, mode === 'demo' && hasDemoTeam(demo), view, revision, rId, activeProfile]);

  const liveFeedEntries = useMemo(
    () =>
      mode !== 'live'
        ? []
        : buildRoomFeed(view, safeLiveRoom, {
            showTraces: !inbox && showTraces,
            showSystem: inbox ? Boolean(searchQuery.trim()) : showSystem,
            memberFilter: teamMemberFilter,
            pairFilter: group ? pairFilter : null,
            searchQuery,
            typeFilter,
          }),
    [mode, view, revision, safeLiveRoom, inbox, group, showTraces, showSystem, teamMemberFilter, pairFilter, searchQuery, typeFilter],
  );

  const toggleTrace = (traceKey: string) =>
    setExpandedTraces((prev) => ({ ...prev, [traceKey]: !prev[traceKey] }));

  const syncDraftPreview = (draft: Draft) => {
    const attCount = draft.attachments?.length ?? 0;
    const sharedScope = buildDraftScopeKey(mode, undefined, effectiveRunId);
    setDraftPreview(sharedScope, activeRoom, draft.text ?? '', attCount);
    if (workspacePath) {
      const wsScope = buildDraftScopeKey(mode, workspacePath, effectiveRunId);
      if (wsScope !== sharedScope) {
        setDraftPreview(wsScope, activeRoom, draft.text ?? '', attCount);
      }
    }
  };

  const targetRoomModelName = activeMember
    ? resolveMemberActualModel(activeMember.model)
    : resolveMemberActualModel(rId ? view.members[rId]?.model : 'default');

  const messageComposer = (defaultTarget: string, placeholder?: string, before?: React.ReactNode) => (
    <>
      {before}
      <ChatComposer
        ref={composerRef}
        draft={drafts.get(draftKey)}
        onDraft={(draft) => {
          const hasAny =
            Boolean(draft.text) ||
            Boolean(draft.targetIds) ||
            Boolean(draft.replyTo) ||
            Boolean(draft.attachments && draft.attachments.length > 0);
          if (!hasAny) drafts.delete(draftKey);
          else drafts.set(draftKey, draft);
          syncDraftPreview(draft);
        }}
        context={{
          profiles,
          recentRuns,
          limits,
          resources,
          pluginCommands,
          members: view.order
            .map((id) => view.members[id])
            .filter((m): m is Member => Boolean(m))
            .map((m) => ({ id: m.id, name: actorLabel(view, m.id), status: m.status, retryable: m.retryable })),
        }}
        recipients={inbox || group ? allMentionOptions : undefined}
        fixedRecipient={!inbox && !group ? allMentionOptions.find((m) => m.id === defaultTarget) : undefined}
        touchedFiles={touchedFiles}
        targetModelName={targetRoomModelName}
        defaultTarget={defaultTarget}
        placeholder={placeholder}
        routing={routing}
        workspacePath={workspacePath}
        onError={onErrorToast}
        disconnected={disconnected}
        busy={switchingSession}
        resetDirectedTargetAfterSend={resetDirectedTargetAfterSend}
        commandsOnly={mode === 'live' && !tauriAvailable}
        onCommand={onRunSlashCommand}
        onSend={async (text, targets, attachments) => {
          scrollToBottom();
          if (mode === 'demo') {
            const message = text || (attachments?.length ? `[已附加 ${attachments.length} 张图片]` : '');
            for (const id of targets) onSubmitDemoFollowUp(message, activeRoom, Number(id));
            return true;
          }
          return onSubmitLiveInput(text, targets[0] === '__root__' ? undefined : targets, attachments);
        }}
        onStop={mode === 'live' && view.status === 'running' && !disconnected ? onStopLiveRun : undefined}
      />
    </>
  );

  const handleTogglePairFilter = (a: string, b: string) => {
    history.beforeSearch();
    setPairFilter((prev) => {
      if (prev && ((prev[0] === a && prev[1] === b) || (prev[0] === b && prev[1] === a))) {
        return null;
      }
      return [a, b];
    });
  };

  const common = {
    props, inbox, group, searchQuery, teamMemberFilter, typeFilter, tracesEnabled, expandedTraces,
    toggleTrace, scrollToBottom, messageComposer, composerRef, activeRoom,
  };
  const conversation = mode === 'demo'
    ? buildDemoConversation({ ...common, safeDemoRoom, showTraces })
    : buildLiveConversation({
        ...common,
        safeLiveRoom,
        pairFilter: group ? pairFilter : null,
        onTogglePairFilter: group ? handleTogglePairFilter : undefined,
        onJumpToEntry: (entryKey) => jumpRef.current(entryKey),
        drafts,
        draftKey,
        liveFeedEntries,
        activeMember,
        baseline,
        unreadBaseline,
      });

  const historyRender = conversation.renderPage;
  const firstActive = mode === 'live' ? liveFeedEntries.findIndex(entry => entry.kind === 'item' && entry.item.status === 'running') : -1;
  const frozenEnd = firstActive < 0 ? liveFeedEntries.length : firstActive;
  const frozenLast = frozenEnd > 0 ? liveFeedEntries[frozenEnd - 1] : undefined;
  const frozenStamp = frozenLast?.kind === 'item'
    ? `${frozenLast.item.seq}:${frozenLast.mergedTo?.join(',') ?? ''}`
    : frozenLast?.key;
  const decoration = JSON.stringify([expandedTraces, getActiveWordConfig(), allMentionOptions.map(member => [member.id, member.label, member.canDirectReply]), pairFilter, searchQuery, typeFilter, unreadBaseline]);
  const frozenRevision = useMemo(() => ({}), [frozenEnd, frozenStamp, decoration]);
  if (mode === 'live' && historyRender) {
    conversation.renderPage = (start, end) => <>
      <FrozenFeedChunk start={start} end={Math.min(end, frozenEnd)} revision={frozenRevision} decoration={decoration} render={historyRender} />
      <LiveTailChunk>{end > frozenEnd ? historyRender(Math.max(start, frozenEnd), end) : null}</LiveTailChunk>
    </>;
  }
  const filterKey = `${teamMemberFilter}:${tracesEnabled}:${typeFilter}:${pairFilter ? `${pairFilter[0]}-${pairFilter[1]}` : ''}`;
  const history = useRoomHistory(saved, conversation.keys, searchQuery.trim(), filterKey, revision);
  const latestSeq = view.items.at(-1)?.seq ?? -1;
  const canMarkRead = mode === 'live' && room === activeRoom && !disconnected && !switchingSession &&
    !history.away && !searchQuery.trim() && !teamMemberFilter && !typeFilter && !pairFilter;
  useEffect(() => {
    if (!canMarkRead || latestSeq <= seenSeq) return;
    const markVisible = () => { if (!document.hidden) onRead(activeRoom, latestSeq); };
    markVisible();
    document.addEventListener('visibilitychange', markVisible);
    return () => document.removeEventListener('visibilitychange', markVisible);
  }, [activeRoom, canMarkRead, latestSeq, seenSeq, onRead]);
  scroll.current = history.scrollToBottom;
  jumpRef.current = history.jumpTo;

  const lookedAt = useRef(lookAt);
  useEffect(() => {
    if (lookedAt.current === lookAt || lookAt === undefined) return;
    lookedAt.current = lookAt;
    if (!lookAt) { scroll.current(); return; }
    const index = liveFeedEntries.findLastIndex((entry) => (entry.kind === 'item' ? entry.item.at : entry.at) <= lookAt.at);
    const key = conversation.keys[Math.max(index, 0)];
    if (key) jumpRef.current(key);
  }, [lookAt]);

  function changeSearch(value: string) {
    history.beforeSearch();
    setSearchQuery(value);
  }

  function openSearch() {
    if (!searchOpenRef.current) filterSnapshot.current = currentFilters.current;
    searchOpenRef.current = true;
    setSearchOpen(true);
    requestAnimationFrame(() => searchInputRef.current?.focus());
  }

  function closeSearch() {
    const snapshot = filterSnapshot.current;
    filterSnapshot.current = undefined;
    searchOpenRef.current = false;
    history.restorePosition();
    setSearchQuery('');
    setSearchOpen(false);
    if (snapshot) {
      setTypeFilter(snapshot.typeFilter);
      setTeamMemberFilter(snapshot.teamMemberFilter);
      setPairFilter(snapshot.pairFilter);
    }
  }

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (
        !e.shiftKey &&
        !e.altKey &&
        !e.isComposing &&
        !e.defaultPrevented &&
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 'f' &&
        !document.querySelector('.modal-backdrop, .workspace-grid.is-reading')
      ) {
        e.preventDefault();
        openSearch();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!props.fileSearch) return;
    changeSearch(props.fileSearch.path);
    openSearch();
    props.onFileSearchHandled();
  }, [props.fileSearch]);

  useLayoutEffect(() => {
    Object.assign(saved, {
      traces: tracesEnabled,
      system: systemEnabled,
      expanded: expandedTraces,
      filter: teamMemberFilter,
      typeFilter,
      query: searchQuery,
      searching: searchOpen,
    });
  }, [saved, tracesEnabled, expandedTraces, teamMemberFilter, searchQuery, searchOpen, typeFilter]);

  const workers = conversation.members.filter((m) => m.working);
  const hasActivity = !disconnected && inbox && workers.length > 0 && !conversation.pending;
  const status =
    disconnected && bridgeError
      ? '后台服务异常 · 草稿可继续编辑'
      : hasActivity
        ? conversation.statusDetail ? '查看协作过程' : `${workers.map((m) => m.name).join('、')} 正在工作`
        : conversation.subtitle;

  const pairFilterLabel = pairFilter
    ? `${actorLabel(view, pairFilter[0])} ↔ ${actorLabel(view, pairFilter[1])}`
    : undefined;

  return (
    <RoomShell
      data={conversation}
      status={status}
      hasActivity={hasActivity}
      inbox={inbox}
      group={group}
      searchOpen={searchOpen}
      searchQuery={searchQuery}
      onSearchQuery={changeSearch}
      onCloseSearch={closeSearch}
      onOpenSearch={openSearch}
      searchInputRef={searchInputRef}
      tracesEnabled={tracesEnabled}
      onToggleTraces={() => setTracesEnabled((v) => !v)}
      systemEnabled={systemEnabled}
      onToggleSystem={() => setSystemEnabled((v) => !v)}
      activeRoom={activeRoom}
      disconnected={disconnected}
      typeFilter={typeFilter}
      onTypeFilter={(value) => { history.beforeSearch(); setTypeFilter(value); }}
      teamMemberFilter={teamMemberFilter}
      onTeamMemberFilter={(id) => { history.beforeSearch(); setTeamMemberFilter(id); }}
      pairFilter={group ? pairFilter : null}
      pairFilterLabel={pairFilterLabel}
      onClearPairFilter={() => { history.beforeSearch(); setPairFilter(null); }}
      onSelectRoom={onSelectRoom}
      feedRef={history.feedRef}
      onScroll={history.handleScroll}
      scrollToBottom={scrollToBottom}
      away={history.away}
      unread={mode === 'live' && history.away ? countRoomUnread(view, activeRoom, seenSeq) : history.unread}
      start={history.start}
      end={history.end}
      onLoadOlder={history.loadOlder}
      onLoadNewer={history.loadNewer}
      match={history.index}
      onNavigate={history.navigate}
      onJumpToEntry={history.jumpTo}
      onReturnFromJump={history.returnToPreviousPosition}
      canReturnFromJump={history.canReturn}
    />
  );
}
