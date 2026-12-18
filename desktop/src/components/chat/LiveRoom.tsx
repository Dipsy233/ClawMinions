import React from 'react';
import { type ConvItem, type Member, rootId } from '@claw-view';
import { Avatar } from '../Avatar';
import { ChatBubble } from '../ChatBubble';
import { CollapsibleTrace, extractFirstLine, extractLatestLine } from '../CollapsibleTrace';
import { Icon } from '../Icons';
import { resolveMemberVisual } from '../../lib/avatars';
import {
  getAskerMemberRoomId,
  isPeerMessageInMemberRoom,
  memberToRoomId,
  resolveDefaultDmTarget,
  type FeedEntry,
} from '../../lib/chatModel';
import {
  actorLabel,
  extractQuestionChoices,
  memberStatusText,
  renderPhrase,
} from '../../lib/format';
import { FeedEntry as FeedRow } from './FeedEntry';
import { DeliveryEvidence, testCommand } from './DeliveryEvidence';
import { ProcessGroup } from './ProcessGroup';
import { LiveAnswer } from './LiveAnswer';
import {
  canGroupLiveBubbles,
  clock,
  extractEditedFilePath,
  type ChatPaneProps,
  type Conversation,
  type RoomMember,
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
  tracesEnabled: boolean;
  expandedTraces: Record<string, boolean>;
  toggleTrace: (key: string) => void;
  scrollToBottom: () => void;
  messageComposer: (defaultTarget: string, placeholder?: string) => React.ReactNode;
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
}

