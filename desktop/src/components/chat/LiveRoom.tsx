import React from 'react';
import { type ConvItem, type Member, rootId } from '@claw-view';
import { Avatar } from '../Avatar';
import { ChatBubble, type RoleMicroBadge } from '../ChatBubble';
import { CollapsibleTrace, extractFirstLine, extractLatestLine } from '../CollapsibleTrace';
import { Icon } from '../Icons';
import { resolveMemberVisual } from '../../lib/avatars';
import { findIdentityById, getViewIdentities, makeIdentity, type MemberIdentity } from '../../lib/mentions';
import { IdentityTag } from '../Mentions';
import {
  collectDeliveryChecks,
  getAskerMemberRoomId,
  isIncomingChatItem,
  isPeerMessageInMemberRoom,
  memberToRoomId,
  parseLeadingReplyQuote,
  resolveDefaultDmTarget,
  type FeedEntry,
  type ReplyQuoteRef,
} from '../../lib/chatModel';
import {
  actorLabel,
  extractQuestionChoices,
  formatWaitProgress,
  memberStatusText,
  renderPhrase,
  uiTerm,
} from '../../lib/format';
import { computeLiveRoomFocusAndAttention } from './liveRoomFocus';
import { DeliveryEvidence } from './DeliveryEvidence';
import { FeedEntry as FeedRow } from './FeedEntry';
import { ProcessGroup } from './ProcessGroup';
import { LiveAnswer } from './LiveAnswer';
import {
  clock,
  computeLiveBubbleGroupPos,
  extractEditedFilePath,
  TURN_GAP_MS,
  type ChatPaneProps,
  type Conversation,
  type RoomMember,
  type TurnMilestone,
} from './types';

/**
 * Live rooms (dm / team / member) rendered from the current `RunView`.
 *
 * Pure projection: no state, no effects. All interaction is delegated through props,
 * so this module can be unit-tested by feeding a synthetic `RunView`.
 */
export interface LiveRoomInput {
  props: ChatPaneProps;
  /** Normalized live room id: 'dm' | 'team' | 'root' | 'member:<id>'. */
  safeLiveRoom: string;
  inbox: boolean;
  group: boolean;
  searchQuery: string;
  teamMemberFilter: string;
  pairFilter?: [string, string] | null;
  onTogglePairFilter?: (a: string, b: string) => void;
  onJumpToEntry?: (key: string) => void;
  tracesEnabled: boolean;
  expandedTraces: Record<string, boolean>;
  toggleTrace: (key: string) => void;
  scrollToBottom: () => void;
  messageComposer: (defaultTarget: string, placeholder?: string, before?: React.ReactNode) => React.ReactNode;
  composerRef: React.RefObject<import('../ChatComposer').ComposerHandle | null>;
  drafts: Map<string, import('../ChatComposer').Draft>;
  draftKey: string;
  /** Live feed entries for the active room, already filtered/searched. */
  liveFeedEntries: FeedEntry[];
  /** Room id used for routing (resolved from `safeLiveRoom`). */
  activeRoom: string;
  /** Member owning the active member room, if any. */
  activeMember: Member | undefined;
  /** Sequence baseline captured when the room mounted. */
  baseline: number;
  /** Initial room unread baseline sequence (when room was entered with unread messages). */
  unreadBaseline?: number;
}

const fullDateTimeFmt = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function resolveMemberRoleBadge(member: Member | undefined, isRoot: boolean): RoleMicroBadge | undefined {
  if (isRoot) {
    const label = uiTerm('root');
    return { label, tone: 'leader', title: `${label} · 统筹协调与交付` };
  }
  if (!member) return undefined;
  if (member.contacts?.includes('user')) {
    return { label: '直连', tone: 'direct', title: '持有 "user" 联系端点，可直接向你汇报交付' };
  }
  return { label: '内部邮箱', tone: 'internal', title: '纯内部协作成员，通过异步邮箱与队友点对点协同' };
}

function summarizeForQuote(rawText: string, hasAttachments: boolean): string {
  const { body } = parseLeadingReplyQuote(rawText);
  const clean = body.replace(/\s+/g, ' ').trim();
  if (clean) return clean.slice(0, 110);
  return hasAttachments ? '[图片]' : '';
}

