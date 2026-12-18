import type { Member, RunView } from '@claw-view';
import type { FeedEntry } from '../../lib/chatModel';
import { actorLabel, memberStatusText, renderPhrase } from '../../lib/format';
import type { RoomMember } from './types';

export interface LiveRoomFocus {
  tone: 'working' | 'waiting' | 'peer-wait' | 'done' | 'stopped' | 'idle';
  badge: string;
  detail: string;
  failedMemberId?: string;
  /** Target member eligible for in-place retry (failed member or leader when paused/stopped). */
  retryMemberId?: string;
}

export interface LiveRoomAttention {
  key: string;
  label: string;
  dismissible: boolean;
}

export function computeLiveRoomFocusAndAttention(params: {
  view: RunView;
  allMembers: Member[];
  members: RoomMember[];
  workers: RoomMember[];
  member: Member | undefined;
  rId: string | undefined;
  pending: RunView['question'] | undefined;
  asker: string | undefined;
  liveFeedEntries: FeedEntry[];
}): { focus?: LiveRoomFocus; attention?: LiveRoomAttention } {
  const { view, allMembers, members, workers, member, rId, pending, asker, liveFeedEntries } = params;

  const deliveryText = (
    view.deliveryOutput ||
    [...view.items].reverse().find((item) => item.kind === 'deliver' && item.text.trim())?.text ||
    ''
  )
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
    ?.slice(0, 140);
  const stallItem = view.stopReason?.startsWith('stalled')
    ? [...view.items].reverse().find((item) => item.phrase?.k === 'evt.stalled')
    : undefined;
  const stallDetail = stallItem?.phrase ? renderPhrase(view, stallItem.phrase) : undefined;
  const touchedCount = new Set(allMembers.flatMap((m) => m.touchedFiles)).size;
  const queuedCount = allMembers.filter((m) => m.status === 'queued').length;
  const failedMember = allMembers.find((m) => m.status === 'failed');
  const peerWait = members.find((m) => view.members[m.id]?.waitState?.waitingFor.length);
  const peerWaitMember = peerWait ? view.members[peerWait.id] : undefined;
  const peerWaitTargets = peerWaitMember?.waitState?.waitingFor.map((id) => actorLabel(view, id)).join('、');
  const peerWaitTotal = peerWaitMember?.waitState
    ? Math.max(
        peerWaitMember.waitState.waitTargets.length,
        peerWaitMember.waitState.waitingFor.length + peerWaitMember.waitState.waitReported.length,
      )
    : 0;
  const peerWaitDone = peerWaitMember?.waitState
    ? Math.max(peerWaitMember.waitState.waitReported.length, peerWaitTotal - peerWaitMember.waitState.waitingFor.length)
    : 0;

  const latestToUser = [...view.items]
    .reverse()
    .find((it) => it.kind === 'deliver' || (it.kind === 'msg' && it.to === 'user'));
  const latestUserSeq = [...view.items].reverse().find((it) => it.kind === 'user')?.seq ?? -1;
  const softQuestion =
    !pending &&
    (view.status === 'completed' || view.status === 'idle') &&
    Boolean(latestToUser && latestToUser.seq > latestUserSeq && /[?？]\s*$/.test(latestToUser.text.trim()));

  const focus: LiveRoomFocus | undefined = (() => {
    if (pending) {
      return {
        tone: 'waiting',
        badge: '需你决策',
        detail: `${asker} 请求你的确认：${pending.text.split(/\r?\n/)[0]?.slice(0, 72) ?? ''}`,
      };
    }
    if (workers.length) {
      const activity = workers
        .slice(0, 2)
        .map((worker) => {
          const m = view.members[worker.id];
          return `${worker.name}（${m ? memberStatusText(view, m) : worker.activity}）`;
        })
        .join(' · ');
      const extras: string[] = [];
      if (workers.length > 2) extras.push(`共 ${workers.length} 人执行中`);
      if (peerWait) {
        const ratio = peerWaitTotal > 1 ? ` ${peerWaitDone}/${peerWaitTotal}` : '';
        extras.push(`${peerWait.name} 等待汇合${ratio}`);
      }
      if (queuedCount > 0) extras.push(`${queuedCount} 人排队等槽位`);
      if (failedMember) extras.push(`⚠ ${actorLabel(view, failedMember.id)} 执行异常`);
      return {
        tone: 'working',
        badge: `${workers.length} 人并行中`,
        detail: [activity, ...extras].join(' · '),
      };
    }
    if (peerWait && peerWaitTargets) {
      const modeLabel = peerWaitMember?.waitState?.mode === 'all' ? '全部反馈' : '任一反馈';
      const ratio = peerWaitTotal > 1 ? `（已完成 ${peerWaitDone}/${peerWaitTotal}）` : '';
      return {
        tone: 'peer-wait',
        badge: '协同等待',
        detail: `${peerWait.name} 正在等待 ${peerWaitTargets} 的${modeLabel}${ratio}`,
      };
    }
    if (queuedCount > 0) {
      return {
        tone: 'peer-wait',
        badge: '排队调度',
        detail: `${queuedCount} 位成员正在排队等待模型请求槽位${view.limits?.maxConcurrent ? `（请求并发上限 ${view.limits.maxConcurrent}）` : ''}`,
      };
    }
    if (failedMember && view.status !== 'completed') {
      return {
        tone: 'stopped',
        badge: '成员异常',
        detail: `${actorLabel(view, failedMember.id)} ${memberStatusText(view, failedMember)}`,
        failedMemberId: failedMember.id,
        retryMemberId: failedMember.id,
      };
    }
    if (softQuestion) {
      return {
        tone: 'waiting',
        badge: '待你确认',
        detail: `${actorLabel(view, latestToUser?.from ?? rId)} 已提交阶段结论并等待你的下一步指示`,
      };
    }
    if (view.status === 'completed') {
      return {
        tone: 'done',
        badge: '已交付',
        detail: `${deliveryText || '交付已生成'}${touchedCount > 0 ? ` · 变更 ${touchedCount} 个文件` : ''}`,
      };
    }
    if (view.status === 'stopped') {
      const reason = stallDetail || view.stopReason || '运行已停止';
      const retryTarget = failedMember?.id ?? member?.id ?? rId;
      return {
        tone: 'stopped',
        badge: '已暂停',
        detail: `${reason} · 可原地重试或发消息继续`,
        ...(retryTarget ? { retryMemberId: retryTarget } : {}),
      };
    }
    if (member && view.status !== 'idle') {
      return { tone: 'idle', badge: '休眠待命', detail: memberStatusText(view, member) };
    }
    return undefined;
  })();

  const attention: LiveRoomAttention | undefined = (() => {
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
        if (laterEntries.some((e) => e.kind === 'item' && e.item.kind === 'user')) break;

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

  return { focus, attention };
}