export function buildLiveConversation(input: LiveRoomInput): Conversation {
  const {
    props, safeLiveRoom, inbox, group, searchQuery, teamMemberFilter,
    tracesEnabled, expandedTraces, toggleTrace, scrollToBottom, messageComposer,
  } = input;
  const {
    view, profiles, recentRuns, limits, resources, pluginCommands,
    workspacePath, tauriAvailable, disconnected, bridgePhase, autoFollowDmTarget = true,
    onSelectRoom, onOpenLiveFile, onReplyLiveQuestion, onStopLiveRun,
    onStopMinion, onRetryMinion, onCompactMinion,
    onResumeRun, onOpenModal, onSubmitLiveInput, onRunSlashCommand, onSwitchMode,
  } = props;
  const { drafts, draftKey, liveFeedEntries, activeRoom, activeMember, baseline, composerRef } = input;
  const rId = rootId(view);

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

  const resolveRecipient = (toId: string | undefined): { name?: string; color?: string; roomId?: string } => {
    if (!toId) return {};
    if (toId === 'user' || toId === 'you') {
      return { name: '你', color: 'var(--y)' };
    }
    const targetMember = view.members[toId];
    const vis = resolveMemberVisual(view, targetMember, toId === rId);
    return {
      name: actorLabel(view, toId),
      color: vis.color,
      roomId: memberRoomOf(toId),
    };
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

  const renderLiveEntry = (entry: FeedEntry, idx: number) => {
    if (entry.kind === 'team_join') {
      const time = clock.format(entry.at);
      const inviter = actorLabel(view, entry.byId ?? rId);
      const names = entry.memberIds.map((id) => actorLabel(view, id)).join('、');
      const label =
        safeLiveRoom === 'team'
          ? `${inviter} 邀请 ${names} 加入群聊 · ${time}`
          : `${inviter} 组建了团队：${names} · ${time}`;
      return (
        <div className="sys-pill-row" key={entry.key}>
          <span>
            {label}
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
    const prevEntry = idx > 0 ? liveFeedEntries[idx - 1] : undefined;
    const grouped = canGroupLiveBubbles(prevEntry, item);
    const keyStr = `it_${item.seq}`;
    const time = clock.format(item.at);
    const bodyText = item.text || renderPhrase(view, item.phrase);
    const shouldPop = item.seq > baseline;

    if (item.kind === 'user') {
      // In `dm` and `team`, show who you addressed (`→ 领队` / `→ 成员`); in specific member room hide redundant recipient
      const showUserRcpt = (safeLiveRoom === 'dm' || safeLiveRoom === 'team') && Boolean(item.to || rId);
      const rcpt = showUserRcpt ? resolveRecipient(item.to ?? rId) : {};
      return (
        <ChatBubble
          key={keyStr}
          role="user"
          senderName="你"
          senderColor="var(--y)"
          recipientName={rcpt.name}
          recipientColor={rcpt.color}
          onClickRecipient={
            rcpt.roomId && rcpt.roomId !== safeLiveRoom
              ? () => onSelectRoom(rcpt.roomId!)
              : undefined
          }
          time={time}
          text={bodyText}
          grouped={grouped}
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

    // Recipient display rules:
    // - In `team`: ALWAYS show recipient (`→ 你` for ask/deliver/notify/to=user, or `→ 成员` for peer msgs)
    // - In `root` / `member:<id>`: show recipient for peer-to-peer messages (`msg` where `to !== 'user'`), hide `→ 你` for direct messages
    // - In `dm`: hide `→ 你` (every message in `dm` is already directly to/from you)
    let rcpt: { name?: string; color?: string; roomId?: string } = {};
    if (safeLiveRoom === 'team') {
      if (item.to) {
        rcpt = resolveRecipient(item.to);
      } else if (item.kind === 'ask' || item.kind === 'deliver' || item.kind === 'notify') {
        rcpt = { name: '你', color: 'var(--y)' };
      }
    } else if (isPeerInMemberRoom && item.to) {
      rcpt = resolveRecipient(item.to);
    }

    const variant: 'default' | 'ask' | 'deliver' | 'notify' | 'warn' | 'err' | 'peer' =
      item.kind === 'ask'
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
      item.kind === 'ask'
        ? '请示'
        : item.kind === 'deliver'
          ? '交付'
          : item.kind === 'notify'
            ? '进展'
            : isErr
              ? (fromId ? actorLabel(view, fromId) : undefined)
              : item.kind === 'warn'
                ? '提醒'
                : isPeerInMemberRoom
                  ? '协作'
                  : undefined;

    const canClickSender = Boolean(!isErr && senderRoom && senderRoom !== safeLiveRoom);
    const canClickRcpt = Boolean(rcpt.roomId && rcpt.roomId !== safeLiveRoom);
    const canMention = Boolean(
      !isErr &&
      (safeLiveRoom === 'dm' || safeLiveRoom === 'team') &&
        view.status !== 'waiting' &&
        fromId &&
        view.members[fromId]?.status !== 'retired',
    );

    return (
      <ChatBubble
        key={keyStr}
        role="agent"
        senderName={isErr ? 'ERROR' : actorLabel(view, fromId)}
        senderColor={isErr ? 'var(--r)' : vis.color}
        avatarFace={vis.face}
        avatarCls={vis.cls}
        avatarDim={vis.dimmed}
        recipientName={rcpt.name}
        recipientColor={rcpt.color}
        onClickSender={canClickSender ? () => onSelectRoom(senderRoom!) : undefined}
        onClickRecipient={canClickRcpt ? () => onSelectRoom(rcpt.roomId!) : undefined}
        onMentionSender={canMention ? () => composerRef.current?.mention(fromId!) : undefined}
        onRetrySender={
          isErr && fromId && fromId !== 'user' && onRetryMinion && tauriAvailable && !disconnected && view.members[fromId]?.status !== 'retired'
            ? () => void onRetryMinion(fromId)
            : undefined
        }
        time={time}
        variant={variant}
        evidence={item.kind === 'deliver' ? <DeliveryEvidence
          files={[...new Set((isSenderRoot ? allMembers : sender ? [sender] : []).flatMap(m => m.touchedFiles))]}
          checks={view.items.filter(trace => trace.seq < item.seq && (isSenderRoot || trace.from === fromId) && Boolean(testCommand(trace)))}
          onOpenFile={onOpenLiveFile} /> : undefined}
        badge={badge}
        text={bodyText}
        grouped={grouped}
        animatePop={shouldPop}
      />
    );
  };

  const members: RoomMember[] = allMembers.map((m) => ({
    id: m.id,
    name: actorLabel(view, m.id),
    room: memberRoomOf(m.id)!,
    working: m.status === 'running' || m.status === 'retry',
    activity: m.waitState?.waitingFor.length ? `等待 ${m.waitState.waitingFor.map(id => actorLabel(view, id)).join('、')} 的反馈` : memberStatusText(view, m),
    state: m.status,
    lastAt: m.lastAt,
    retired: m.status === 'retired',
  }));
  const workers = members.filter((m) => m.working);
  const pending = view.status === 'waiting' ? view.question : undefined;
  const asker = pending && actorLabel(view, pending.actorId ?? rId);
  const answering = !!pending && (inbox || group || safeLiveRoom === getAskerMemberRoomId(view));
  const member = currentMemberObj;
  const visual = member ? resolveMemberVisual(view, member, member.id === rId) : rootVis;
  const profile = member && (
    <>
      {member.brief && <div className="profile-brief">职责契约：{member.brief}</div>}
      {member.instructions && <div>{member.instructions}</div>}
      <div className="kv">
        可写范围：{member.writablePaths.join(' · ') || '整个工作区'}
        {member.contacts?.length ? ` · 直连：${member.contacts.map((c) => actorLabel(view, c)).join('、')}` : ''}
        {member.waitState?.waitingFor.length
          ? ` · 等待：${member.waitState.waitingFor.map((w) => actorLabel(view, w)).join('、')}`
          : ''}
      </div>
      {member.touchedFiles.length > 0 && (
        <div className="profile-files">
          {member.touchedFiles.map((file) => (
            <button key={file} onClick={() => onOpenLiveFile(file)} title={`查看 ${file} 差异`}>
              <Icon name="file" /> {file}
            </button>
          ))}
        </div>
      )}
    </>
  );

  // The focus strip turns the current run into one sentence: actor + activity or wait reason.
  // It deliberately uses existing view fields so connection and scheduling semantics stay untouched.
  const deliveryText = (view.deliveryOutput || [...view.items].reverse().find((item) => item.kind === 'deliver' && item.text.trim())?.text || '')
    .split(/\r?\n/).map((line) => line.trim()).find(Boolean)?.slice(0, 140);
  const stallItem = view.stopReason?.startsWith('stalled')
    ? [...view.items].reverse().find((item) => item.phrase?.k === 'evt.stalled')
    : undefined;
  const stallDetail = stallItem?.phrase ? renderPhrase(view, stallItem.phrase) : undefined;
  const touchedFilesList = [...new Set(allMembers.flatMap((m) => m.touchedFiles))];
  const touchedCount = touchedFilesList.length;
  const queuedCount = allMembers.filter((m) => m.status === 'queued').length;
  const failedMember = allMembers.find((m) => m.status === 'failed');
  const peerWait = members.find((m) => view.members[m.id]?.waitState?.waitingFor.length);
  const peerWaitMember = peerWait ? view.members[peerWait.id] : undefined;
  const peerWaitTargets = peerWaitMember?.waitState?.waitingFor.map((id) => actorLabel(view, id)).join('、');
  const peerWaitTotal = peerWaitMember?.waitState
    ? Math.max(peerWaitMember.waitState.waitTargets.length, peerWaitMember.waitState.waitingFor.length + peerWaitMember.waitState.waitReported.length)
    : 0;
  const peerWaitDone = peerWaitMember?.waitState
    ? Math.max(peerWaitMember.waitState.waitReported.length, peerWaitTotal - peerWaitMember.waitState.waitingFor.length)
    : 0;

  // Detect soft question: latest delivery/user-facing msg ends with question mark while run is completed/idle,
  // and no newer user message arrived after it.
  const latestToUser = [...view.items].reverse().find((it) => it.kind === 'deliver' || (it.kind === 'msg' && it.to === 'user'));
  const latestUserSeq = [...view.items].reverse().find((it) => it.kind === 'user')?.seq ?? -1;
  const softQuestion = !pending && (view.status === 'completed' || view.status === 'idle') &&
    Boolean(latestToUser && latestToUser.seq > latestUserSeq && /[?？]\s*$/.test(latestToUser.text.trim()));

  const focus = (() => {
    if (pending) {
      return {
        tone: 'waiting' as const,
        badge: '需你决策',
        detail: `${asker} 请求你的确认：${pending.text.split(/\r?\n/)[0]?.slice(0, 72) ?? ''}`,
      };
    }
    if (workers.length) {
      const activity = workers.slice(0, 2).map((worker) => {
        const m = view.members[worker.id];
        return `${worker.name}（${m ? memberStatusText(view, m) : worker.activity}）`;
      }).join(' · ');
      const extras: string[] = [];
      if (workers.length > 2) extras.push(`共 ${workers.length} 人执行中`);
      if (peerWait) {
        const ratio = peerWaitTotal > 1 ? ` ${peerWaitDone}/${peerWaitTotal}` : '';
        extras.push(`${peerWait.name} 等待汇合${ratio}`);
      }
      if (queuedCount > 0) extras.push(`${queuedCount} 人排队等槽位`);
      if (failedMember) extras.push(`⚠ ${actorLabel(view, failedMember.id)} 执行异常`);
      return {
        tone: 'working' as const,
        badge: `${workers.length} 人并行中`,
        detail: [activity, ...extras].join(' · '),
      };
    }
    if (peerWait && peerWaitTargets) {
      const modeLabel = peerWaitMember?.waitState?.mode === 'all' ? '全部反馈' : '任一反馈';
      const ratio = peerWaitTotal > 1 ? `（已完成 ${peerWaitDone}/${peerWaitTotal}）` : '';
      return {
        tone: 'peer-wait' as const,
        badge: '协同等待',
        detail: `${peerWait.name} 正在等待 ${peerWaitTargets} 的${modeLabel}${ratio}`,
      };
    }
    if (queuedCount > 0) {
      return {
        tone: 'peer-wait' as const,
        badge: '排队调度',
        detail: `${queuedCount} 位成员正在排队等待模型请求槽位${view.limits?.maxConcurrent ? `（请求并发上限 ${view.limits.maxConcurrent}）` : ''}`,
      };
    }
    if (failedMember && view.status !== 'completed') {
      return {
        tone: 'stopped' as const,
        badge: '成员异常',
        detail: `${actorLabel(view, failedMember.id)} ${memberStatusText(view, failedMember)}`,
        action: onRetryMinion && tauriAvailable && !disconnected ? (
          <button
            type="button"
            className="mini-btn"
            onClick={() => void onRetryMinion(failedMember.id)}
            title="不发送“继续”消息，直接从中断处原地重试"
          >
            <Icon name="refresh" className="ico-xs" /> 原地重试
          </button>
        ) : undefined,
      };
    }
    if (softQuestion) {
      return {
        tone: 'waiting' as const,
        badge: '待你确认',
        detail: `${actorLabel(view, latestToUser?.from ?? rId)} 已提交阶段结论并等待你的下一步指示`,
      };
    }
    if (view.status === 'completed') {
      return {
        tone: 'done' as const,
        badge: '已交付',
        detail: `${deliveryText || '交付已生成'}${touchedCount > 0 ? ` · 变更 ${touchedCount} 个文件` : ''}`,
      };
    }
    if (view.status === 'stopped') {
      const reason = stallDetail || view.stopReason || '运行已停止';
      return { tone: 'stopped' as const, badge: '已暂停', detail: `${reason} · 发送消息可继续运行` };
    }
    if (member && view.status !== 'idle') {
      return { tone: 'idle' as const, badge: '休眠待命', detail: memberStatusText(view, member) };
    }
    return undefined;
  })();

  // Attention entry key for corner `! / @` floating jump button:
  // Priority 1: pending ask_user (always active until answered)
  // Priority 2: active unrecovered error (not completed, no newer user msg or recovery progress)
  // Priority 3: softQuestion (completed/idle with trailing question mark and no newer user msg)
  const attention = (() => {
    if (pending) {
      const askEntry = [...liveFeedEntries].reverse().find((e) => e.kind === 'item' && e.item.kind === 'ask');
      if (askEntry) {
        return {
          key: askEntry.kind === 'item' ? `it_${askEntry.item.seq}` : askEntry.key,
          label: '定位待回复提问',
          dismissible: false,
        };
      }
    }

    if (view.status !== 'completed') {
      for (let i = liveFeedEntries.length - 1; i >= 0; i--) {
        const entry = liveFeedEntries[i]!;
        if (entry.kind !== 'item' || entry.item.kind !== 'err') continue;
        const errItem = entry.item;
        const laterEntries = liveFeedEntries.slice(i + 1);
        const hasLaterUser = laterEntries.some((e) => e.kind === 'item' && e.item.kind === 'user');
        if (hasLaterUser) break;

        if (errItem.from) {
          const errMember = view.members[errItem.from];
          const stillUnhealthy = errMember?.status === 'failed' || errMember?.status === 'retry';
          if (!stillUnhealthy) continue;
          const memberRecovered = laterEntries.some((e) => {
            if (e.kind !== 'item' || e.item.from !== errItem.from) return false;
            if (e.item.kind === 'deliver' || e.item.kind === 'msg' || e.item.kind === 'notify') return true;
            if (e.item.kind === 'act' && e.item.status === 'done') return true;
            return false;
          });
          if (memberRecovered) continue;
          return { key: `it_${errItem.seq}`, label: '定位异常消息', dismissible: true };
        }

        // Global/system error (no `from`): only active if run stopped/errored or it's the tail event, with no later recovery
        const hasLaterRecovery = laterEntries.some((e) => {
          if (e.kind !== 'item') return false;
          if (e.item.kind === 'deliver' || e.item.kind === 'user' || e.item.kind === 'msg' || e.item.kind === 'notify') return true;
          if (e.item.kind === 'act' && (e.item.status === 'done' || e.item.status === 'running')) return true;
          if (e.item.kind === 'think' && e.item.status === 'running') return true;
          return false;
        });
        const isTailEvent = i === liveFeedEntries.length - 1;
        if (!hasLaterRecovery && (view.status === 'stopped' || isTailEvent)) {
          return { key: `it_${errItem.seq}`, label: '定位异常消息', dismissible: true };
        }
      }
    }

    if (softQuestion && latestToUser) {
      const softEntry = [...liveFeedEntries].reverse().find((e) => e.kind === 'item' && e.item.seq === latestToUser.seq);
      if (softEntry) {
        return {
          key: `it_${latestToUser.seq}`,
          label: '定位待确认结论',
          dismissible: true,
        };
      }
    }

    return undefined;
  })();

  // Running think/act items already appear in the team feed. Only supplement missing feedback.
  const feedback = group && tracesEnabled && !searchQuery.trim()
    ? workers.filter((worker) => (!teamMemberFilter || teamMemberFilter === worker.id) &&
        !liveFeedEntries.some((e) => e.kind === 'item' && e.item.from === worker.id &&
          (e.item.kind === 'think' || e.item.kind === 'act') && e.item.status === 'running'))
    : [];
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

        {bridgeReady && !activeProfile?.ready && tauriAvailable && <div className="onboarding" aria-label="开始使用">
          <strong>快速上手</strong>
          <span>① 工作区 {workspacePath ? '✓ 已就绪' : '· 正在读取'}</span>
          <span>② 在下方卡片完成模型配置（填写 API Key / 协议）</span>
          <span>③ 输入任务目标，即可启动多智能体协作</span>
        </div>}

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
                key={r.runId}
                className="modal-row"
                onClick={() => void onResumeRun(r.directory || r.runId)}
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
    if (disconnected) return messageComposer(defaultInboxTarget, props.bridgeError ? '后台服务异常，重启后可发送（草稿已保留）…' : '正在准备运行环境，可先输入草稿…');
    if (answering && pending) {
      // A question is shared across the inbox, team, and the asking member's room.
      const key = JSON.stringify([workspacePath, view.runId, pending.actorId, pending.at, pending.text]);
      const choices = extractQuestionChoices(pending.text);
      return (
        <LiveAnswer
          key={key} initial={drafts.get(key)} name={asker!} choices={choices}
          save={(draft) => drafts.set(key, draft)}
          send={async (text) => {
            scrollToBottom();
            const sent = await onReplyLiveQuestion(text);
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
    if (activeRoom.startsWith('member:') &&
        (activeMember?.status === 'retired' || !tauriAvailable)) {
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
    return messageComposer(defaultInboxTarget, placeholder);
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

  return {
    name: inbox ? '我的消息' : group ? '团队群聊' : actorLabel(view, member?.id ?? rId),
    subtitle: inbox ? (asker ? `${asker} 等你回复` : '你与成员之间的消息')
      : group ? `${members.length} 名成员 · ${workers.length} 人工作中`
        : member ? [member.model, memberStatusText(view, member)].filter(Boolean).join(' · ') : '等待任务',
    statusTone: focus?.tone,
    statusBadge: focus?.badge,
    statusAction: focus && 'action' in focus ? focus.action : undefined,
    headerActions: memberHeaderActions,
    touchedFileCount: touchedCount,
    onOpenFirstFile: touchedFilesList[0] ? () => onOpenLiveFile(touchedFilesList[0]!) : undefined,
    attentionEntryKey: attention?.key,
    attentionLabel: attention?.label,
    attentionDismissible: attention?.dismissible,
    avatar: isMemberRoom ? <Avatar face={visual.face} cls={visual.cls} dim={visual.dimmed} />
      : <Avatar kind={inbox ? 'dm' : 'group'} />,
    members,
    profile,
    pending: asker,
    answering,
    count: liveFeedEntries.length,
    keys: liveFeedEntries.map(entry => entry.kind === 'item' ? `it_${entry.item.seq}` : entry.key),
    content: showStandby ? standby : null,
    renderPage: (start, end) => {
      const rows: React.ReactNode[] = [];
      const completedTrace = (entry: FeedEntry | undefined) => entry?.kind === 'item' &&
        (entry.item.kind === 'think' || entry.item.kind === 'act') && entry.item.status === 'done';
      for (let i = start; i < Math.min(end, liveFeedEntries.length); i++) {
        const entry = liveFeedEntries[i]!;
        const key = entry.kind === 'item' ? `it_${entry.item.seq}` : entry.key;
        let last = i;
        // Search keeps one navigable row per result. Errors and active tools stay visible.
        if (!searchQuery.trim() && completedTrace(entry)) {
          while (last + 1 < Math.min(end, liveFeedEntries.length) && completedTrace(liveFeedEntries[last + 1])) last++;
        }
        if (last > i) {
          const batch = liveFeedEntries.slice(i, last + 1);
          const tools = batch.filter(e => e.kind === 'item' && e.item.kind === 'act').length;
          const groupKey = `process_${key}`;
          const offset = i;
          rows.push(<FeedRow key={key} entryKey={key} expanded={expandedTraces[`bubble_${key}`]} onToggle={() => toggleTrace(`bubble_${key}`)}><ProcessGroup tools={tools} thoughts={batch.length - tools}
            members={batch.flatMap(e => e.kind === 'item' && e.item.from ? [actorLabel(view, e.item.from)] : [])}
            open={Boolean(expandedTraces[groupKey])} onToggle={() => toggleTrace(groupKey)}>
            {() => batch.map((e, j) => <React.Fragment key={e.kind === 'item' ? e.item.seq : e.key}>{renderLiveEntry(e, offset + j)}</React.Fragment>)}
          </ProcessGroup></FeedRow>);
          i = last;
        } else rows.push(<FeedRow key={key} entryKey={key} expanded={expandedTraces[`bubble_${key}`]} onToggle={() => toggleTrace(`bubble_${key}`)}>{renderLiveEntry(entry, i)}</FeedRow>);
      }
      return rows;
    },
    feedback: feedback.length ? feedback.map((worker) => {
      const m = view.members[worker.id]!;
      const key = `live_${worker.id}`;
      return (
        <CollapsibleTrace
          key={key} kind="think" status="running" agentName={worker.name}
          agentColor={resolveMemberVisual(view, m, worker.id === rId).color}
          summary={memberStatusText(view, m)} detailText={m.liveThink || memberStatusText(view, m)}
          startedAt={m.lastAt} onJumpAgent={() => onSelectRoom(worker.room)}
          open={Boolean(expandedTraces[key])} onToggleOpen={() => toggleTrace(key)} indented={false}
        />
      );
    }) : null,
    composer: liveComposer(),
  };
}