export function buildLiveConversation(input: LiveRoomInput): Conversation {
  const {
    props, safeLiveRoom, inbox, group, searchQuery, teamMemberFilter,
    pairFilter = null, onTogglePairFilter, onJumpToEntry,
    tracesEnabled, expandedTraces, toggleTrace, scrollToBottom, messageComposer,
  } = input;
  const {
    view, profiles, recentRuns,
    workspacePath, activeSessionKey, activeWorkspaceKey, onErrorToast,
    tauriAvailable, disconnected, bridgePhase, autoFollowDmTarget = true,
    onSelectRoom, onOpenLiveFile, onReplyLiveQuestion,
    onStopMinion, onRetryMinion,
    onResumeRun, onOpenModal, onSwitchMode,
  } = props;
  const attachmentRouting = (activeSessionKey || activeWorkspaceKey)
    ? {
        ...(activeSessionKey ? { sessionKey: activeSessionKey } : {}),
        ...(activeWorkspaceKey ? { workspaceKey: activeWorkspaceKey } : {}),
      }
    : undefined;
  const {
    drafts, liveFeedEntries, activeRoom, activeMember, baseline, unreadBaseline = -1, composerRef,
  } = input;
  const rId = rootId(view);
  const identities = getViewIdentities(view);

  const rootMember = rId ? view.members[rId] : undefined;
  const rootVis = resolveMemberVisual(view, rootMember, true);
  const activeProfile = profiles.find((p) => p.active) ?? profiles[0];
  const allMembers = view.order
    .map((id) => view.members[id])
    .filter((m): m is Member => Boolean(m));

  const memberRoomOf = (id: string | undefined): string | undefined => {
    const rid = memberToRoomId(id, rId);
    if (!rid) return undefined;
    if (rid === 'root') return 'root';
    return id && view.members[id] ? rid : undefined;
  };

  const resolveRecipient = (
    toId: string | undefined,
  ): { id?: string; name?: string; color?: string; identity?: MemberIdentity; roomId?: string } => {
    if (!toId) return {};
    if (toId === 'user' || toId === 'you') {
      const identity = identities[0]!;
      return { id: 'user', name: identity.label, color: identity.color, identity };
    }
    const directoryIdentity = findIdentityById(identities, toId);
    const targetMember = view.members[toId];
    const vis = resolveMemberVisual(view, targetMember, toId === rId);
    const identity = directoryIdentity
      ?? makeIdentity(toId, actorLabel(view, toId), vis.color, vis);
    return {
      id: toId,
      name: identity.label,
      color: identity.color,
      identity,
      roomId: memberRoomOf(toId),
    };
  };

  /** Map resolved recipients to clickable identity chips for the bubble meta row. */
  const recipientChips = (
    list: Array<ReturnType<typeof resolveRecipient>>,
  ) => list.map((r) => ({
    id: r.id,
    name: r.name ?? '?',
    color: r.color,
    identity: r.identity,
    onClick: r.roomId && r.roomId !== safeLiveRoom ? () => onSelectRoom(r.roomId!) : undefined,
  }));

  // Precompute static unread divider index (only when room had prior messages and incoming unread items exist)
  const unreadAnchorIdx = (() => {
    if (unreadBaseline < 0 || searchQuery.trim()) return -1;
    let sawOlder = false;
    for (let i = 0; i < liveFeedEntries.length; i++) {
      const e = liveFeedEntries[i]!;
      const seq = e.kind === 'item' ? e.item.seq : e.seq;
      if (seq <= unreadBaseline) {
        sawOlder = true;
        continue;
      }
      if (sawOlder && e.kind === 'item' && isIncomingChatItem(e.item)) {
        return i;
      }
    }
    return -1;
  })();

  const handleJumpToQuote = (seq?: number) => {
    if (seq === undefined || !onJumpToEntry) return;
    onJumpToEntry(`it_${seq}`);
  };

  const renderLiveTrace = (
    item: ConvItem,
    keyStr: string,
    opts: { showAgent?: boolean; indented?: boolean } = {},
  ) => {
    const senderId = item.from;
    const sender = senderId ? view.members[senderId] : undefined;
    const isSenderRoot = Boolean(senderId && senderId === rId);
    const senderVis = resolveMemberVisual(view, sender, isSenderRoot);
    const shouldPop = item.seq > baseline;
    const jumpRoom = memberRoomOf(senderId);

    if (item.kind === 'think') {
      const status = item.status ?? 'done';
      const summary =
        status === 'running'
          ? extractLatestLine(item.text) || '正在思考…'
          : extractFirstLine(item.text) || '思考过程';
      return (
        <CollapsibleTrace
          key={keyStr}
          kind="think"
          status={status}
          agentName={opts.showAgent ? actorLabel(view, senderId) : undefined}
          agentColor={opts.showAgent ? senderVis.color : undefined}
          summary={summary}
          detailText={item.text}
          durationMs={item.durationMs}
          startedAt={item.startedAt ?? item.at}
          onJumpAgent={
            opts.showAgent && jumpRoom && jumpRoom !== safeLiveRoom
              ? () => onSelectRoom(jumpRoom)
              : undefined
          }
          open={Boolean(expandedTraces[keyStr])}
          onToggleOpen={() => toggleTrace(keyStr)}
          animatePop={shouldPop}
          indented={opts.indented ?? true}
        />
      );
    }

    const rawTool = item.toolName ?? item.text.split(/\s+/)[0] ?? '';
    const summary =
      item.toolTarget ??
      (rawTool && item.text.startsWith(rawTool)
        ? item.text.slice(rawTool.length).trim()
        : item.text);
    const diffPath = extractEditedFilePath(item);

    return (
      <CollapsibleTrace
        key={keyStr}
        kind="tool"
        status={item.status ?? 'done'}
        agentName={opts.showAgent ? actorLabel(view, senderId) : undefined}
        agentColor={opts.showAgent ? senderVis.color : undefined}
        toolName={rawTool}
        summary={summary || rawTool}
        detailText={item.toolArgs ?? item.detail}
        resultText={item.toolResult}
        exitCode={item.exitCode}
        durationMs={item.durationMs}
        startedAt={item.startedAt ?? item.at}
        diffFilePath={diffPath}
        onOpenDiff={diffPath ? onOpenLiveFile : undefined}
        onJumpAgent={
          opts.showAgent && jumpRoom && jumpRoom !== safeLiveRoom
            ? () => onSelectRoom(jumpRoom)
            : undefined
        }
        open={Boolean(expandedTraces[keyStr])}
        onToggleOpen={() => toggleTrace(keyStr)}
        animatePop={shouldPop}
        indented={opts.indented ?? true}
      />
    );
  };

  const isMemberRoom = safeLiveRoom === 'root' || safeLiveRoom.startsWith('member:');
  const currentMemberObj: Member | undefined =
    safeLiveRoom === 'root' ? rootMember : activeMember;

  const canUseQuoteInRoom = Boolean(
    view.status !== 'waiting' &&
    (!activeRoom.startsWith('member:') || (activeMember?.status !== 'retired' && tauriAvailable)),
  );

  const renderLiveEntry = (entry: FeedEntry, idx: number) => {
    if (entry.kind === 'team_join') {
      const time = clock.format(entry.at);
      const inviter = actorLabel(view, entry.byId ?? rId);
      const inviteeNodes = entry.memberIds.map((id, i) => {
        const identity = findIdentityById(identities, id) ?? makeIdentity(id, actorLabel(view, id));
        return (
          <React.Fragment key={id}>
            {i > 0 && '、'}
            <IdentityTag identity={identity} className="sys-pill-chip" />
          </React.Fragment>
        );
      });
      return (
        <div className="sys-pill-row" key={entry.key}>
          <span>
            {safeLiveRoom === 'team'
              ? <>{inviter} 邀请 {inviteeNodes} 加入群聊 · {time}</>
              : <>{inviter} 组建了团队：{inviteeNodes} · {time}</>}
            {safeLiveRoom === 'dm' && (
              <button
                type="button"
                className="sys-pill-link"
                onClick={() => onSelectRoom('team')}
              >
                进入群聊 →
              </button>
            )}
          </span>
        </div>
      );
    }

    const item = entry.item;
    const { grouped, groupPos } = computeLiveBubbleGroupPos(liveFeedEntries, idx, unreadAnchorIdx);
    const keyStr = `it_${item.seq}`;
    const time = clock.format(item.at);
    const bodyText = item.text || renderPhrase(view, item.phrase);
    const shouldPop = item.seq > baseline;

    if (item.kind === 'user') {
      const recipientIds = entry.mergedTo?.length
        ? entry.mergedTo
        : (item.to ?? rId) ? [item.to ?? rId!] : [];
      const showUserRcpt = (safeLiveRoom === 'dm' || safeLiveRoom === 'team') && recipientIds.length > 0;
      const rcptList = showUserRcpt ? recipientIds.map((id) => resolveRecipient(id)) : [];
      const rcpt = rcptList[0] ?? {};
      const pairActive = Boolean(
        group &&
        pairFilter &&
        rcptList.length === 1 &&
        rcpt.id &&
        ((pairFilter[0] === 'user' && pairFilter[1] === rcpt.id) || (pairFilter[0] === rcpt.id && pairFilter[1] === 'user')),
      );
      const userQuoteRef: ReplyQuoteRef = {
        seq: item.seq,
        entryKey: keyStr,
        senderId: item.to ?? rId,
        senderName: uiTerm('you'),
        senderColor: 'var(--y)',
        excerpt: summarizeForQuote(bodyText, Boolean(item.attachments?.length)),
      };
      return (
        <ChatBubble
          key={keyStr}
          role="user"
          senderName={uiTerm('you')}
          senderColor="var(--y)"
          recipients={recipientChips(rcptList)}
          mentions={identities}
          pairSpotlightActive={pairActive}
          onTogglePairFilter={
            group && onTogglePairFilter && rcptList.length === 1 && rcpt.id
              ? () => onTogglePairFilter('user', rcpt.id!)
              : undefined
          }
          onQuoteReply={
            canUseQuoteInRoom
              ? () => composerRef.current?.quoteReply(userQuoteRef)
              : undefined
          }
          onJumpToQuote={onJumpToEntry ? handleJumpToQuote : undefined}
          time={time}
          text={bodyText}
          attachments={item.attachments}
          attachmentRouting={attachmentRouting}
          grouped={grouped}
          groupPos={groupPos}
          animatePop={shouldPop}
        />
      );
    }

    if (item.kind === 'sys') {
      return (
        <div className="sys-pill-row" key={keyStr}>
          <span>
            {bodyText} · {time}
          </span>
        </div>
      );
    }

    if (item.kind === 'think' || item.kind === 'act') {
      const showAgent = safeLiveRoom === 'team';
      return renderLiveTrace(item, keyStr, { showAgent, indented: true });
    }

    const fromId = item.from;
    const sender = fromId ? view.members[fromId] : undefined;
    const isSenderRoot = Boolean(fromId && fromId === rId);
    const vis = resolveMemberVisual(view, sender, isSenderRoot);
    const senderRoom = memberRoomOf(fromId);

    const isPeerInMemberRoom = Boolean(
      isMemberRoom && currentMemberObj && isPeerMessageInMemberRoom(item, currentMemberObj.id),
    );

    let recipientIds: string[] = [];
    if (entry.mergedTo?.length) {
      recipientIds = entry.mergedTo;
    } else if (safeLiveRoom === 'team') {
      if (item.to) {
        recipientIds = [item.to];
      } else if (item.kind === 'ask' || item.kind === 'deliver' || item.kind === 'notify') {
        recipientIds = ['user'];
      }
    } else if (isPeerInMemberRoom && item.to) {
      recipientIds = [item.to];
    }
    const rcptList = recipientIds.map((id) => resolveRecipient(id));
    const rcpt = rcptList[0] ?? {};

    const variant: 'default' | 'ask' | 'deliver' | 'notify' | 'warn' | 'err' | 'peer' | 'private' =
      item.kind === 'private'
        ? 'private'
        : item.kind === 'ask'
          ? view.status === 'waiting' && (!view.question?.actorId || view.question.actorId === fromId)
            ? 'ask'
            : 'default'
        : item.kind === 'deliver'
          ? 'deliver'
          : item.kind === 'notify'
            ? 'notify'
            : item.kind === 'err'
              ? 'err'
              : item.kind === 'warn'
                ? 'warn'
                : isPeerInMemberRoom
                  ? 'peer'
                  : 'default';

    const isErr = item.kind === 'err';
    const badge =
      item.kind === 'private'
        ? '模型草稿'
        : item.kind === 'ask'
          ? uiTerm('ask')
        : item.kind === 'deliver'
          ? uiTerm('deliver')
          : item.kind === 'notify'
              ? '进展'
            : isErr
              ? (fromId ? actorLabel(view, fromId) : undefined)
              : item.kind === 'warn'
                ? '提醒'
                : isPeerInMemberRoom
                  ? '协作'
                  : undefined;

    const showRoleMicroBadge = !isErr && (safeLiveRoom === 'team' || safeLiveRoom === 'dm') && allMembers.length > 1;
    const roleBadge = showRoleMicroBadge ? resolveMemberRoleBadge(sender, isSenderRoot) : undefined;

    const canClickSender = Boolean(!isErr && senderRoom && senderRoom !== safeLiveRoom);
    const canMention = Boolean(
      !isErr &&
      (safeLiveRoom === 'dm' || safeLiveRoom === 'team') &&
        view.status !== 'waiting' &&
        fromId &&
        view.members[fromId]?.status !== 'retired',
    );
    const canQuote = Boolean(
      !isErr &&
      canUseQuoteInRoom &&
      fromId &&
      view.members[fromId]?.status !== 'retired',
    );

    const senderDisplayName = isErr ? 'ERROR' : actorLabel(view, fromId);
    const agentQuoteRef: ReplyQuoteRef = {
      seq: item.seq,
      entryKey: keyStr,
      senderId: fromId,
      senderName: senderDisplayName,
      senderColor: vis.color,
      excerpt: summarizeForQuote(bodyText, Boolean(item.attachments?.length)),
    };

    const pairActive = Boolean(
      group &&
      pairFilter &&
      fromId &&
      rcptList.length === 1 &&
      rcpt.id &&
      ((pairFilter[0] === fromId && pairFilter[1] === rcpt.id) || (pairFilter[0] === rcpt.id && pairFilter[1] === fromId)),
    );

    return (
      <ChatBubble
        key={keyStr}
        role="agent"
        senderName={senderDisplayName}
        senderColor={isErr ? 'var(--r)' : vis.color}
        avatarFace={vis.face}
        avatarCls={vis.cls}
        avatarDim={vis.dimmed}
        recipients={recipientChips(rcptList)}
        mentions={identities}
        roleBadge={roleBadge}
        pairSpotlightActive={pairActive}
        onTogglePairFilter={
          group && onTogglePairFilter && fromId && rcptList.length === 1 && rcpt.id
            ? () => onTogglePairFilter(fromId, rcpt.id!)
            : undefined
        }
        onClickSender={canClickSender ? () => onSelectRoom(senderRoom!) : undefined}
        onMentionSender={canMention ? () => composerRef.current?.mention(fromId!) : undefined}
        onQuoteReply={canQuote ? () => composerRef.current?.quoteReply(agentQuoteRef) : undefined}
        onJumpToQuote={onJumpToEntry ? handleJumpToQuote : undefined}
        onRetrySender={
          isErr && fromId && fromId !== 'user' && onRetryMinion && tauriAvailable && !disconnected && view.members[fromId]?.status !== 'retired'
            ? () => void onRetryMinion(fromId)
            : undefined
        }
        time={time}
        variant={variant}
        evidence={item.kind === 'deliver' ? (
          <DeliveryEvidence
            files={[...new Set((isSenderRoot ? allMembers : sender ? [sender] : []).flatMap((m) => m.touchedFiles))]}
            checks={collectDeliveryChecks(view, isSenderRoot ? undefined : fromId, item.seq)}
            onOpenFile={onOpenLiveFile}
          />
        ) : undefined}
        badge={badge}
        text={bodyText}
        attachments={item.attachments}
        attachmentRouting={attachmentRouting}
        grouped={grouped}
        groupPos={groupPos}
        animatePop={shouldPop}
      />
    );
  };

  const members: RoomMember[] = allMembers.map((m) => {
    const isRoot = m.id === rId;
    const waitProgress = formatWaitProgress(view, m);
    const zeroTokSleeping = m.status === 'idle' && (m.stepBack || m.standby || m.requests >= 0);
    const rb = resolveMemberRoleBadge(m, isRoot);
    return {
      id: m.id,
      name: actorLabel(view, m.id),
      room: memberRoomOf(m.id)!,
      working: m.status === 'running' || m.status === 'retry',
      activity: waitProgress ?? memberStatusText(view, m),
      state: m.status,
      lastAt: m.lastAt,
      retired: m.status === 'retired',
      parentId: isRoot ? null : m.parentId,
      avatar: () => resolveMemberVisual(view, m, isRoot),
      profile: () => ({
        name: m.name,
        model: m.model,
        brief: m.brief,
        instructions: m.instructions,
        initialInstructions: m.initialInstructions,
        capabilities: m.capabilities,
        writablePaths: m.writablePaths,
        contacts: m.contacts.map((id) => actorLabel(view, id)),
        waitingFor: m.waitState?.waitingFor.map((id) => actorLabel(view, id)),
        touchedFiles: m.touchedFiles,
        onOpenFile: onOpenLiveFile,
        lookup: view.runId && tauriAvailable && !disconnected ? { ...attachmentRouting, runId: view.runId } : undefined,
      }),
      zeroTokSleeping,
      roleBadge: rb?.label,
    };
  });

  const workers = members.filter((m) => m.working);
  const pending = view.status === 'waiting' ? view.question : undefined;
  const asker = pending && actorLabel(view, pending.actorId ?? rId);
  const answering = !!pending && (inbox || group || safeLiveRoom === getAskerMemberRoomId(view));
  const member = currentMemberObj;
  const visual = member ? resolveMemberVisual(view, member, member.id === rId) : rootVis;

  // Milestones for right-edge minimalist `.turn-navigator`
  const milestones: TurnMilestone[] = [];
  for (const entry of liveFeedEntries) {
    if (entry.kind !== 'item') continue;
    const it = entry.item;
    if (it.kind !== 'user' && it.kind !== 'ask' && it.kind !== 'deliver') continue;
    const parsed = parseLeadingReplyQuote(it.text || '');
    const snippet = (parsed.body || renderPhrase(view, it.phrase)).replace(/\s+/g, ' ').trim().slice(0, 42);
    const prefix = it.kind === 'user'
      ? `${uiTerm('you')}：`
      : it.kind === 'ask'
        ? `${actorLabel(view, it.from)} ${uiTerm('ask')}：`
        : `${actorLabel(view, it.from)} ${uiTerm('deliver')}：`;
    milestones.push({
      key: `it_${it.seq}`,
      kind: it.kind,
      tip: `${clock.format(it.at)} · ${prefix}${snippet || (it.attachments?.length ? '[图片]' : '记录')}`,
    });
  }

  // The focus strip turns the current run into one sentence: actor + activity or wait reason.
  const touchedFilesList = [...new Set(allMembers.flatMap((m) => m.touchedFiles))];
  const touchedCount = touchedFilesList.length;
  const { focus, attention } = computeLiveRoomFocusAndAttention({
    view,
    allMembers,
    members,
    workers,
    member,
    rId,
    pending,
    asker,
    liveFeedEntries,
  });
  const retryTargetId = focus?.retryMemberId ?? focus?.failedMemberId;
  const focusAction = retryTargetId && onRetryMinion && tauriAvailable && !disconnected ? (
    <button
      type="button"
      className="mini-btn"
      onClick={() => void onRetryMinion(retryTargetId)}
      title={`不发送“继续”消息，直接从中断处原地重试 ${actorLabel(view, retryTargetId)}`}
    >
      <Icon name="refresh" className="ico-xs" /> 原地重试
    </button>
  ) : undefined;

  const groupTraceWorkers = group && tracesEnabled && !searchQuery.trim()
    ? workers.filter((worker) =>
        (!teamMemberFilter || teamMemberFilter === worker.id) &&
        (!pairFilter || pairFilter[0] === worker.id || pairFilter[1] === worker.id) &&
        !liveFeedEntries.some((e) => e.kind === 'item' && e.item.from === worker.id &&
          (e.item.kind === 'think' || e.item.kind === 'act') && e.item.status === 'running'))
    : [];

  // Ephemeral Presence Row in `dm` room when team members are actively running / retrying / waiting on peers
  const dmPresenceMembers = inbox && !disconnected && !searchQuery.trim() && !pending
    ? allMembers.filter((m) =>
        m.status === 'running' ||
        m.status === 'retry' ||
        (m.status === 'waiting' && Boolean(m.waitState?.waitingFor.length)))
    : [];

  const streamingMembers = !disconnected && !searchQuery.trim()
    ? (isMemberRoom && member ? [member] : inbox ? allMembers.filter(m => m.id === rId || m.contacts?.includes('user')) : [])
      .filter(m => m.status === 'running' && m.liveDraft?.trim())
    : [];

  const feedbackNode: React.ReactNode = (() => {
    const parts: React.ReactNode[] = [];

    if (dmPresenceMembers.length > 0) {
      const topThree = dmPresenceMembers.slice(0, 3);
      const summaryText = dmPresenceMembers
        .slice(0, 2)
        .map((m) => `${actorLabel(view, m.id)} ${memberStatusText(view, m)}`)
        .join(' · ');
      const jumpTarget = allMembers.length > 1 ? 'team' : (memberRoomOf(topThree[0]?.id) ?? 'root');
      parts.push(
        <button
          key="ephemeral_presence"
          type="button"
          className="ephemeral-presence-row"
          onClick={() => onSelectRoom(jumpTarget)}
          title="点击跳转到活跃协作现场"
        >
          <span className="presence-avatar-stack" aria-hidden="true">
            {topThree.map((m) => {
              const mv = resolveMemberVisual(view, m, m.id === rId);
              return <Avatar key={m.id} face={mv.face} cls={mv.cls} sm />;
            })}
          </span>
          <span className="presence-summary">{summaryText}</span>
          <Icon name="right" className="ico-xs" />
        </button>,
      );
    }

    for (const draftingMember of streamingMembers) {
      const member = draftingMember;
      const visual = resolveMemberVisual(view, member, member.id === rId);
      const isRootMember = member.id === rId;
      parts.push(
        <ChatBubble
          key={`streaming_draft_${member.id}`}
          role="agent"
          senderName={actorLabel(view, member.id)}
          senderColor={visual.color}
          avatarFace={visual.face}
          avatarCls={visual.cls}
          mentions={identities}
          time={clock.format(member.lastAt || Date.now())}
          badge="输出中"
          roleBadge={allMembers.length > 1 ? resolveMemberRoleBadge(member, isRootMember) : undefined}
          text={member.liveDraft!}
          streamingDraft
        />,
      );
    }

    for (const worker of groupTraceWorkers) {
      const m = view.members[worker.id]!;
      const key = `live_${worker.id}`;
      parts.push(
        <CollapsibleTrace
          key={key}
          kind="think"
          status="running"
          agentName={worker.name}
          agentColor={resolveMemberVisual(view, m, worker.id === rId).color}
          summary={memberStatusText(view, m)}
          detailText={m.liveThink || memberStatusText(view, m)}
          startedAt={m.lastAt}
          onJumpAgent={() => onSelectRoom(worker.room)}
          open={Boolean(expandedTraces[key])}
          onToggleOpen={() => toggleTrace(key)}
          indented={false}
        />,
      );
    }

    return parts.length > 0 ? parts : null;
  })();

  const showStandby = !searchQuery && (inbox || safeLiveRoom === 'root') && view.items.length === 0;
  const bridgeLoading = tauriAvailable && bridgePhase !== undefined && bridgePhase.kind !== 'ready' && bridgePhase.kind !== 'error';
  const bridgeReady = !tauriAvailable || !bridgePhase || bridgePhase.kind === 'ready';
  const standby = showStandby && (
    bridgeLoading ? (
      <div className="standby-card standby-booting" role="status" aria-live="polite">
        <div className="standby-head">
          <Avatar face={rootVis.face} cls="aroot" />
          <div>
            <h2>
              {bridgePhase?.kind === 'switching_workspace'
                ? '正在切换工作区…'
                : bridgePhase?.kind === 'reconnecting'
                  ? '正在恢复工作台连接…'
                  : '正在启动工作台…'}
            </h2>
            <p>
              {bridgePhase?.kind === 'switching_workspace'
                ? `目标工作区：${bridgePhase.targetWorkspace}`
                : workspacePath
                  ? `当前工作区：${workspacePath}`
                  : '正在载入工作区、模型配置与历史会话…'}
            </p>
          </div>
        </div>

        <div className="standby-grid" aria-hidden="true">
          <div className="standby-tile is-skeleton">
            <strong>模型配置</strong>
            <span>正在读取本机配置…</span>
          </div>
          <div className="standby-tile is-skeleton">
            <strong>历史运行</strong>
            <span>正在加载会话索引…</span>
          </div>
          <div className="standby-tile is-skeleton">
            <strong>工作区就绪</strong>
            <span>初始化协作运行时…</span>
          </div>
        </div>
      </div>
    ) : (
      <div className="standby-card">
        <div className="standby-head">
          <Avatar face={rootVis.face} cls="aroot" />
          <div>
            <h2>开启新对话</h2>
            <p>
              {tauriAvailable
                ? `当前工作区：${workspacePath || '(加载中...)'}`
                : '浏览器支持交互演示。运行真实任务请打开桌面端。'}
            </p>
          </div>
        </div>

        {bridgeReady && !activeProfile?.ready && tauriAvailable && (
          <div className="onboarding" aria-label="开始使用">
            <strong>快速上手</strong>
            <span>① 工作区 {workspacePath ? '✓ 已就绪' : '· 正在读取'}</span>
            <span>② 在下方卡片完成模型配置（填写 API Key / 协议）</span>
            <span>③ 输入任务目标，即可启动多智能体协作</span>
          </div>
        )}

        <div className="standby-grid">
          <button className="standby-tile" onClick={() => onOpenModal('models')}>
            <strong>模型配置</strong>
            <span>
              {activeProfile
                ? `${activeProfile.name} (${activeProfile.defaultModel})${activeProfile.ready ? '' : ' · 缺 Key'}`
                : '选择用于协作的模型'}
            </span>
          </button>
          <button className="standby-tile" onClick={() => onOpenModal('runs')}>
            <strong>历史运行 · {recentRuns.length}</strong>
            <span>{recentRuns[0] ? `最近：${recentRuns[0].goal || recentRuns[0].runId}` : '暂无历史记录'}</span>
          </button>
          <button className="standby-tile" onClick={() => onSwitchMode('demo')}>
            <strong>体验演示</strong>
            <span>查看团队协作示例</span>
          </button>
        </div>

        {recentRuns.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="d mono" style={{ fontSize: 11.5 }}>最近会话</div>
            {recentRuns.slice(0, 3).map((r) => (
              <button
                key={r.sessionKey || r.runId}
                className="modal-row"
                onClick={() => void onResumeRun(r.directory || r.runId, r.sessionKey)}
              >
                <div className="grow">
                  <div style={{ fontSize: 13 }}>{r.goal || r.runId}</div>
                  <div className="sub">
                    {r.runId} · {r.status}
                    {r.minions ? ` · ${r.minions} 人` : ''}
                  </div>
                </div>
                <span className="acc mono" style={{ fontSize: 12 }}>继续</span>
              </button>
            ))}
          </div>
        )}
      </div>
    )
  );

  const defaultInboxTarget = inbox
    ? resolveDefaultDmTarget(view, autoFollowDmTarget, '__root__')
    : (member?.id ?? rId ?? '__root__');

  function liveComposer() {
    if (disconnected) {
      return messageComposer(
        defaultInboxTarget,
        props.bridgeError ? '后台服务异常，重启后可发送（草稿已保留）…' : '正在准备运行环境，可先输入草稿…',
      );
    }
    if (answering && pending) {
      const key = JSON.stringify([workspacePath, view.runId, pending.actorId, pending.at, pending.text]);
      const choices = extractQuestionChoices(pending.text);
      return (
        <LiveAnswer
          key={key}
          initial={drafts.get(key)}
          name={asker!}
          choices={choices}
          routing={attachmentRouting}
          workspacePath={workspacePath}
          onError={onErrorToast}
          save={(draft) => drafts.set(key, draft)}
          send={async (text, attachments) => {
            scrollToBottom();
            const sent = await onReplyLiveQuestion(text, attachments);
            if (sent) drafts.delete(key);
            return sent;
          }}
        />
      );
    }
    if (pending) {
      return (
        <div className="inbar-ro is-pending-guide">
          <span>
            <strong>{asker}</strong> 正在等待你的回答（当前房间仅浏览上下文）
          </span>
          <button type="button" onClick={() => onSelectRoom(getAskerMemberRoomId(view) ?? 'dm')}>
            前往回答 →
          </button>
        </div>
      );
    }
    if (activeRoom.startsWith('member:') && (activeMember?.status === 'retired' || !tauriAvailable)) {
      return (
        <div className="inbar-ro">
          <span>{activeMember?.status === 'retired' ? `${activeMember.name} 已离开团队` : '当前仅可浏览历史记录'}</span>
          <button onClick={() => onSelectRoom('dm')}>返回我的消息</button>
        </div>
      );
    }
    const defaultTargetLabel = defaultInboxTarget && defaultInboxTarget !== '__root__'
      ? actorLabel(view, defaultInboxTarget)
      : undefined;
    const placeholder = !tauriAvailable ? '输入 / 使用命令，或切换至演示'
      : view.status === 'idle' ? '输入任务目标，或输入 / 使用命令'
        : member ? `发消息给 ${actorLabel(view, member.id)}`
          : inbox && defaultTargetLabel ? `回复 @${defaultTargetLabel}，或输入 @ 切换对象`
            : undefined;
    const pauseNotice = inbox && view.status === 'stopped' && retryTargetId && onRetryMinion && tauriAvailable && !disconnected ? (
      <div className="composer-pause-notice" role="status">
        <span><strong>{actorLabel(view, retryTargetId)} 已暂停</strong>{focus?.detail ? ` · ${focus.detail.replace(/ · 可原地重试或发消息继续$/, '')}` : ''}</span>
        <button type="button" onClick={() => void onRetryMinion(retryTargetId)}>
          <Icon name="refresh" className="ico-xs" /> 重试
        </button>
      </div>
    ) : undefined;
    return messageComposer(defaultInboxTarget, placeholder, pauseNotice);
  }

  const memberHeaderActions = (() => {
    if (!isMemberRoom || !member || !tauriAvailable || disconnected || member.status === 'retired') return undefined;
    const isWorking = member.status === 'running' || member.status === 'retry' || member.status === 'queued';
    const hasMemberActivity = member.usage.lastInput > 0 || member.usage.total > 0 || view.items.length > 0;
    const canRetry = !isWorking && (
      member.status === 'failed'
      || view.status === 'stopped'
      || (member.status === 'idle' && hasMemberActivity)
    );
    if (!isWorking && !canRetry) return undefined;
    return (
      <>
        {isWorking && onStopMinion && (
          <button
            type="button"
            className="mini-btn danger"
            onClick={() => void onStopMinion(member.id)}
            title={`仅停止 ${actorLabel(view, member.id)}，不影响其他队友`}
          >
            <Icon name="stop" className="ico-xs" /> 停止此成员
          </button>
        )}
        {canRetry && onRetryMinion && (
          <button
            type="button"
            className="mini-btn"
            onClick={() => void onRetryMinion(member.id)}
            title="不发送“继续”消息，直接从中断处原地重试"
          >
            <Icon name="refresh" className="ico-xs" /> 原地重试
          </button>
        )}
      </>
    );
  })();

  const shouldRenderTurnDivider = (idx: number): string | null => {
    if (idx <= 0 || searchQuery.trim()) return null;
    const curr = liveFeedEntries[idx];
    const prev = liveFeedEntries[idx - 1];
    if (!curr || !prev) return null;
    const currAt = curr.kind === 'item' ? curr.item.at : curr.at;
    const prevAt = prev.kind === 'item' ? prev.item.at : prev.at;
    const gap = currAt - prevAt;

    // Follow-up user turn (`resume` after an agent response/delivery)
    if (curr.kind === 'item' && curr.item.kind === 'user') {
      const prevWasAgentReply = prev.kind === 'item' && prev.item.kind !== 'user';
      if (prevWasAgentReply && gap >= 2000) {
        return `${fullDateTimeFmt.format(currAt)} · 追问续跑`;
      }
    }

    if (gap > TURN_GAP_MS) {
      return fullDateTimeFmt.format(currAt);
    }
    return null;
  };

  return {
    name: inbox ? uiTerm('inbox') : group ? uiTerm('group') : actorLabel(view, member?.id ?? rId),
    subtitle: inbox ? (asker ? `${asker} 等你回复` : '你与成员之间的消息')
      : group ? `${members.length} 名成员 · ${workers.length} 人工作中`
        : member ? [member.model, memberStatusText(view, member)].filter(Boolean).join(' · ') : '等待任务',
    statusDetail: focus?.detail,
    statusTone: focus?.tone,
    statusBadge: focus?.badge,
    statusAction: focusAction,
    headerActions: memberHeaderActions,
    touchedFileCount: touchedCount,
    onOpenFirstFile: touchedFilesList[0] ? () => onOpenLiveFile(touchedFilesList[0]!) : undefined,
    attentionEntryKey: attention?.key,
    attentionLabel: attention?.label,
    attentionDismissible: attention?.dismissible,
    avatar: isMemberRoom ? <Avatar face={visual.face} cls={visual.cls} dim={visual.dimmed} />
      : <Avatar kind={inbox ? 'dm' : 'group'} />,
    members,
    milestones,
    pending: asker,
    answering,
    count: liveFeedEntries.length,
    keys: liveFeedEntries.map((entry) => (entry.kind === 'item' ? `it_${entry.item.seq}` : entry.key)),
    content: showStandby ? standby : null,
    renderPage: (start, end) => {
      const rows: React.ReactNode[] = [];
      const completedTrace = (entry: FeedEntry | undefined) =>
        entry?.kind === 'item' &&
        (entry.item.kind === 'think' || entry.item.kind === 'act') &&
        entry.item.status === 'done';

      for (let i = start; i < Math.min(end, liveFeedEntries.length); i++) {
        const turnDividerLabel = shouldRenderTurnDivider(i);
        if (turnDividerLabel) {
          rows.push(
            <div key={`turn_div_${i}`} className="feed-turn-divider" role="separator">
              <span>{turnDividerLabel}</span>
            </div>,
          );
        }
        if (i === unreadAnchorIdx) {
          rows.push(
            <div key="unread_div" className="feed-unread-divider" role="separator">
              <span>── 以下为新消息 ──</span>
            </div>,
          );
        }

        const entry = liveFeedEntries[i]!;
        const key = entry.kind === 'item' ? `it_${entry.item.seq}` : entry.key;
        let last = i;
        // Search keeps one navigable row per result. Errors and active tools stay visible.
        if (!searchQuery.trim() && completedTrace(entry)) {
          while (
            last + 1 < Math.min(end, liveFeedEntries.length) &&
            last + 1 !== unreadAnchorIdx &&
            completedTrace(liveFeedEntries[last + 1])
          ) {
            last++;
          }
        }
        if (last > i) {
          const batch = liveFeedEntries.slice(i, last + 1);
          const tools = batch.filter((e) => e.kind === 'item' && e.item.kind === 'act').length;
          const groupKey = `process_${key}`;
          const offset = i;
          rows.push(
            <FeedRow key={key} entryKey={key} expanded={expandedTraces[`bubble_${key}`]} onToggle={() => toggleTrace(`bubble_${key}`)}>
              <ProcessGroup
                tools={tools}
                thoughts={batch.length - tools}
                members={batch.flatMap((e) => (e.kind === 'item' && e.item.from ? [actorLabel(view, e.item.from)] : []))}
                open={Boolean(expandedTraces[groupKey])}
                onToggle={() => toggleTrace(groupKey)}
              >
                {() => batch.map((e, j) => (
                  <React.Fragment key={e.kind === 'item' ? e.item.seq : e.key}>
                    {renderLiveEntry(e, offset + j)}
                  </React.Fragment>
                ))}
              </ProcessGroup>
            </FeedRow>,
          );
          i = last;
        } else {
          rows.push(
            <FeedRow key={key} entryKey={key} expanded={expandedTraces[`bubble_${key}`]} onToggle={() => toggleTrace(`bubble_${key}`)}>
              {renderLiveEntry(entry, i)}
            </FeedRow>,
          );
        }
      }
      return rows;
    },
    feedback: feedbackNode,
    composer: liveComposer(),
  };
}
