import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { type Member, rootId } from '@claw-view';
import { Avatar } from './Avatar';
import { Icon } from './Icons';
import { LedgerView } from './LedgerView';
import { resolveMemberVisual } from '../lib/avatars';
import { buildRoomFeed, resolveRoomMemberId, type MessageFilter } from '../lib/chatModel';
import { ChatComposer, type ComposerHandle, type Draft, type Recipient } from './ChatComposer';
import { actorLabel, memberStatusText } from '../lib/format';
import { DEMO_CREW } from '../lib/demoData';
import { buildDemoConversation } from './chat/DemoRoom';
import { buildLiveConversation } from './chat/LiveRoom';
import { RoomShell } from './chat/RoomShell';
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
  const session = props.mode === 'demo' ? 'demo' : [props.workspacePath, props.view.runId || lastSession.current.runId];
  const key = JSON.stringify([session, props.room]);
  if (props.room === 'ledger') return <section id="chat">
    <div className="pane-head">
      <button className="back-btn" onClick={() => props.onSelectRoom('dm')}><Icon name="back" /><span>我的消息</span></button>
      <Avatar kind="ledger" /><span className="name">统计</span><span className="meta">实时运行指标</span>
    </div>
    <div className="scroll" id="feed"><div className="feed-col"><LedgerView mode={props.mode} view={props.view}
      touchedFiles={props.touchedFiles} demoStep={props.demoStep} active={!props.disconnected && props.view.status === 'running'} /></div></div>
  </section>;
  if (!rooms.has(key)) rooms.set(key, {});
  return <ChatRoom key={key} {...props} drafts={drafts} draftKey={key} saved={rooms.get(key)!} />;
}

