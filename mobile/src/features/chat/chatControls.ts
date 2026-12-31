import { rootId, type RunView } from '@claw-view';
import { questionKey, resolveDefaultDmTarget, resolveRoomMemberId } from '@claw-web/lib/chatModel';
import { actorLabel, uiTerm } from '@claw-web/lib/format';

export type ChatRoomId = 'dm' | 'team' | 'root' | `member:${string}`;

/** Keep the visible destination and the actual single-recipient RPC in lockstep. */
export function mobileDelivery(view: RunView, room: string, directed: string, follow: boolean, recipientAtStart?: string) {
  const root = rootId(view) ?? '';
  const defaultId = room === 'dm' ? resolveDefaultDmTarget(view, follow, root) : root;
  const channel = room === 'dm' || room === 'team';
  // A frozen automatic leader is still a normal continuation, not an explicit onlyTarget request.
  const id = channel ? directed || recipientAtStart || defaultId : resolveRoomMemberId(room, root) ?? '';
  const target = view.members[id];
  const label = id ? actorLabel(view, id) : uiTerm('root');
  const intro = `发给 @${label}`;
  const targetId = id && (!channel || directed || id !== root) ? id : undefined;
  if (view.status === 'waiting') {
    return { defaultId, blocked: !view.question, hint: view.question ? intro : '等待问题同步后再回复' };
  }
  if (!view.runId || view.status === 'idle') return { defaultId, blocked: false, hint: '' };
  if (id && (!target || target.status === 'retired')) {
    return { defaultId, blocked: true, hint: `@${label} 已不可用，请改选收件人` };
  }
  let hint = intro;
  if (view.status === 'running') {
    if (target?.status === 'waiting' && target.waitState?.waitingFor.length) hint = `${intro} · 只入邮箱，不解除等待`;
    else if (target?.status === 'queued') hint = `${intro} · 入邮箱，按队列处理`;
    else if (target?.status === 'running' || target?.status === 'retry') hint = `${intro} · 不打断当前工作`;
    else if (target?.status === 'idle') hint = `${intro} · 唤醒处理`;
  } else hint = `继续会话 · ${intro}`;
  return { defaultId, targetId, blocked: false, hint };
}

/** The run, question or resolved leader can change during an attachment upload. */
export function submissionKey(view: RunView, scope: string): string {
  return JSON.stringify([scope, view.runId, view.status, rootId(view), questionKey(view)]);
}

export function canReadRoom(connected: boolean, visible: boolean, pinned: boolean, query: string, onlyAttachments = false): boolean {
  return connected && visible && pinned && !query.trim() && !onlyAttachments;
}
