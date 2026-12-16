import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { type Member, rootId } from '@claw-view';
import { Avatar } from './Avatar';
import { Icon } from './Icons';
import { LedgerView } from './LedgerView';
import { resolveMemberVisual } from '../lib/avatars';
import {
  buildRoomFeed,
  resolveRoomMemberId,
} from '../lib/chatModel';
import { ChatComposer, type ComposerHandle, type Draft, type Recipient } from './ChatComposer';
import { actorLabel, memberStatusText } from '../lib/format';
import { DEMO_CREW } from '../lib/demoData';
import { buildDemoConversation } from './chat/DemoRoom';
import { buildLiveConversation } from './chat/LiveRoom';
import { RoomShell } from './chat/RoomShell';
import { type ChatPaneProps, type DemoFollowUp } from './chat/types';

export type { ChatPaneProps, DemoFollowUp };

/**
 * Chat surface orchestrator.
 *
 * Owns the state that must survive room switches (drafts, search, scroll anchoring)
 * and decides which renderer builds the current room. Room contents themselves live
 * in `chat/DemoRoom.tsx` and `chat/LiveRoom.tsx`; the frame lives in `chat/RoomShell.tsx`.
 */
export function ChatPane(props: ChatPaneProps) {
  // Keep unsent text in memory. The same member ID can occur in unrelated runs.
  const [drafts] = useState(() => new Map<string, Draft>());
  const session = props.mode === 'demo' ? 'demo' : [props.workspacePath, props.view.runId];
  const key = JSON.stringify([session, props.room]);
  return <ChatRoom key={key} {...props} drafts={drafts} draftKey={key} />;
}

