import { type ConvItem, type RunView, rootId } from '@claw-view';
import { actorLabel, renderPhrase } from './format';

export type FeedEntry =
  | { kind: 'item'; item: ConvItem }
  | {
      kind: 'team_join';
      key: string;
      seq: number;
      at: number;
      byId?: string;
      memberIds: string[];
    };

export type MessageFilter = '' | 'message' | 'deliver' | 'trace' | 'system';
export function messageCategory(kind: ConvItem['kind']): Exclude<MessageFilter, ''> {
  if (kind === 'think' || kind === 'act') return 'trace';
  if (kind === 'deliver') return 'deliver';
  if (kind === 'sys' || kind === 'warn' || kind === 'err') return 'system';
  return 'message';
}

export interface RoomFeedOptions {
  typeFilter?: MessageFilter;
  showTraces?: boolean;
  memberFilter?: string;
  searchQuery?: string;
}

export interface RoomLastPreview {
  text: string;
  at: number;
  kind: ConvItem['kind'];
  fromId?: string;
  toId?: string;
}

export interface MentionCandidate {
  id: string;
  label: string;
  aliases: string[];
}

/**
 * Resolve the member ID represented by a member room (`'root'` or `'member:<id>'`).
 */
export function resolveRoomMemberId(room: string, rId: string | undefined): string | undefined {
  if (room === 'root') return rId;
  if (room.startsWith('member:')) return room.slice('member:'.length);
  return undefined;
}

/**
 * Canonical room ID for any member (root -> `'root'`, peer -> `'member:<id>'`).
 */
export function memberToRoomId(memberId: string | undefined, rId: string | undefined): string | undefined {
  if (!memberId || memberId === 'user' || memberId === 'you' || memberId === 'system') return undefined;
  if (memberId === rId) return 'root';
  return `member:${memberId}`;
}

/**
 * Remove duplicate `msg(to='user')` entries that the runtime emits right before
 * the corresponding `deliver` (`user.message`) event with identical sender and text.
 */
export function dedupeViewItems(items: ConvItem[]): ConvItem[] {
  const out: ConvItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.kind === 'msg' && item.to === 'user') {
      const n1 = items[i + 1];
      const n2 = items[i + 2];
      const isDup =
        (n1 && n1.kind === 'deliver' && n1.from === item.from && n1.text === item.text) ||
        (n2 && n2.kind === 'deliver' && n2.from === item.from && n2.text === item.text);
      if (isDup) continue;
    }
    out.push(item);
  }
  return out;
}

/** Collapse a successful send only when every recipient has exact visible message evidence.
 * Messages have no call ID, so consume each evidence row once; never infer by time.
 */
export function redundantSendSeqs(items: ConvItem[], evidence: ConvItem[]): Set<number> {
  const hidden = new Set<number>();
  const available = new Map<string, number[]>();
  const availableByPair = new Map<string, number[]>();
  const key = (from: string, to: string, text: string) => JSON.stringify([from, to, text]);
  const pairKey = (from: string, to: string) => JSON.stringify([from, to]);
  for (const item of evidence) {
    if ((item.kind !== 'msg' && item.kind !== 'deliver') || !item.from) continue;
    const to = item.kind === 'deliver' ? 'user' : item.to;
    if (!to) continue;
    const k = key(item.from, to, item.text);
    const rows = available.get(k) ?? [];
    rows.push(item.seq);
    available.set(k, rows);
    const pk = pairKey(item.from, to);
    const prows = availableByPair.get(pk) ?? [];
    prows.push(item.seq);
    availableByPair.set(pk, prows);
  }
  for (const item of items) {
    if (item.kind !== 'act' || item.status !== 'done' || !item.from ||
      !['send', 'org.send'].includes(item.toolName ?? '')) continue;
    if (!item.toolArgs && item.sendQueued && item.sendTo?.length) {
      const pkeys = [...new Set(item.sendTo)].map(to => pairKey(item.from!, to));
      if (pkeys.every(pk => (availableByPair.get(pk)?.length ?? 0) > 0)) {
        pkeys.forEach(pk => availableByPair.get(pk)!.shift());
        hidden.add(item.seq);
      }
      continue;
    }
    if (!item.toolArgs) continue;
    try {
      const args = JSON.parse(item.toolArgs) as { to?: unknown; content?: unknown };
      const result = JSON.parse(item.toolResult ?? '{}') as { queued?: unknown };
      if (result.queued !== true || typeof args.content !== 'string') continue;
      const recipients = typeof args.to === 'string' ? [args.to] : args.to;
      if (!Array.isArray(recipients) || !recipients.length || recipients.some(to => typeof to !== 'string' || !to)) continue;
      const keys = [...new Set(recipients as string[])].map(to => key(item.from!, to, args.content as string));
      if (!keys.every(k => (available.get(k)?.length ?? 0) > 0)) continue;
      keys.forEach(k => available.get(k)!.shift());
      hidden.add(item.seq);
    } catch { /* Missing or malformed evidence keeps the trace visible. */ }
  }
  return hidden;
}

