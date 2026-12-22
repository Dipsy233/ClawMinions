import type { Member, RunView } from '@claw-view';
import type { FeedEntry } from '../../lib/chatModel';
import { actorLabel, formatWaitProgress, memberStatusText, renderPhrase } from '../../lib/format';
import type { RoomMember } from './types';

export interface LiveRoomFocus {
  tone: 'working' | 'waiting' | 'peer-wait' | 'done' | 'stopped' | 'idle';
  badge: string;
  detail: string;
  /** Only present when the runtime marks the member retryable. */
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
  pending: RunView['question'] | undefined;
  asker: string | undefined;
  liveFeedEntries: FeedEntry[];
}): { focus?: LiveRoomFocus; attention?: LiveRoomAttention } {
  const { view, allMembers, members, workers, member, pending, asker, liveFeedEntries } = params;

  const stallItem = view.stopReason?.startsWith('stalled')
    ? [...view.items].reverse().find((item) => item.phrase?.k === 'evt.stalled')
    : undefined;
  const stallDetail = stallItem?.phrase ? renderPhrase(view, stallItem.phrase) : undefined;
  const touchedCount = new Set(allMembers.flatMap((m) => m.touchedFiles)).size;
  const queuedCount = allMembers.filter((m) => m.status === 'queued').length;
  const failedMember = allMembers.find((m) => m.status === 'failed' && m.retryable)
    ?? allMembers.find((m) => m.status === 'failed');
  const peerWait = members.find((m) => view.members[m.id]?.waitState?.waitingFor.length);
  const peerWaitMember = peerWait ? view.members[peerWait.id] : undefined;
  const waitProgress = peerWaitMember && formatWaitProgress(view, peerWaitMember);
  const focus: LiveRoomFocus | undefined = (() => {
    if (pending) {
      return {
        tone: 'waiting',
        badge: '需你决策',
        detail: `${asker} 请求你的确认：${pending.text.split(/\r?\n/)[0]?.slice(0, 72) ?? ''}`,
      };
    }
    if (view.status === 'completed') {
      return {
        tone: 'done',
        badge: '已结束',
        detail: `本轮运行已结束${touchedCount > 0 ? ` · 变更 ${touchedCount} 个文件` : ''}`,
      };
    }
    // Failure leaves downstream waits intact. Do not hide recovery behind the wait banner.
    if (failedMember && (view.status === 'stopped' || !workers.length)) {
      return {
        tone: 'stopped',
        badge: '成员异常',
        detail: `${actorLabel(view, failedMember.id)} ${memberStatusText(view, failedMember)}`,
        retryMemberId: failedMember.retryable ? failedMember.id : undefined,
      };
    }
    if (view.status === 'stopped') {
      const retryTarget = member?.retryable ? member : allMembers.find((m) => m.retryable);
      return {
        tone: 'stopped',
        badge: '已暂停',
        detail: stallDetail || view.stopReason || '运行已停止',
        retryMemberId: retryTarget?.id,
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
      if (peerWait && waitProgress) extras.push(`${peerWait.name} ${waitProgress}`);
      if (queuedCount > 0) extras.push(`${queuedCount} 人排队等槽位`);
      if (failedMember) extras.push(`⚠ ${actorLabel(view, failedMember.id)} 执行异常`);
      return {
        tone: 'working',
        badge: `${workers.length} 人并行中`,
        detail: [activity, ...extras].join(' · '),
      };
    }
    if (peerWait && waitProgress) {
      return {
        tone: 'peer-wait',
        badge: '协同等待',
        detail: `${peerWait.name} ${waitProgress} · 本轮正常结束后继续`,
      };
    }
    if (queuedCount > 0) {
      return {
        tone: 'peer-wait',
        badge: '排队调度',
        detail: `${queuedCount} 位成员正在排队等待模型请求槽位${view.limits?.maxConcurrent ? `（请求并发上限 ${view.limits.maxConcurrent}）` : ''}`,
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

    return undefined;
  })();

  return { focus, attention };
}
