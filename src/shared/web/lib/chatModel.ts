import { type ConvItem, type RunView, rootId } from '@claw-view';
import { actorLabel, getActiveWordConfig, renderPhrase } from './format';

export type FeedEntry =
  | {
      kind: 'item';
      item: ConvItem;
      /**
       * Present when consecutive same-content messages to different recipients were merged into
       * one group-send entry (e.g. one user message sent to several members, or a member's
       * multi-recipient `send`). Lists every recipient ID in delivery order.
       */
      mergedTo?: string[];
      /** Every item sequence folded into this entry; the representative is `item`. */
      mergedSeqs?: number[];
    }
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
  if (kind === 'think' || kind === 'act' || kind === 'private') return 'trace';
  if (kind === 'deliver') return 'deliver';
  if (kind === 'sys' || kind === 'warn' || kind === 'err') return 'system';
  return 'message';
}

export interface RoomFeedOptions {
  typeFilter?: MessageFilter;
  showTraces?: boolean;
  memberFilter?: string;
  /** Optional peer-pair spotlight filter (`[memberA, memberB]`) in team chat. */
  pairFilter?: [string, string] | null;
  /** Hide system/error/warning entries from the conversation feed. */
  showSystem?: boolean;
  searchQuery?: string;
}

export interface RoomLastPreview {
  text: string;
  at: number;
  kind: ConvItem['kind'];
  fromId?: string;
  toId?: string;
  hasAttachments?: boolean;
}

export interface MentionCandidate {
  id: string;
  label: string;
  aliases: string[];
}

/** Zero-protocol-intrusion frontend quote reply reference. */
export interface ReplyQuoteRef {
  seq: number;
  entryKey?: string;
  senderId?: string;
  senderName: string;
  senderColor?: string;
  excerpt: string;
}