const DM_SYS_KEYS = new Set([
  'evt.join',
  'evt.gatePassed',
  'evt.gateRejected',
]);

/**
 * Room membership rules (4-room symmetric IM model):
 * - `dm` (私聊收件箱): ONLY messages between User and ANY agent (`user`, `ask`, `deliver`, `notify`, `msg(to='user')`, plus key run milestones). Never buried by internal peer chatter or tool traces!
 * - `team` (团队群聊): Complete team feed (every message, ask, delivery, milestone, and member trace).
 * - `root` / `member:<id>` (所有成员含领队，完全统一):
 *     1) User <-> Member messages
 *     2) Member <-> Other teammates (including 领队) peer conversations
 *     3) Member's own thinking & tool traces
 */
export function itemBelongsToRoom(
  item: ConvItem,
  room: string,
  rId: string | undefined,
): boolean {
  if (room === 'team') return true;

  if (room === 'dm') {
    switch (item.kind) {
      case 'user':
      case 'notify':
      case 'ask':
      case 'deliver':
        return true;
      case 'msg':
        return item.to === 'user';
      case 'think':
      case 'act':
        return false;
      case 'sys':
        return Boolean(item.phrase?.k && DM_SYS_KEYS.has(item.phrase.k));
      case 'warn':
        return !item.from;
      case 'err':
        return true;
      default:
        return false;
    }
  }

  const memberId = resolveRoomMemberId(room, rId);
  if (memberId) {
    const isRoot = memberId === rId;
    switch (item.kind) {
      case 'user':
        return isRoot ? !item.to || item.to === memberId : item.to === memberId;
      case 'notify':
      case 'ask':
      case 'deliver':
        return item.from === memberId;
      case 'msg':
        return item.from === memberId || item.to === memberId;
      case 'think':
      case 'act':
        return item.from === memberId;
      case 'sys':
        if (item.subjectId === memberId) return true;
        if (isRoot && item.from === memberId && item.phrase?.k === 'evt.join') return true;
        return false;
      case 'warn':
      case 'err':
        return item.from === memberId || item.to === memberId;
      default:
        return false;
    }
  }

  return false;
}

export function isIncomingChatItem(item: ConvItem): boolean {
  return (
    item.kind === 'msg' ||
    item.kind === 'notify' ||
    item.kind === 'ask' ||
    item.kind === 'deliver' ||
    item.kind === 'err'
  );
}

export function isPeerMessageInMemberRoom(item: ConvItem, memberId: string): boolean {
  if (item.kind !== 'msg') return false;
  if (item.to === 'user') return false;
  return item.from === memberId || item.to === memberId;
}

export function getAskerMemberRoomId(view: RunView): string {
  const rId = rootId(view);
  const askerId = view.question?.actorId;
  if (!askerId || askerId === rId) return 'root';
  return `member:${askerId}`;
}

/**
 * Find the most recent alive member who sent a direct message (`msg` to `'user'`, `deliver`,
 * `notify`, or `ask`) to the user in this run. Returns `undefined` if none or retired.
 */
export function resolveLastDmSenderId(view: RunView): string | undefined {
  for (let i = view.items.length - 1; i >= 0; i--) {
    const item = view.items[i]!;
    const isMemberToUser =
      item.kind === 'deliver' ||
      item.kind === 'notify' ||
      item.kind === 'ask' ||
      (item.kind === 'msg' && item.to === 'user');
    if (!isMemberToUser) continue;
    const fromId = item.from;
    if (!fromId || fromId === 'user' || fromId === 'system') continue;
    const member = view.members[fromId];
    if (member && member.status !== 'retired') {
      return fromId;
    }
  }
  return undefined;
}

