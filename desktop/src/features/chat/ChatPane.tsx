import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { type Member, rootId } from '@claw-view';
import { Avatar } from '@claw-web/components/Avatar';
import { Icon } from '@claw-web/components/Icons';
import { resolveMemberVisual } from '@claw-web/lib/avatars';
import { buildRoomFeed, countRoomUnread, resolveRoomMemberId, type MessageFilter } from '@claw-web/lib/chatModel';
import { ChatComposer, type ComposerHandle, type Draft, type Recipient } from './ChatComposer';
import { actorLabel, memberStatusText, uiTerm } from '@claw-web/lib/format';
import { buildLiveConversation, feedEntryKey } from './LiveRoom';
import { useEarlierMessages } from './useEarlierMessages';
import { RoomShell } from './RoomShell';
import { FrozenFeedChunk, LiveTailChunk } from './FeedChunks';
import { getActiveWordConfig } from '@claw-web/lib/format';
import { type ChatPaneProps } from './types';
import { useRoomHistory, type RoomHistory } from './useRoomHistory';

export type { ChatPaneProps };

export function ChatPane(props: ChatPaneProps) {
  const [answerDrafts] = useState(() => new Map<string, Draft>());
  const [rooms] = useState(() => new Map<string, RoomHistory>());
  const key = JSON.stringify([props.roomDrafts.scope, props.room]);
  if (!rooms.has(key)) rooms.set(key, {});
  return (
    <ChatRoom
      key={key}
      {...props}
      answerDrafts={answerDrafts}
      saved={rooms.get(key)!}
    />
  );
}