function ChatRoom(props: ChatPaneProps & { drafts: Map<string, Draft>; draftKey: string }) {
  const {
    mode,
    view,
    room,
    touchedFiles,
    frame,
    nowMs,
    workspacePath,
    profiles,
    recentRuns,
    limits,
    resources,
    pluginCommands,
    tauriAvailable,
    bridgeError,
    onReconnectBridge,
    demoStep,
    demoOption,
    demoOpted,
    demoDraft,
    demoAnswerText,
    demoFollowUps,
    onSelectRoom,
    onOpenLiveFile,
    onOpenDemoFile,
    onOpenPreview,
    onSelectDemoOption,
    onChangeDemoDraft,
    onSubmitDemoAnswer,
    onSubmitDemoFollowUp,
    onSubmitLiveInput,
    onRunSlashCommand,
    onReplyLiveQuestion,
    onStopLiveRun,
    onResumeRun,
    onOpenModal,
    onSwitchMode,
  } = props;

  const { drafts, draftKey } = props;
  const feedRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [tracesEnabled, setTracesEnabled] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [teamMemberFilter, setTeamMemberFilter] = useState<string>('');
  const [profileExpanded, setProfileExpanded] = useState(false);
  const showTraces = tracesEnabled || Boolean(searchQuery.trim());
  const [baseline] = useState(view.items.at(-1)?.seq ?? -1);
  const [expandedTraces, setExpandedTraces] = useState<Record<string, boolean>>({});
  const rId = rootId(view);

  // Normalize rooms
  const safeDemoRoom =
    room === 'dm' ||
    room === 'root' ||
    (room === 'team' && demoStep >= 1) ||
    (demoStep >= 1 && ['1', '2', '3'].includes(room))
      ? room
      : 'dm';

  const activeMemberId = resolveRoomMemberId(room, rId);
  const activeMember: Member | undefined = activeMemberId ? view.members[activeMemberId] : undefined;
  const safeLiveRoom =
    room === 'dm' || room === 'team' || room === 'root' || (room.startsWith('member:') && activeMember)
      ? room
      : 'dm';

  const activeRoom = mode === 'demo' ? safeDemoRoom : safeLiveRoom;
  const inbox = activeRoom === 'dm';
  const group = activeRoom === 'team';

  // Mention options for current mode
  const allMentionOptions: Recipient[] = useMemo(() => {
    if (mode === 'demo') {
      const visible = demoStep >= 1 ? DEMO_CREW : [DEMO_CREW[0]!];
      return visible.map((m) => ({
        id: String(m.id),
        label: m.name,
        color: m.color,
        face: m.face,
        cls: m.cls,
        desc: m.role,
        aliases: m.id === 0 ? ['领队', 'orchestrator', 'root', '0'] : [m.name, String(m.id)],
      }));
    }
    const members = view.order
      .map((id) => view.members[id])
      .filter((m): m is Member => Boolean(m && m.status !== 'retired'));
    if (members.length === 0) {
      const rootVisFallback = resolveMemberVisual(view, undefined, true, frame);
      return [
        {
          id: '__root__',
          label: '领队',
          color: rootVisFallback.color,
          face: rootVisFallback.face,
          cls: rootVisFallback.cls,
          desc: '统筹协调与交付',
          aliases: ['领队', 'root', 'orchestrator'],
        },
      ];
    }
    return members.map((m) => {
      const isRoot = m.id === rId;
      const vis = resolveMemberVisual(view, m, isRoot, frame);
      const label = actorLabel(view, m.id);
      const aliases = isRoot ? ['领队', m.name, m.id, 'root', 'orchestrator'] : [m.name, m.id];
      return {
        id: m.id,
        label,
        color: vis.color,
        face: vis.face,
        cls: vis.cls,
        desc: isRoot ? '统筹协调与交付' : memberStatusText(view, m),
        aliases,
      };
    });
  }, [mode, demoStep, view, view.order.length, view.seq, rId, frame]);

  // Ctrl+F / Cmd+F opens in-room message search
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        if (room === 'ledger' || document.querySelector('.modal-backdrop')) return;
        e.preventDefault();
        setSearchOpen(true);
        window.requestAnimationFrame(() => searchInputRef.current?.focus());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [room]);

  const liveFeedEntries = useMemo(() => {
    if (mode !== 'live' || room === 'ledger') return [];
    return buildRoomFeed(view, safeLiveRoom, {
      showTraces: safeLiveRoom === 'dm' ? false : showTraces,
      memberFilter: safeLiveRoom === 'team' ? teamMemberFilter : '',
      searchQuery,
    });
  }, [mode, room, view, view.items.length, view.seq, safeLiveRoom, showTraces, teamMemberFilter, searchQuery]);

  const toggleTrace = (key: string) => {
    setExpandedTraces((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const pinned = useRef(true);
  const [away, setAway] = useState(false);
  const [unread, setUnread] = useState(0);
  const count = mode === 'demo' ? demoStep + demoFollowUps.length : liveFeedEntries.length;
  const previousCount = useRef(count);
  const last = view.items.at(-1);

  function scrollToBottom() {
    const feed = feedRef.current;
    if (!feed) return;
    feed.scrollTop = feed.scrollHeight;
    pinned.current = true;
    setAway(false);
    setUnread(0);
  }

  function handleScroll() {
    const el = feedRef.current!;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    setAway(!pinned.current);
    if (pinned.current) setUnread(0);
  }

  useLayoutEffect(() => {
    if (room === 'ledger') return;
    previousCount.current = count;
    scrollToBottom();
  }, [showTraces, teamMemberFilter, searchQuery]);

  useLayoutEffect(() => {
    if (room === 'ledger') return;
    const added = count - previousCount.current;
    previousCount.current = count;
    if (pinned.current) scrollToBottom();
    else if (added > 0) setUnread((n) => n + added);
  }, [count, last?.seq, last?.text.length]);

  // Follow a growing editor or a narrower chat pane only when already at the end.
  useLayoutEffect(() => {
    if (room === 'ledger') return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) scrollToBottom();
      else handleScroll();
    });
    observer.observe(feedRef.current!);
    return () => observer.disconnect();
  }, []);

  const messageComposer = (defaultTarget: string, placeholder?: string) => (
    <ChatComposer
      ref={composerRef}
      draft={drafts.get(draftKey)}
      onDraft={(draft) => {
        if (!draft.text && !draft.targetId) drafts.delete(draftKey);
        else drafts.set(draftKey, draft);
      }}
      context={{ profiles, recentRuns, limits, resources, pluginCommands }}
      recipients={inbox || group ? allMentionOptions : undefined}
      defaultTarget={defaultTarget}
      placeholder={placeholder}
      commandsOnly={mode === 'live' && !tauriAvailable}
      onCommand={onRunSlashCommand}
      onSend={async (text, target) => {
        scrollToBottom();
        if (mode === 'demo') {
          onSubmitDemoFollowUp(text, activeRoom, Number(target));
          return true;
        }
        return onSubmitLiveInput(text, target === '__root__' ? undefined : target);
      }}
      onStop={mode === 'live' && view.status === 'running' ? onStopLiveRun : undefined}
    />
  );

  function closeSearch() {
    setSearchQuery('');
    setSearchOpen(false);
  }

  const shellProps = {
    inbox,
    group,
    searchOpen,
    searchQuery,
    onSearchQuery: setSearchQuery,
    onCloseSearch: closeSearch,
    onOpenSearch: () => setSearchOpen(true),
    searchInputRef,
    tracesEnabled,
    onToggleTraces: () => setTracesEnabled((v) => !v),
    profileExpanded,
    onToggleProfile: () => setProfileExpanded((v) => !v),
    teamMemberFilter,
    onTeamMemberFilter: setTeamMemberFilter,
    onSelectRoom,
    feedRef,
    onScroll: handleScroll,
    scrollToBottom,
    away,
    unread,
  };

  /* ---------------- LEDGER ROOM ---------------- */
  if (room === 'ledger') {
    return (
      <section id="chat">
        <div className="pane-head">
          <button className="back-btn" onClick={() => onSelectRoom('dm')}>
            <Icon name="back" />
            <span>我的消息</span>
          </button>
          <Avatar kind="ledger" />
          <span className="name">统计</span>
          <span className="meta">实时运行指标</span>
        </div>
        <div className="scroll" id="feed" ref={feedRef}>
          <div className="feed-col">
            <LedgerView
              mode={mode}
              view={view}
              touchedFiles={touchedFiles}
              demoStep={demoStep}
              frame={frame}
              nowMs={nowMs}
            />
          </div>
        </div>
      </section>
    );
  }

  const conversation = mode === 'demo'
    ? buildDemoConversation({
        props,
        safeDemoRoom,
        inbox,
        group,
        searchQuery,
        teamMemberFilter,
        tracesEnabled,
        expandedTraces,
        toggleTrace,
        scrollToBottom,
        messageComposer,
        composerRef,
        showTraces,
        activeRoom,
      })
    : buildLiveConversation({
        props,
        safeLiveRoom,
        inbox,
        group,
        searchQuery,
        teamMemberFilter,
        tracesEnabled,
        expandedTraces,
        toggleTrace,
        scrollToBottom,
        messageComposer,
        composerRef,
        drafts,
        draftKey,
        liveFeedEntries,
        activeRoom,
        activeMember,
        baseline,
      });

  const workers = conversation.members.filter((m) => m.working);
  const hasActivity = inbox && workers.length > 0 && !conversation.pending;
  const status = hasActivity
    ? `${workers.map((m) => m.name).join('、')} 正在工作`
    : conversation.subtitle;

  return <RoomShell data={conversation} status={status} hasActivity={hasActivity} {...shellProps} />;
}