/**
 * Resolve the default `@` target in the "My Messages" (`dm`) inbox room.
 * When `autoFollow` is enabled, prefers the latest live member who messaged the user;
 * otherwise falls back to root (`rId ?? '__root__'`).
 */
export function resolveDefaultDmTarget(
  view: RunView,
  autoFollow: boolean,
  fallbackRoot = '__root__',
): string {
  const rId = rootId(view);
  if (autoFollow) {
    const lastSender = resolveLastDmSenderId(view);
    if (lastSender) return lastSender;
  }
  return rId ?? fallbackRoot;
}

/**
 * Parse a leading `@memberName message...` prefix when the user types `@谁 内容` directly.
 */
export function parseLeadingMention(
  rawText: string,
  candidates: MentionCandidate[],
): { targetId?: string; cleanText: string } {
  const trimmed = rawText.trim();
  const match = trimmed.match(/^@([^\s@]+)(?:\s+([\s\S]*))?$/);
  if (!match) return { cleanText: trimmed };
  const token = match[1]!.toLowerCase();
  const rest = (match[2] ?? '').trim();
  const found = candidates.find((c) => c.aliases.some((a) => a.toLowerCase() === token));
  if (!found) return { cleanText: trimmed };
  return {
    targetId: found.id,
    cleanText: rest || trimmed,
  };
}

/**
 * Detect if the user is actively typing an `@query` token at the end of input
 * (either at start of input or after whitespace) to open the inline `@mention` autocomplete popup.
 */
export function extractTrailingMentionQuery(
  rawText: string,
): { query: string; startIdx: number } | null {
  const match = rawText.match(/(?:^|\s)@([^\s@]*)$/);
  if (!match) return null;
  const fullMatch = match[0]!;
  const query = match[1] ?? '';
  const atOffset = fullMatch.lastIndexOf('@');
  const startIdx = (match.index ?? 0) + atOffset;
  return { query, startIdx };
}

function itemMatchesSearch(view: RunView, item: ConvItem, needle: string): boolean {
  const attText = item.attachments?.map((a) => `${a.name ?? ''} ${a.uri}`).join(' ') ?? '';
  const fields = [
    item.text,
    attText,
    renderPhrase(view, item.phrase),
    actorLabel(view, item.from),
    item.to ? actorLabel(view, item.to) : '',
    item.toolName ?? '',
    item.toolTarget ?? '',
    item.toolArgs ?? '',
    item.toolResult ?? '',
  ];
  return fields.some((f) => f && f.toLowerCase().includes(needle));
}

function itemMatchesMemberFilter(item: ConvItem, memberFilter: string): boolean {
  return item.from === memberFilter || item.to === memberFilter || item.subjectId === memberFilter;
}

/**
 * Build the chronological feed entries for a chat room, applying deduplication,
 * room visibility rules, trace toggle, optional member filter, search query,
 * and consecutive `evt.join` pill merging.
 */
