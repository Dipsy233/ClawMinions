import type { MessageFilter } from '../lib/chatModel';
import { useLayoutEffect, useRef, useState } from 'react';

const PAGE = 100;
interface Position { key?: string; offset: number; top: number; pinned: boolean }
export interface RoomHistory {
  position?: Position;
  first?: string;
  traces?: boolean;
  expanded?: Record<string, boolean>;
  filter?: string;
  typeFilter?: MessageFilter;
  profile?: boolean;
  overview?: boolean;
  query?: string;
  searching?: boolean;
  match?: number;
}

function anchor(feed: HTMLElement, pinned: boolean): Position {
  const top = feed.getBoundingClientRect().top;
  const entry = Array.from(feed.querySelectorAll<HTMLElement>('[data-entry]')).find(el => el.getBoundingClientRect().bottom > top);
  return { key: entry?.dataset.entry, offset: entry ? entry.getBoundingClientRect().top - top : 0, top: feed.scrollTop, pinned };
}

function restore(feed: HTMLElement, saved: Position) {
  const entry = Array.from(feed.querySelectorAll<HTMLElement>('[data-entry]')).find(el => el.dataset.entry === saved.key);
  feed.scrollTop = entry ? feed.scrollTop + entry.getBoundingClientRect().top - feed.getBoundingClientRect().top - saved.offset : saved.top;
}

/** Keep an entry + pixel offset, not just scrollTop: wrapping and the number of rows above can change. */
export function useRoomHistory(saved: RoomHistory, keys: string[], search: string, filter: string, revision: number) {
  const feedRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(saved.position?.pinned ?? true);
  const position = useRef(saved.position);
  const previous = useRef({ count: keys.length, search, filter });
  const mounted = useRef(false);
  const prepend = useRef<Position | undefined>(undefined);
  const [away, setAway] = useState(!pinned.current);
  const [unread, setUnread] = useState(0);
  const [first, setFirst] = useState(saved.first);
  const [match, setMatch] = useState(saved.match ?? 0);
  const index = Math.min(match, Math.max(0, keys.length - 1));
  const start = search ? Math.floor(index / PAGE) * PAGE : first && keys.includes(first) ? keys.indexOf(first) : Math.max(0, keys.length - PAGE);
  const end = search ? start + PAGE : keys.length;
  const scrollGuardUntil = useRef(0);
  function handleScroll() {
    const el = feedRef.current!;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    if (!nearBottom && performance.now() < scrollGuardUntil.current) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    pinned.current = nearBottom;
    setAway(!pinned.current);
    if (pinned.current) setUnread(0);
    // Fix the front of the current page while reading older messages.
    else if (!search && !first) setFirst(keys[start]);
    if (!search) { position.current = anchor(el, pinned.current); saved.position = position.current; }
  }
  function scrollToBottom() {
    const el = feedRef.current;
    if (!el) return;
    scrollGuardUntil.current = performance.now() + 260;
    el.scrollTop = el.scrollHeight;
    pinned.current = true;
    setAway(false);
    setUnread(0);
    if (!search) { position.current = anchor(el, true); saved.position = position.current; }
  }
  function loadOlder() {
    prepend.current = anchor(feedRef.current!, pinned.current);
    setFirst(keys[Math.max(0, start - PAGE)]);
  }
  useLayoutEffect(() => {
    const feed = feedRef.current!;
    const last = previous.current;
    const initial = !mounted.current;
    mounted.current = true;
    previous.current = { count: keys.length, search, filter };
    if (filter !== last.filter && !search && !last.search) { setFirst(undefined); position.current = undefined; }
    if (search) {
      if (last.search !== search || last.filter !== filter) setMatch(0);
      return;
    }
    if (prepend.current) {
      restore(feed, prepend.current);
      prepend.current = undefined;
      handleScroll();
    } else if ((initial || last.search) && position.current && !position.current.pinned) {
      restore(feed, position.current);
      handleScroll();
    } else if (initial || last.search || last.filter !== filter || pinned.current) scrollToBottom();
    else if (keys.length > last.count) setUnread(n => n + keys.length - last.count);
  }, [keys.length, search, filter, start, revision]);
  useLayoutEffect(() => {
    const feed = feedRef.current!;
    const observer = new ResizeObserver(() => {
      if (search) return;
      if (pinned.current) scrollToBottom();
      else handleScroll();
    });
    observer.observe(feed);
    if (feed.firstElementChild) observer.observe(feed.firstElementChild);
    return () => observer.disconnect();
  }, [search, start, first, keys[start]]);
  useLayoutEffect(() => {
    saved.first = first;
    saved.match = index;
  }, [first, index, saved]);
  useLayoutEffect(() => {
    const feed = feedRef.current!;
    return () => { if (!previous.current.search) saved.position = anchor(feed, pinned.current); };
  }, [saved]);
  // Explicitly capture before the filtered DOM replaces the normal reading view.
  function beforeSearch() {
    if (!search && feedRef.current) position.current = anchor(feedRef.current, pinned.current);
  }
  function navigate(delta: number) {
    if (keys.length) setMatch((index + delta + keys.length) % keys.length);
  }
  return { feedRef, away, unread, handleScroll, scrollToBottom, start, end, loadOlder, beforeSearch, navigate, index };
}