const QUOTE_HEADER_RE = /^>\s*\[@([^\]]+?)(?:\s+#(\d+))?\]:\s*(.+?)(?:\r?\n\r?\n|\r?\n(?=>)|$)/;

/** Format a compact leading Markdown quote block for outgoing quoted replies. */
export function formatOutgoingReplyQuote(reply: ReplyQuoteRef, bodyText: string): string {
  const cleanExcerpt = reply.excerpt.replace(/\s+/g, ' ').trim().slice(0, 110);
  const seqTag = reply.seq >= 0 ? ` #${reply.seq}` : '';
  const header = `> [@${reply.senderName}${seqTag}]: ${cleanExcerpt || '[图片]'}`;
  return bodyText.trim() ? `${header}\n\n${bodyText}` : header;
}

/** Parse a leading quote reply header back out of message text for clickable `MessageReply` card rendering. */
export function parseLeadingReplyQuote(rawText: string): {
  quote: { senderName: string; seq?: number; excerpt: string } | null;
  body: string;
} {
  if (!rawText.startsWith('> [@')) return { quote: null, body: rawText };
  const match = QUOTE_HEADER_RE.exec(rawText);
  if (!match) return { quote: null, body: rawText };
  const senderName = match[1]!.trim();
  const seq = match[2] ? Number.parseInt(match[2], 10) : undefined;
  const excerpt = match[3]!.trim();
  const body = rawText.slice(match[0].length).replace(/^\r?\n/, '');
  return {
    quote: { senderName, ...(Number.isFinite(seq) ? { seq } : {}), excerpt },
    body,
  };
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

interface ParsedSendMeta {
  queued: boolean;
  recipients: string[];
  content?: string;
}

interface ProjectionCache {
  runId?: string;
  items: ConvItem[];
  lastLen: number;
  lastSeq: number;
  deduped: ConvItem[];
}

const projectionCacheByView = new WeakMap<RunView, ProjectionCache>();
const sendMetaByItem = new WeakMap<ConvItem, ParsedSendMeta | null>();
const shellTestCmdByItem = new WeakMap<ConvItem, string | null>();

interface HistoryIndex {
  items: ConvItem[];
  first?: ConvItem;
  tail?: ConvItem;
  cursor: number;
  version: number;
  root?: string;
  memberCount: number;
  pending: Map<ConvItem, ConvItem['status']>;
  checks: Map<number, ConvItem>;
  feeds: Map<string, { version: number; entries: FeedEntry[] }>;
  deliveries: Map<string, { version: number; items: ConvItem[] }>;
  unread: Map<string, { version: number; count: number }>;
}
const historyIndexes = new WeakMap<RunView, HistoryIndex>();

/** Only inspect new items and in-flight records; completed history stays untouched on deltas. */
function syncHistoryIndex(view: RunView): HistoryIndex {
  let index = historyIndexes.get(view);
  if (!index || index.items !== view.items || index.cursor > view.items.length || index.first !== view.items[0]
    || (index.cursor > 0 && index.tail !== view.items[index.cursor - 1])) {
    index = {
      items: view.items, first: view.items[0], cursor: 0, version: 0,
      memberCount: -1, pending: new Map(), checks: new Map(),
      feeds: new Map(), deliveries: new Map(), unread: new Map(),
    };
    historyIndexes.set(view, index);
  }
  let changed = false;
  const root = rootId(view);
  if (root !== index.root || view.order.length !== index.memberCount) {
    index.root = root;
    index.memberCount = view.order.length;
    changed = true;
  }
  for (const [item, status] of index.pending) {
    if (item.status !== status) changed = true;
    if (item.status !== 'running') {
      index.pending.delete(item);
      if (getCachedTestCommand(item)) index.checks.set(item.seq, item);
    } else {
      index.pending.set(item, item.status);
    }
  }
  while (index.cursor < view.items.length) {
    const item = view.items[index.cursor++]!;
    if (item.status === 'running') index.pending.set(item, item.status);
    if (getCachedTestCommand(item)) index.checks.set(item.seq, item);
    changed = true;
  }
  index.tail = view.items[index.cursor - 1];
  if (changed) {
    index.version++;
    index.feeds.clear();
    index.deliveries.clear();
    index.unread.clear();
  }
  return index;
}

function getParsedSendMeta(item: ConvItem): ParsedSendMeta | null {
  if (item.kind !== 'act' || item.status !== 'done' || !item.from || !['send', 'org.send'].includes(item.toolName ?? '')) {
    return null;
  }
  const cached = sendMetaByItem.get(item);
  if (cached !== undefined) return cached;

  if (!item.toolArgs && item.sendQueued && item.sendTo?.length) {
    const meta: ParsedSendMeta = { queued: true, recipients: [...new Set(item.sendTo)] };
    sendMetaByItem.set(item, meta);
    return meta;
  }
  if (!item.toolArgs) {
    sendMetaByItem.set(item, null);
    return null;
  }
  try {
    const args = JSON.parse(item.toolArgs) as { to?: unknown; content?: unknown };
    const result = JSON.parse(item.toolResult ?? '{}') as { queued?: unknown };
    if (result.queued !== true || typeof args.content !== 'string') {
      sendMetaByItem.set(item, null);
      return null;
    }
    const rawTo = typeof args.to === 'string' ? [args.to] : args.to;
    if (!Array.isArray(rawTo) || !rawTo.length || rawTo.some((to) => typeof to !== 'string' || !to)) {
      sendMetaByItem.set(item, null);
      return null;
    }
    const meta: ParsedSendMeta = {
      queued: true,
      recipients: [...new Set(rawTo as string[])],
      content: args.content,
    };
    sendMetaByItem.set(item, meta);
    return meta;
  } catch {
    sendMetaByItem.set(item, null);
    return null;
  }
}

/** Cached shell test command extractor (parses `toolArgs` at most once per completed ConvItem). */
export function getCachedTestCommand(item: ConvItem): string | undefined {
  if (item.kind !== 'act' || item.toolName?.replace(/^workspace\./, '') !== 'shell' || item.exitCode === undefined) {
    return undefined;
  }
  const cached = shellTestCmdByItem.get(item);
  if (cached !== undefined) return cached ?? undefined;
  let command = item.toolTarget || item.text;
  if (item.toolArgs) {
    try {
      const args = JSON.parse(item.toolArgs) as { command?: unknown };
      if (typeof args.command === 'string') command = args.command;
    } catch { /* fallback to toolTarget */ }
  }
  const matched = /\b(test|check|pytest|vitest|jest|playwright)\b/i.test(command) ? command : null;
  shellTestCmdByItem.set(item, matched);
  return matched ?? undefined;
}

/** Pre-collect delivery verification shell items for a given sender before `beforeSeq` without O(N) JSON.parse. */
export function collectDeliveryChecks(view: RunView, fromId: string | undefined, beforeSeq: number): ConvItem[] {
  const index = syncHistoryIndex(view);
  const key = JSON.stringify([fromId, beforeSeq]);
  const cached = index.deliveries.get(key);
  if (cached?.version === index.version) return cached.items;
  const items = [...index.checks.values()]
    .filter(item => item.seq < beforeSeq && (!fromId || item.from === fromId))
    .sort((a, b) => a.seq - b.seq);
  index.deliveries.set(key, { version: index.version, items });
  return items;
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

/** Fast memoized `dedupeViewItems` keyed on `(RunView, items.length, lastSeq)`. */
export function getDedupedViewItems(view: RunView): ConvItem[] {
  const items = view.items;
  const len = items.length;
  const lastSeq = len > 0 ? items[len - 1]!.seq : -1;
  const cached = projectionCacheByView.get(view);
  if (cached && cached.runId === view.runId && cached.items === items && cached.lastLen === len && cached.lastSeq === lastSeq) {
    return cached.deduped;
  }
  const deduped = dedupeViewItems(items);
  projectionCacheByView.set(view, {
    runId: view.runId,
    items,
    lastLen: len,
    lastSeq,
    deduped,
  });
  return deduped;
}

/** Collapse a successful send only when every recipient has exact visible message evidence.
 * Uses WeakMap-memoized tool argument parsing so historical `send` items are never re-parsed on streaming ticks.
 */
export function redundantSendSeqs(items: ConvItem[], evidence: ConvItem[]): Set<number> {
  const hidden = new Set<number>();
  const available = new Map<string, number[]>();
  const availableByPair = new Map<string, number[]>();
  const key = (from: string, to: string, text: string) => `${from}\u0000${to}\u0000${text}`;
  const pairKey = (from: string, to: string) => `${from}\u0000${to}`;
  for (const item of evidence) {
    if ((item.kind !== 'msg' && item.kind !== 'deliver') || !item.from) continue;
    const to = item.kind === 'deliver' ? 'user' : item.to;
    if (!to) continue;
    const k = key(item.from, to, item.text);
    const rows = available.get(k);
    if (rows) rows.push(item.seq);
    else available.set(k, [item.seq]);
    const pk = pairKey(item.from, to);
    const prows = availableByPair.get(pk);
    if (prows) prows.push(item.seq);
    else availableByPair.set(pk, [item.seq]);
  }
  for (const item of items) {
    const meta = getParsedSendMeta(item);
    if (!meta || !item.from) continue;
    if (meta.content === undefined) {
      const pkeys = meta.recipients.map((to) => pairKey(item.from!, to));
      if (pkeys.every((pk) => (availableByPair.get(pk)?.length ?? 0) > 0)) {
        pkeys.forEach((pk) => availableByPair.get(pk)!.shift());
        hidden.add(item.seq);
      }
      continue;
    }
    const keys = meta.recipients.map((to) => key(item.from!, to, meta.content!));
    if (!keys.every((k) => (available.get(k)?.length ?? 0) > 0)) continue;
    keys.forEach((k) => available.get(k)!.shift());
    hidden.add(item.seq);
  }
  return hidden;
}

const DM_SYS_KEYS = new Set([
  'evt.join',
  'evt.gatePassed',
  'evt.gateRejected',
]);

export function itemBelongsToRoom(
  item: ConvItem,
  room: string,
  rId: string | undefined,
): boolean {
  if (item.kind === 'private') return resolveRoomMemberId(room, rId) === item.from;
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

/**
 * Cursor-aware inline trigger detector for `@member` or `#file` anywhere in the textarea
 * (not just at the very end of the string).
 */
export function extractCursorTriggerQuery(
  rawText: string,
  cursorIdx: number,
): { trigger: '@' | '#'; query: string; startIdx: number; endIdx: number } | null {
  const clamped = Math.max(0, Math.min(rawText.length, cursorIdx));
  const before = rawText.slice(0, clamped);
  const match = before.match(/(?:^|\s)([@#])([^\s@#]*)$/);
  if (!match) return null;
  const trigger = match[1] as '@' | '#';
  const query = match[2] ?? '';
  const triggerOffset = match[0]!.lastIndexOf(trigger);
  const startIdx = (match.index ?? 0) + triggerOffset;
  return { trigger, query, startIdx, endIdx: clamped };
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

function itemMatchesPairFilter(item: ConvItem, pair: [string, string]): boolean {
  const [a, b] = pair;
  const from = item.from ?? (item.kind === 'user' ? 'user' : undefined);
  const to = item.to ?? (item.kind === 'deliver' || item.kind === 'ask' || item.kind === 'notify' ? 'user' : undefined);
  return (from === a && to === b) || (from === b && to === a);
}

/** Adjacent same-content broadcasts are merged only when emitted as one batch. */
const BROADCAST_MERGE_WINDOW_MS = 5000;

/**
 * Recipient ID for a message kind that can be broadcast to multiple members, else null.
 * Multi-recipient sends emit one `mailbox.send` item per recipient back-to-back.
 */
export function broadcastRecipientId(item: ConvItem): string | null {
  if (item.kind !== 'user' && item.kind !== 'msg') return null;
  const to = item.to;
  if (!to || to === 'user' || to === 'system') return null;
  if (item.kind === 'user') return item.from === 'user' || !item.from ? to : null;
  return item.from && item.from !== 'user' && item.from !== 'system' ? to : null;
}

function attachmentSignature(item: ConvItem): string {
  return item.attachments?.map((a) => `${a.id}|${a.uri}|${a.bytes}`).join(',') ?? '';
}

function broadcastFingerprint(item: ConvItem): string | null {
  if (!broadcastRecipientId(item)) return null;
  const body = item.phrase ? JSON.stringify(item.phrase) : item.text;
  return `${item.kind}\u0000${item.from ?? ''}\u0000${body}\u0000${attachmentSignature(item)}`;
}

export function buildRoomFeed(
  view: RunView,
  room: string,
  options: RoomFeedOptions = {},
): FeedEntry[] {
  const { showTraces = true, showSystem = true, memberFilter = '', pairFilter = null, searchQuery = '', typeFilter = '' } = options;
  const rId = rootId(view);
  const needle = searchQuery.trim().toLowerCase();
  const index = syncHistoryIndex(view);
  const cacheKey = JSON.stringify([room, showTraces, showSystem, memberFilter, pairFilter, typeFilter]);
  const cached = !needle ? index.feeds.get(cacheKey) : undefined;
  if (cached?.version === index.version) return cached.entries;
  const deduped = getDedupedViewItems(view);

  const evidence = deduped.filter((item) =>
    itemBelongsToRoom(item, room, rId) &&
    (!memberFilter || itemMatchesMemberFilter(item, memberFilter)) &&
    (!pairFilter || itemMatchesPairFilter(item, pairFilter)) &&
    (!typeFilter || messageCategory(item.kind) === typeFilter),
  );
  const hiddenSends = redundantSendSeqs(deduped, evidence);
  const filtered: ConvItem[] = [];
  for (const item of deduped) {
    if (hiddenSends.has(item.seq)) continue;
    if (!itemBelongsToRoom(item, room, rId)) continue;
    if (typeFilter && messageCategory(item.kind) !== typeFilter) continue;
    if (!showSystem && (item.kind === 'sys' || item.kind === 'warn' || item.kind === 'err')) continue;
    if (!showTraces && (item.kind === 'think' || item.kind === 'act' || item.kind === 'private')) continue;
    if (memberFilter && !itemMatchesMemberFilter(item, memberFilter)) continue;
    if (pairFilter && !itemMatchesPairFilter(item, pairFilter)) continue;
    if (needle && !itemMatchesSearch(view, item, needle)) continue;
    filtered.push(item);
  }

  const entries: FeedEntry[] = [];
  let openBroadcast: {
    entry: Extract<FeedEntry, { kind: 'item' }>;
    signature: string;
    lastAt: number;
    toIds: string[];
    seqs: number[];
  } | null = null;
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
      openBroadcast = null;
      continue;
    }
    const toId = broadcastRecipientId(item);
    const signature = broadcastFingerprint(item);
    if (
      openBroadcast &&
      signature &&
      toId &&
      openBroadcast.signature === signature &&
      !openBroadcast.toIds.includes(toId) &&
      item.seq > openBroadcast.entry.item.seq &&
      Math.abs(item.at - openBroadcast.lastAt) <= BROADCAST_MERGE_WINDOW_MS
    ) {
      openBroadcast.toIds.push(toId);
      openBroadcast.seqs.push(item.seq);
      openBroadcast.lastAt = Math.max(openBroadcast.lastAt, item.at);
      openBroadcast.entry.mergedTo = openBroadcast.toIds;
      openBroadcast.entry.mergedSeqs = openBroadcast.seqs;
      continue;
    }
    const entry: Extract<FeedEntry, { kind: 'item' }> = { kind: 'item', item };
    entries.push(entry);
    openBroadcast = signature && toId
      ? { entry, signature, lastAt: item.at, toIds: [toId], seqs: [item.seq] }
      : null;
  }

  if (!needle) {
    if (index.feeds.size >= 64) index.feeds.clear();
    index.feeds.set(cacheKey, { version: index.version, entries });
  }
  return entries;
}

export function countRoomUnread(
  view: RunView,
  room: string,
  seenSeq: number,
  dedupedItems?: ConvItem[],
): number {
  const index = syncHistoryIndex(view);
  const key = JSON.stringify([room, seenSeq]);
  const cached = index.unread.get(key);
  if (cached?.version === index.version) return cached.count;
  const rId = rootId(view);
  const items = dedupedItems ?? getDedupedViewItems(view);
  let count = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.seq <= seenSeq) break;
    if (!isIncomingChatItem(item)) continue;
    if (!itemBelongsToRoom(item, room, rId)) continue;
    count++;
  }
  if (index.unread.size >= 128) index.unread.clear();
  index.unread.set(key, { version: index.version, count });
  return count;
}

function attachmentFallbackText(count: number): string {
  const { language } = getActiveWordConfig();
  if (language === 'en') return count > 1 ? `[Image ×${count}]` : '[Image]';
  return count > 1 ? `[图片 ×${count}]` : '[图片]';
}

/**
 * Get the latest chat message preview for a room (for IM-style contact list previews in LeftRail).
 * Pure-image messages (empty `text` with `attachments`) gracefully preview as `[图片]`.
 */
export function getRoomLastPreview(
  view: RunView,
  room: string,
  dedupedItems?: ConvItem[],
): RoomLastPreview | null {
  const rId = rootId(view);
  const items = dedupedItems ?? getDedupedViewItems(view);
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
    const parsedQuote = parseLeadingReplyQuote(item.text || '');
    const cleanBody = (parsedQuote.body || renderPhrase(view, item.phrase)).replace(/\s+/g, ' ').trim();
    const attCount = item.attachments?.length ?? 0;
    const raw = cleanBody
      ? (attCount > 0 ? `${attachmentFallbackText(attCount)} ${cleanBody}` : cleanBody)
      : (attCount > 0 ? attachmentFallbackText(attCount) : '');
    if (!raw) continue;
    return {
      text: raw,
      at: item.at,
      kind: item.kind,
      fromId: item.from,
      toId: item.to,
      hasAttachments: attCount > 0,
    };
  }
  return null;
}

export function formatRoomPreviewLine(
  view: RunView,
  room: string,
  preview: RoomLastPreview,
): string {
  const rId = rootId(view);
  const you = actorLabel(view, 'user');
  if (room === 'dm') {
    if (preview.kind === 'user') {
      const toLabel = preview.toId && preview.toId !== rId ? `@${actorLabel(view, preview.toId)} ` : '';
      return `${you}：${toLabel}${preview.text}`;
    }
    return `${actorLabel(view, preview.fromId)}：${preview.text}`;
  }
  if (room === 'team') {
    const from = preview.kind === 'user' ? you : actorLabel(view, preview.fromId);
    const to =
      preview.kind === 'deliver' || preview.kind === 'ask' || preview.kind === 'notify'
        ? you
        : preview.toId
          ? actorLabel(view, preview.toId)
          : '';
    const route = to ? `${from} → ${to}` : from;
    return `${route}：${preview.text}`;
  }
  if (preview.kind === 'user') {
    return `${you}：${preview.text}`;
  }
  const memberId = resolveRoomMemberId(room, rId);
  if (preview.kind === 'msg' && preview.toId && preview.toId !== 'user') {
    if (preview.fromId === memberId) {
      return `→ ${actorLabel(view, preview.toId)}：${preview.text}`;
    }
    return `${actorLabel(view, preview.fromId)} →：${preview.text}`;
  }
  return preview.text;
}