export function buildRoomFeed(
  view: RunView,
  room: string,
  options: RoomFeedOptions = {},
): FeedEntry[] {
  const { showTraces = true, memberFilter = '', searchQuery = '', typeFilter = '' } = options;
  const rId = rootId(view);
  const needle = searchQuery.trim().toLowerCase();
  const deduped = dedupeViewItems(view.items);

  const evidence = deduped.filter(item => itemBelongsToRoom(item, room, rId) &&
    (!memberFilter || itemMatchesMemberFilter(item, memberFilter)) &&
    (!typeFilter || messageCategory(item.kind) === typeFilter));
  const hiddenSends = redundantSendSeqs(deduped, evidence);
  const filtered: ConvItem[] = [];
  for (const item of deduped) {
    if (hiddenSends.has(item.seq)) continue;
    if (!itemBelongsToRoom(item, room, rId)) continue;
    if (typeFilter && messageCategory(item.kind) !== typeFilter) continue;
    if (!showTraces && (item.kind === 'think' || item.kind === 'act')) continue;
    if (memberFilter && !itemMatchesMemberFilter(item, memberFilter)) continue;
    if (needle && !itemMatchesSearch(view, item, needle)) continue;
    filtered.push(item);
  }

  // Merge consecutive `evt.join` system pills from the same inviter (e.g. spawn_team)
  const entries: FeedEntry[] = [];
  for (const item of filtered) {
    if (item.kind === 'sys' && item.phrase?.k === 'evt.join' && item.subjectId) {
      const prev = entries[entries.length - 1];
      if (
        prev &&
        prev.kind === 'team_join' &&
        prev.byId === item.from &&
        Math.abs(item.at - prev.at) <= 8000
      ) {
        if (!prev.memberIds.includes(item.subjectId)) {
          prev.memberIds.push(item.subjectId);
        }
        prev.at = item.at;
        continue;
      }
      entries.push({
        kind: 'team_join',
        key: `join_${item.seq}`,
        seq: item.seq,
        at: item.at,
        byId: item.from,
        memberIds: [item.subjectId],
      });
      continue;
    }
    entries.push({ kind: 'item', item });
  }

  return entries;
}

/**
 * Count unread incoming chat messages in `room` with `seq > seenSeq`.
 */
export function countRoomUnread(
  view: RunView,
  room: string,
  seenSeq: number,
  dedupedItems?: ConvItem[],
): number {
  const rId = rootId(view);
  const items = dedupedItems ?? dedupeViewItems(view.items);
  let count = 0;
  for (const item of items) {
    if (item.seq <= seenSeq) continue;
    if (!isIncomingChatItem(item)) continue;
    if (!itemBelongsToRoom(item, room, rId)) continue;
    count++;
  }
  return count;
}

/**
 * Get the latest chat message preview for a room (for IM-style contact list previews in LeftRail).
 */
export function getRoomLastPreview(
  view: RunView,
  room: string,
  dedupedItems?: ConvItem[],
): RoomLastPreview | null {
  const rId = rootId(view);
  const items = dedupedItems ?? dedupeViewItems(view.items);
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (
      item.kind !== 'msg' &&
      item.kind !== 'notify' &&
      item.kind !== 'ask' &&
      item.kind !== 'deliver' &&
      item.kind !== 'user'
    ) {
      continue;
    }
    if (!itemBelongsToRoom(item, room, rId)) continue;
    const raw = (item.text || renderPhrase(view, item.phrase)).replace(/\s+/g, ' ').trim();
    if (!raw) continue;
    return {
      text: raw,
      at: item.at,
      kind: item.kind,
      fromId: item.from,
      toId: item.to,
    };
  }
  return null;
}

/**
 * Format a concise single-line preview string for LeftRail contact list items.
 */
export function formatRoomPreviewLine(
  view: RunView,
  room: string,
  preview: RoomLastPreview,
): string {
  const rId = rootId(view);
  if (room === 'dm') {
    if (preview.kind === 'user') {
      const toLabel = preview.toId && preview.toId !== rId ? `@${actorLabel(view, preview.toId)} ` : '';
      return `你：${toLabel}${preview.text}`;
    }
    return `${actorLabel(view, preview.fromId)}：${preview.text}`;
  }
  if (room === 'team') {
    const fromLabel = preview.kind === 'user' ? '你' : actorLabel(view, preview.fromId);
    if (preview.toId && preview.toId !== 'user') {
      const toLabel = actorLabel(view, preview.toId);
      return `${fromLabel} → ${toLabel}：${preview.text}`;
    }
    if (preview.kind === 'ask' || preview.kind === 'deliver' || preview.kind === 'notify') {
      return `${fromLabel} → 你：${preview.text}`;
    }
    return `${fromLabel}：${preview.text}`;
  }
  const memberId = resolveRoomMemberId(room, rId);
  if (memberId) {
    if (preview.kind === 'user') return `你：${preview.text}`;
    if (preview.fromId === memberId) {
      if (preview.toId && preview.toId !== 'user') {
        return `→ ${actorLabel(view, preview.toId)}：${preview.text}`;
      }
      return preview.text;
    }
    return `${actorLabel(view, preview.fromId)}：${preview.text}`;
  }
  return preview.text;
}
