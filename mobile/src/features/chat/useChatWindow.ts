import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { historyBeforeSeq, type RunView } from '@claw-view';
import { buildRoomFeed, countRoomUnread, resolveQuoteSeq, type FeedEntry } from '@claw-web/lib/chatModel';
import { ScrollFollowState } from '@claw-web/lib/scrollFollow';
import { CHAT_PAGE, chatWindow, entrySeq, findQuote, type ChatAnchor } from './chatWindow';
import { canReadRoom } from './chatControls';

interface Options {
  view: RunView;
  room: string;
  entries: FeedEntry[];
  query: string;
  onlyAttachments: boolean;
  showTraces: boolean;
  canSend: boolean;
  clearFilters: () => void;
  onRead: (seq: number) => void;
  onLoadHistory: () => Promise<boolean>;
}

export function useChatWindow({ view, room, entries, query, onlyAttachments, showTraces, canSend, clearFilters, onRead, onLoadHistory }: Options) {
  const feedRef = useRef<HTMLDivElement>(null);
  const follow = useRef(new ScrollFollowState(true));
  const [anchor, setAnchor] = useState<ChatAnchor>();
  const [floor, setFloor] = useState<number>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(0);
  const restore = useRef<{ seq: number; offset?: number } | null>(null);
  const filtered = onlyAttachments || Boolean(query.trim());
  const page = chatWindow(entries, anchor);
  const hasOlder = page.older > 0 || historyBeforeSeq(view) !== undefined;
  const end = entries.at(-1);
  const latest = end?.kind === 'item' ? end.mergedSeqs?.at(-1) ?? end.item.seq : end?.seq;
  const atBottom = floor === undefined && !page.newer;

  function pin() {
    follow.current.beginExplicitPin(Date.now());
    setFloor(undefined);
    setAnchor(undefined);
  }

  function detach() {
    follow.current.onUserDetach();
    // Historical (negative) rows aren't new mail, including when this room has no recent entries.
    setFloor(prev => prev ?? Math.max(-1, latest ?? -1));
    if (!anchor && page.rows.length) setAnchor({ seq: entrySeq(page.rows[0]!), offset: 0 });
  }

  function scrollToBottom() {
    request.current++;
    setLoading(false);
    setError('');
    restore.current = null;
    pin();
    const el = feedRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }

  useLayoutEffect(() => {
    // A jump can intentionally clear a search to reveal its source.
    if (!restore.current) scrollToBottom();
    return () => { request.current++; };
  }, [view, room, query, onlyAttachments, showTraces]);

  function followTail() {
    const el = feedRef.current;
    if (!el || !follow.current.beginAutoFollow()) return;
    el.scrollTop = el.scrollHeight;
    requestAnimationFrame(() => follow.current.clearProgrammatic());
  }

  // Keyboard resize should only move readers who are following live output.
  useEffect(() => {
    if (!feedRef.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(followTail);
    observer.observe(feedRef.current);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = feedRef.current;
    const pending = restore.current;
    restore.current = null;
    if (!el || !pending) { followTail(); return; }
    const row = el.querySelector<HTMLElement>(`[data-msg-seq="${pending.seq}"]`);
    if (!row) return;
    if (pending.offset !== undefined) {
      el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - pending.offset;
    } else {
      row.scrollIntoView({ block: 'center' });
      row.classList.add('is-quote-flash');
      setTimeout(() => row.classList.remove('is-quote-flash'), 1200);
    }
  }, [entries, view.seq, anchor]);

  useEffect(() => {
    const markVisible = () => {
      if (latest !== undefined && latest >= 0 && canReadRoom(canSend, document.visibilityState === 'visible',
        atBottom && follow.current.pinned, query, onlyAttachments)) onRead(latest);
    };
    markVisible();
    document.addEventListener('visibilitychange', markVisible);
    return () => document.removeEventListener('visibilitychange', markVisible);
  }, [canSend, atBottom, query, onlyAttachments, latest, onRead]);

  function onScroll() {
    const el = feedRef.current;
    if (!el) return;
    const result = follow.current.onScroll(el, Date.now());
    if (result.repin) el.scrollTop = el.scrollHeight;
    if (!result.pinned || page.newer) detach();
    else {
      setFloor(undefined);
      setAnchor(undefined);
    }
  }

  async function shift(older: boolean) {
    const first = page.rows[0];
    const token = ++request.current;
    setError('');
    detach();
    if (older && !page.older) {
      // A clamped window can have an offset that points before the very first row.
      // Freeze that row exactly until the external store publishes the new prefix.
      if (first) setAnchor({ seq: entrySeq(first), offset: 0 });
      setLoading(true);
      try {
        if (!await onLoadHistory() || token !== request.current || follow.current.pinned) return;
      } catch (reason) {
        if (token === request.current) setError(reason instanceof Error ? reason.message : String(reason));
        return;
      } finally {
        if (token === request.current) setLoading(false);
      }
    }
    if (!first) { scrollToBottom(); return; }
    const el = feedRef.current;
    if (el) {
      // Preserve an actual visible row; total scrollHeight includes unrelated new mail at the tail.
      const top = el.getBoundingClientRect().top;
      const row = Array.from(el.querySelectorAll<HTMLElement>('[data-msg-seq]')).find(node => node.getBoundingClientRect().bottom > top);
      if (row) restore.current = { seq: Number(row.dataset.msgSeq), offset: row.getBoundingClientRect().top - top };
    }
    setAnchor({ seq: entrySeq(first), offset: older ? -CHAT_PAGE : CHAT_PAGE });
  }

  function jump(ref: number) {
    const seq = resolveQuoteSeq(view, ref);
    const match = seq === undefined ? undefined : findQuote(entries, seq);
    const source = match ?? (filtered && seq !== undefined ? findQuote(buildRoomFeed(view, room, { showTraces }), seq) : undefined);
    if (!source) {
      setError(hasOlder ? '原消息不在已加载的聊天中，可继续向前加载。' : '本房间没有找到原消息。');
      return;
    }
    request.current++;
    setLoading(false);
    setError('');
    if (!match) clearFilters();
    detach();
    restore.current = { seq: entrySeq(source) };
    setAnchor({ seq: entrySeq(source), offset: -Math.floor(CHAT_PAGE / 2) });
  }

  return {
    feedRef, entries: page.rows, atBottom, filtered, hasOlder, newer: page.newer,
    historyLoading: loading, historyError: error, dismissHistoryError: () => setError(''),
    unreadBelowCount: floor === undefined || filtered ? 0 : countRoomUnread(view, room, floor),
    onScroll, onUserDetach: () => {
      const el = feedRef.current;
      if (el && el.scrollHeight > el.clientHeight) detach();
    },
    onLoadOlder: () => void shift(true), onLoadNewer: () => void shift(false),
    onScrollToBottom: scrollToBottom, onJumpToQuoteSeq: jump,
  };
}