function ChatRoom(
  props: ChatPaneProps & {
    answerDrafts: Map<string, Draft>;
    saved: RoomHistory;
  },
) {
  const {
    view, room, revision, disconnected, switchingSession, resetDirectedTargetAfterSend = true,
    workspacePath, activeSessionKey, activeWorkspaceKey, onErrorToast,
    profiles = [], recentRuns = [], limits = {}, resources = null, pluginCommands = [], touchedFiles = [],
    tauriAvailable, onSelectRoom, onSubmitLiveInput, onRunSlashCommand,
    onStopLiveRun, seenSeq, onRead, roomDrafts, answerDrafts, saved,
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
  const activeRoom = safeLiveRoom;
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
    const members = view.order
      .map((id) => view.members[id])
      .filter((m): m is Member => Boolean(m && m.status !== 'retired'));
    if (!members.length) {
      return [{
        id: '__root__',
        label: leaderTerm,
        ...resolveMemberVisual(view, undefined, true),
        desc: '开始新任务',
        isLeader: true,
        canDirectReply: true,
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
        modelName: resolveMemberActualModel(m.model),
        aliases: [m.name, m.id, ...(isLeader ? [leaderTerm, '领队', 'root', 'orchestrator'] : [])],
      };
    });
  }, [view, revision, rId, activeProfile]);

  const projectRoom = () => buildRoomFeed(view, safeLiveRoom, {
    showTraces: !inbox && showTraces,
    showSystem: inbox ? Boolean(searchQuery.trim()) : showSystem,
    memberFilter: teamMemberFilter,
    pairFilter: group ? pairFilter : null,
    searchQuery,
    typeFilter,
  });
  const liveFeedEntries = useMemo(projectRoom, [
    view, view.items, revision, safeLiveRoom, inbox, group, showTraces, showSystem,
    teamMemberFilter, pairFilter, searchQuery, typeFilter,
  ]);

  const toggleTrace = (traceKey: string) =>
    setExpandedTraces((prev) => ({ ...prev, [traceKey]: !prev[traceKey] }));

  const targetRoomModelName = activeMember
    ? resolveMemberActualModel(activeMember.model)
    : resolveMemberActualModel(rId ? view.members[rId]?.model : 'default');

  const messageComposer = (defaultTarget: string, placeholder?: string, before?: React.ReactNode) => (
    <>
      {before}
      <ChatComposer
        ref={composerRef}
        draft={roomDrafts.get(room)}
        onDraft={(draft) => roomDrafts.save(room, draft)}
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
        commandsOnly={!tauriAvailable}
        onCommand={onRunSlashCommand}
        onSend={async (text, targets, attachments) => {
          scrollToBottom();
          return onSubmitLiveInput(text, targets[0] === '__root__' ? undefined : targets, attachments);
        }}
        onStop={view.status === 'running' && !disconnected ? onStopLiveRun : undefined}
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
  const conversation = buildLiveConversation({
    ...common,
    safeLiveRoom,
    pairFilter: group ? pairFilter : null,
    onTogglePairFilter: group ? handleTogglePairFilter : undefined,
    onJumpToEntry: (entryKey) => jumpRef.current(entryKey),
    answerDrafts,
    liveFeedEntries,
    activeMember,
    baseline,
    unreadBaseline,
  });

  const historyRender = conversation.renderPage;
  const firstActive = liveFeedEntries.findIndex(entry => entry.kind === 'item' && entry.item.status === 'running');
  const frozenEnd = firstActive < 0 ? liveFeedEntries.length : firstActive;
  const frozenLast = frozenEnd > 0 ? liveFeedEntries[frozenEnd - 1] : undefined;
  const frozenStamp = frozenLast?.kind === 'item'
    ? `${frozenLast.item.seq}:${frozenLast.mergedTo?.join(',') ?? ''}`
    : frozenLast?.key;
  const decoration = JSON.stringify([activeWorkspaceKey, activeSessionKey, view.status === 'waiting', expandedTraces, getActiveWordConfig(), allMentionOptions.map(member => [member.id, member.label, member.canDirectReply]), pairFilter, searchQuery, typeFilter, unreadBaseline]);
  // Attachment backfills replace view.items without advancing the last sequence.
  const frozenRevision = useMemo(() => ({}), [view.items, frozenEnd, frozenStamp, decoration]);
  if (historyRender) {
    conversation.renderPage = (start, end) => <>
      <FrozenFeedChunk start={start} end={Math.min(end, frozenEnd)} revision={frozenRevision} decoration={decoration} render={historyRender} />
      <LiveTailChunk>{end > frozenEnd ? historyRender(Math.max(start, frozenEnd), end) : null}</LiveTailChunk>
    </>;
  }
  const filterKey = `${teamMemberFilter}:${tracesEnabled}:${typeFilter}:${pairFilter ? `${pairFilter[0]}-${pairFilter[1]}` : ''}`;
  const history = useRoomHistory(saved, conversation.keys, searchQuery.trim(), filterKey, revision);
  const earlier = useEarlierMessages(props, () => {
    const next = projectRoom();
    const firstKey = conversation.keys[0];
    // A broadcast split across pages takes the earlier recipient's key when reunited.
    const merged = firstKey && next.find(entry => entry.kind === 'item' &&
      entry.mergedSeqs?.some(seq => `it_${seq}` === firstKey) && feedEntryKey(entry) !== firstKey);
    return history.revealEarlier(next.map(feedEntryKey), merged ? feedEntryKey(merged) : undefined);
  });
  const latestSeq = view.items.at(-1)?.seq ?? -1;
  const canMarkRead = room === activeRoom && !disconnected && !switchingSession &&
    !history.away && !searchQuery.trim() && !teamMemberFilter && !typeFilter && !pairFilter;
  useEffect(() => {
    if (!canMarkRead || latestSeq <= seenSeq) return;
    const markVisible = () => { if (!document.hidden) onRead(activeRoom, latestSeq); };
    markVisible();
    document.addEventListener('visibilitychange', markVisible);
    return () => document.removeEventListener('visibilitychange', markVisible);
  }, [activeRoom, canMarkRead, latestSeq, seenSeq, onRead]);
  scroll.current = history.scrollToBottom;
  // A quote can refer to a recipient-specific row grouped into a broadcast in this room.
  jumpRef.current = (key) => {
    const row = liveFeedEntries.find(entry => feedEntryKey(entry) === key ||
      (entry.kind === 'item' && entry.mergedSeqs?.some(seq => `it_${seq}` === key)));
    if (row) history.jumpTo(feedEntryKey(row));
    else onErrorToast?.('原消息不在当前列表，请检查房间或筛选条件。');
  };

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
    if (!props.chatSearch) return;
    if (props.chatSearch.query !== undefined) changeSearch(props.chatSearch.query);
    openSearch();
    props.onChatSearchHandled();
  }, [props.chatSearch]);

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

  const pairFilterLabel = pairFilter
    ? `${actorLabel(view, pairFilter[0])} ↔ ${actorLabel(view, pairFilter[1])}`
    : undefined;

  return (
    <RoomShell
      data={conversation}
      actionsHost={props.actionsHost}
      inbox={inbox}
      group={group}
      searchOpen={searchOpen}
      searchQuery={searchQuery}
      onSearchQuery={changeSearch}
      onCloseSearch={closeSearch}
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
      unread={history.away ? countRoomUnread(view, activeRoom, seenSeq) : 0}
      start={history.start}
      end={history.end}
      earlier={earlier}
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