function ChatRoom(props: ChatPaneProps & { drafts: Map<string, Draft>; draftKey: string; saved: RoomHistory }) {
  const { mode, view, room, revision, disconnected, bridgeError, switchingSession, resetDirectedTargetAfterSend = true,
    workspacePath, activeSessionKey, activeWorkspaceKey, onErrorToast,
    profiles, recentRuns, limits, resources, pluginCommands,
    tauriAvailable, demoStep, onSelectRoom, onSubmitDemoFollowUp, onSubmitLiveInput, onRunSlashCommand,
    onStopLiveRun, drafts, draftKey, saved } = props;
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
  const scrollToBottom = () => scroll.current();
  const [tracesEnabled, setTracesEnabled] = useState(saved.traces ?? true);
  const [searchOpen, setSearchOpen] = useState(saved.searching ?? false);
  const [searchQuery, setSearchQuery] = useState(saved.query ?? '');
  const [typeFilter, setTypeFilter] = useState<MessageFilter>(saved.typeFilter ?? '');
  const [teamMemberFilter, setTeamMemberFilter] = useState(saved.filter ?? '');
  const currentFilters = useRef({ typeFilter, teamMemberFilter });
  currentFilters.current = { typeFilter, teamMemberFilter };
  const filterSnapshot = useRef<typeof currentFilters.current | undefined>(undefined);
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;
  const [profileExpanded, setProfileExpanded] = useState(saved.profile ?? false);
  const [overviewExpanded, setOverviewExpanded] = useState(saved.overview ?? false);
  const [expandedTraces, setExpandedTraces] = useState<Record<string, boolean>>(saved.expanded ?? {});
  const [baseline] = useState(view.items.at(-1)?.seq ?? -1);
  const showTraces = tracesEnabled || typeFilter === 'trace' || Boolean(searchQuery.trim());
  const rId = rootId(view);
  const activeMemberId = resolveRoomMemberId(room, rId);
  const activeMember = activeMemberId ? view.members[activeMemberId] : undefined;
  const safeLiveRoom = room === 'dm' || room === 'team' || room === 'root' || (room.startsWith('member:') && activeMember) ? room : 'dm';
  const safeDemoRoom = room === 'dm' || room === 'root' || (demoStep >= 1 && ['team', '1', '2', '3'].includes(room)) ? room : 'dm';
  const activeRoom = mode === 'demo' ? safeDemoRoom : safeLiveRoom;
  const inbox = activeRoom === 'dm';
  const group = activeRoom === 'team';
  const allMentionOptions: Recipient[] = useMemo(() => {
    if (mode === 'demo') return (demoStep >= 1 ? DEMO_CREW : [DEMO_CREW[0]!]).map(m => ({
      id: String(m.id), label: m.name, color: m.color, face: m.face, cls: m.cls, desc: m.role,
      aliases: m.id === 0 ? ['领队', 'orchestrator', 'root', '0'] : [m.name, String(m.id)],
    }));
    const members = view.order.map(id => view.members[id]).filter((m): m is Member => Boolean(m && m.status !== 'retired'));
    if (!members.length) return [{ id: '__root__', label: '领队', ...resolveMemberVisual(view, undefined, true),
      desc: '统筹协调与交付', aliases: ['领队', 'root', 'orchestrator'] }];
    return members.map(m => ({
      id: m.id,
      label: actorLabel(view, m.id),
      ...resolveMemberVisual(view, m, m.id === rId),
      desc: memberStatusText(view, m),
      canDirectReply: m.id === rId || m.contacts?.includes('user'),
      aliases: [m.name, m.id, ...(m.id === rId ? ['领队', 'root', 'orchestrator'] : [])],
    }));
  }, [mode, demoStep, view, revision, rId]);
  const liveFeedEntries = useMemo(() => mode !== 'live' ? [] : buildRoomFeed(view, safeLiveRoom, {
    showTraces: inbox ? Boolean(searchQuery.trim()) : showTraces,
    memberFilter: teamMemberFilter, searchQuery, typeFilter,
  }), [mode, view, revision, safeLiveRoom, inbox, group, showTraces, teamMemberFilter, searchQuery, typeFilter]);
  const toggleTrace = (key: string) => setExpandedTraces(prev => ({ ...prev, [key]: !prev[key] }));
  const messageComposer = (defaultTarget: string, placeholder?: string, before?: React.ReactNode) => <>
    {before}
    <ChatComposer ref={composerRef}
    draft={drafts.get(draftKey)} onDraft={draft => {
      if (!draft.text && !draft.targetId && !(draft.attachments && draft.attachments.length > 0)) drafts.delete(draftKey); else drafts.set(draftKey, draft);
    }} context={{
      profiles,
      recentRuns,
      limits,
      resources,
      pluginCommands,
      members: view.order
        .map(id => view.members[id])
        .filter((m): m is Member => Boolean(m))
        .map(m => ({ id: m.id, name: actorLabel(view, m.id), status: m.status })),
    }}
    recipients={inbox || group ? allMentionOptions : undefined} defaultTarget={defaultTarget} placeholder={placeholder}
    routing={routing} workspacePath={workspacePath} onError={onErrorToast}
    disconnected={disconnected} busy={switchingSession} resetDirectedTargetAfterSend={resetDirectedTargetAfterSend} commandsOnly={mode === 'live' && !tauriAvailable} onCommand={onRunSlashCommand}
    onSend={async (text, target, attachments) => {
      scrollToBottom();
      if (mode === 'demo') { onSubmitDemoFollowUp(text || (attachments?.length ? `[已附加 ${attachments.length} 张图片]` : ''), activeRoom, Number(target)); return true; }
      return onSubmitLiveInput(text, target === '__root__' ? undefined : target, attachments);
    }} onStop={mode === 'live' && view.status === 'running' && !disconnected ? onStopLiveRun : undefined} />
  </>;
  const common = { props, inbox, group, searchQuery, teamMemberFilter, typeFilter, tracesEnabled, expandedTraces,
    toggleTrace, scrollToBottom, messageComposer, composerRef, activeRoom };
  const conversation = mode === 'demo' ? buildDemoConversation({ ...common, safeDemoRoom, showTraces })
    : buildLiveConversation({ ...common, safeLiveRoom, drafts, draftKey, liveFeedEntries, activeMember, baseline });
  const history = useRoomHistory(saved, conversation.keys, searchQuery.trim(), `${teamMemberFilter}:${tracesEnabled}:${typeFilter}`, revision);
  scroll.current = history.scrollToBottom;
  function changeSearch(value: string) { history.beforeSearch(); setSearchQuery(value); }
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
    }
  }
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!e.shiftKey && !e.altKey && !e.isComposing && !e.defaultPrevented && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && !document.querySelector('.modal-backdrop')) {
        e.preventDefault(); openSearch();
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
    Object.assign(saved, { traces: tracesEnabled, expanded: expandedTraces, filter: teamMemberFilter,
      typeFilter, profile: profileExpanded, overview: overviewExpanded, query: searchQuery, searching: searchOpen });
  }, [saved, tracesEnabled, expandedTraces, teamMemberFilter, profileExpanded, overviewExpanded, searchQuery, searchOpen, typeFilter]);
  const workers = conversation.members.filter(m => m.working);
  const hasActivity = !disconnected && inbox && workers.length > 0 && !conversation.pending;
  const status = disconnected && bridgeError ? '后台服务异常 · 草稿可继续编辑' : hasActivity ? `${workers.map(m => m.name).join('、')} 正在工作` : conversation.subtitle;
  return <RoomShell data={conversation} status={status} hasActivity={hasActivity} inbox={inbox} group={group}
    searchOpen={searchOpen} searchQuery={searchQuery} onSearchQuery={changeSearch} onCloseSearch={closeSearch} onOpenSearch={openSearch}
    searchInputRef={searchInputRef} tracesEnabled={tracesEnabled} onToggleTraces={() => setTracesEnabled(v => !v)}
    profileExpanded={profileExpanded} onToggleProfile={() => setProfileExpanded(v => !v)}
    overviewExpanded={overviewExpanded} onToggleOverview={() => setOverviewExpanded(v => !v)} disconnected={disconnected}
    typeFilter={typeFilter} onTypeFilter={value => { history.beforeSearch(); setTypeFilter(value); }}
    teamMemberFilter={teamMemberFilter} onTeamMemberFilter={id => { history.beforeSearch(); setTeamMemberFilter(id); }} onSelectRoom={onSelectRoom}
    feedRef={history.feedRef} onScroll={history.handleScroll} scrollToBottom={scrollToBottom} away={history.away} unread={history.unread}
    start={history.start} end={history.end} onLoadOlder={history.loadOlder} match={history.index} onNavigate={history.navigate}
    onJumpToEntry={history.jumpTo} onReturnFromJump={history.returnToPreviousPosition} canReturnFromJump={history.canReturn} />;
}
