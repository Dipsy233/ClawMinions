import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { type Member, rootId } from '@claw-view';
import { Avatar } from './Avatar';
import { Icon } from './Icons';
import { resolveMemberVisual } from '../lib/avatars';
import { buildRoomFeed, resolveRoomMemberId, type MessageFilter } from '../lib/chatModel';
import { buildDraftScopeKey, setDraftPreview } from '../lib/draftPreviewStore';
import { ChatComposer, type ComposerHandle, type Draft, type Recipient } from './ChatComposer';
import { actorLabel, memberStatusText, uiTerm } from '../lib/format';
import { DEMO_CREW } from '../lib/demoData';
import { buildDemoConversation } from './chat/DemoRoom';
import { buildLiveConversation } from './chat/LiveRoom';
import { RoomShell } from './chat/RoomShell';
import { FrozenFeedChunk, LiveTailChunk } from './chat/FeedChunks';
import { getActiveWordConfig } from '../lib/format';
import { type ChatPaneProps, type DemoFollowUp } from './chat/types';
import { useRoomHistory, type RoomHistory } from '../hooks/useRoomHistory';

export type { ChatPaneProps, DemoFollowUp };

interface LastSeenByRoom {
  scope: string;
  byRoom: Map<string, number>;
}

export function ChatPane(props: ChatPaneProps) {
  const [drafts] = useState(() => new Map<string, Draft>());
  const [rooms] = useState(() => new Map<string, RoomHistory>());
  const lastSeenRef = useRef<LastSeenByRoom>({ scope: '', byRoom: new Map() });
  // A reconnect clears the view while awaiting its snapshot; keep the draft's run namespace.
  const lastSession = useRef({ workspace: props.workspacePath, runId: props.view.runId });
  if (lastSession.current.workspace !== props.workspacePath || props.view.runId || !props.disconnected) {
    lastSession.current = { workspace: props.workspacePath, runId: props.view.runId };
  }
  const effectiveRunId = props.view.runId || lastSession.current.runId;
  const session = props.mode === 'demo' ? 'demo' : [props.workspacePath, effectiveRunId];
  const scopeStr = JSON.stringify(session);
  if (lastSeenRef.current.scope !== scopeStr) {
    lastSeenRef.current = { scope: scopeStr, byRoom: new Map() };
  }
  const key = JSON.stringify([session, props.room]);
  if (!rooms.has(key)) rooms.set(key, {});
  return (
    <ChatRoom
      key={key}
      {...props}
      effectiveRunId={effectiveRunId}
      seenByRoom={lastSeenRef.current.byRoom}
      drafts={drafts}
      draftKey={key}
      saved={rooms.get(key)!}
    />
  );
}

function ChatRoom(
  props: ChatPaneProps & {
    effectiveRunId?: string;
    seenByRoom: Map<string, number>;
    drafts: Map<string, Draft>;
    draftKey: string;
    saved: RoomHistory;
  },
) {
  const {
    mode, view, room, revision, disconnected, bridgeError, switchingSession, resetDirectedTargetAfterSend = true,
    workspacePath, activeSessionKey, activeWorkspaceKey, onErrorToast,
    profiles = [], recentRuns = [], limits = {}, resources = null, pluginCommands = [], touchedFiles = [],
    tauriAvailable, demoStep, onSelectRoom, onSubmitDemoFollowUp, onSubmitLiveInput, onRunSlashCommand,
    onStopLiveRun, effectiveRunId, seenByRoom, drafts, draftKey, saved,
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

  const [profileExpanded, setProfileExpanded] = useState(saved.profile ?? false);
  const [overviewExpanded, setOverviewExpanded] = useState(saved.overview ?? false);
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
    room === 'dm' || room === 'root' || (demoStep >= 1 && ['team', '1', '2', '3'].includes(room))
      ? room
      : 'dm';
  const activeRoom = mode === 'demo' ? safeDemoRoom : safeLiveRoom;
  const inbox = activeRoom === 'dm';
  const group = activeRoom === 'team';

  // Capture static unread baseline upon entering this room, then keep seenByRoom updated while inside it
  const [unreadBaseline] = useState(() => {
    const priorSeen = seenByRoom.get(activeRoom);
    const currentLastSeq = view.items.at(-1)?.seq ?? -1;
    if (priorSeen === undefined) {
      seenByRoom.set(activeRoom, currentLastSeq);
      return -1;
    }
    return priorSeen < currentLastSeq ? priorSeen : -1;
  });

  useEffect(() => {
    const currentLastSeq = view.items.at(-1)?.seq ?? -1;
    const prev = seenByRoom.get(activeRoom) ?? -1;
    if (currentLastSeq > prev) {
      seenByRoom.set(activeRoom, currentLastSeq);
    }
  }, [activeRoom, seenByRoom, view.items.length, revision]);

  const showTraces = tracesEnabled || typeFilter === 'trace' || Boolean(searchQuery.trim());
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
      return (demoStep >= 1 ? DEMO_CREW : [DEMO_CREW[0]!]).map((m) => ({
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
        isLeader,
        canDirectReply: canDirect,
        roleBadgeLabel: isLeader ? leaderTerm : canDirect ? '直连' : '内部邮箱',
        modelName: resolveMemberActualModel(m.model),
        aliases: [m.name, m.id, ...(isLeader ? [leaderTerm, '领队', 'root', 'orchestrator'] : [])],
      };
    });
  }, [mode, demoStep, view, revision, rId, activeProfile]);

  const liveFeedEntries = useMemo(
    () =>
      mode !== 'live'
        ? []
        : buildRoomFeed(view, safeLiveRoom, {
            showTraces: inbox ? Boolean(searchQuery.trim()) : showTraces,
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
            Boolean(draft.targetId) ||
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
            .map((m) => ({ id: m.id, name: actorLabel(view, m.id), status: m.status })),
        }}
        recipients={inbox || group ? allMentionOptions : undefined}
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
        onSend={async (text, target, attachments) => {
          scrollToBottom();
          if (mode === 'demo') {
            onSubmitDemoFollowUp(
              text || (attachments?.length ? `[已附加 ${attachments.length} 张图片]` : ''),
              activeRoom,
              Number(target),
            );
            return true;
          }
          return onSubmitLiveInput(text, target === '__root__' ? undefined : target, attachments);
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
  const frozenStamp = frozenLast?.kind === 'item' ? frozenLast.item : frozenLast?.key;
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
  scroll.current = history.scrollToBottom;
  jumpRef.current = history.jumpTo;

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
        !document.querySelector('.modal-backdrop')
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
      profile: profileExpanded,
      overview: overviewExpanded,
      query: searchQuery,
      searching: searchOpen,
    });
  }, [saved, tracesEnabled, expandedTraces, teamMemberFilter, profileExpanded, overviewExpanded, searchQuery, searchOpen, typeFilter]);

  const workers = conversation.members.filter((m) => m.working);
  const hasActivity = !disconnected && inbox && workers.length > 0 && !conversation.pending;
  const status =
    disconnected && bridgeError
      ? '后台服务异常 · 草稿可继续编辑'
      : hasActivity
        ? `${workers.map((m) => m.name).join('、')} 正在工作`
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
      profileExpanded={profileExpanded}
      onToggleProfile={() => setProfileExpanded((v) => !v)}
      overviewExpanded={overviewExpanded}
      onToggleOverview={() => setOverviewExpanded((v) => !v)}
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
      unread={history.unread}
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
