import type { MessageFilter } from '../lib/chatModel';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ScrollFollowState } from '../lib/scrollFollow';

const PAGE = 60;
const WINDOW = 240;
const ANCHOR_DEBOUNCE_MS = 150;

interface Position { key?: string; offset: number; top: number; pinned: boolean }
export interface RoomHistory {
  position?: Position;
  first?: string;
  traces?: boolean;
  system?: boolean;
  expanded?: Record<string, boolean>;
  filter?: string;
  typeFilter?: MessageFilter;
  profile?: boolean;
  overview?: boolean;
  query?: string;
  searching?: boolean;
  match?: number;
  measuredHeights?: Map<string, number>;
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

function syncMeasuredHeights(feed: HTMLElement, cache: Map<string, number>): void {
  const entries = feed.querySelectorAll<HTMLElement>('[data-entry]');
  for (let i = 0; i < entries.length; i++) {
    const el = entries[i]!;
    const key = el.dataset.entry;
    if (!key) continue;
    const h = el.offsetHeight;
    if (h > 0) {
      cache.set(key, h);
      el.style.containIntrinsicSize = `auto ${h}px`;
    }
  }
}

/** Keep an entry + pixel offset, not just scrollTop: wrapping and the number of rows above can change. */
export function useRoomHistory(saved: RoomHistory, keys: string[], search: string, filter: string, revision: number) {
  const feedRef = useRef<HTMLDivElement>(null);
  const follow = useRef(new ScrollFollowState(saved.position?.pinned ?? true));
  const position = useRef(saved.position);
  const previous = useRef({ count: keys.length, search, filter });
  const mounted = useRef(false);
  const prepend = useRef<Position | undefined>(undefined);
  const anchorTimer = useRef<number | null>(null);
  const programmaticRaf = useRef<number | null>(null);
  const measuredHeights = useRef<Map<string, number>>(saved.measuredHeights ?? new Map<string, number>());
  saved.measuredHeights = measuredHeights.current;

  const [away, setAway] = useState(!follow.current.pinned);
  const [unread, setUnread] = useState(0);
  const [first, setFirst] = useState(saved.first);
  const [match, setMatch] = useState(saved.match ?? 0);
  const [canReturn, setCanReturn] = useState(false);
  const returnPosition = useRef<Position | undefined>(undefined);
  const returnFirst = useRef<string | undefined>(first);
  const pendingJump = useRef<string | undefined>(undefined);
  const pendingBottomReset = useRef(false);
  const restoreRequested = useRef(false);
  const [jumpRevision, setJumpRevision] = useState(0);
  const index = Math.min(match, Math.max(0, keys.length - 1));
  const start = search ? Math.floor(index / PAGE) * PAGE : first && keys.includes(first) ? keys.indexOf(first) : Math.max(0, keys.length - PAGE);
  const end = Math.min(keys.length, start + (search ? PAGE : WINDOW));

  function scheduleProgrammaticClear() {
    if (programmaticRaf.current !== null) window.cancelAnimationFrame(programmaticRaf.current);
    programmaticRaf.current = window.requestAnimationFrame(() => {
      programmaticRaf.current = null;
      follow.current.clearProgrammatic();
    });
  }

  function scheduleAnchorSave() {
    if (search) return;
    if (anchorTimer.current !== null) window.clearTimeout(anchorTimer.current);
    anchorTimer.current = window.setTimeout(() => {
      anchorTimer.current = null;
      const el = feedRef.current;
      if (!el || previous.current.search) return;
      syncMeasuredHeights(el, measuredHeights.current);
      position.current = anchor(el, follow.current.pinned);
      saved.position = position.current;
    }, ANCHOR_DEBOUNCE_MS);
  }

  function detachByUser() {
    if (!follow.current.pinned) return;
    follow.current.onUserDetach();
    setAway(true);
    if (!search && !first) setFirst(keys[start]);
  }

  function followToBottom() {
    const el = feedRef.current;
    if (!el || !follow.current.beginAutoFollow()) return;
    el.scrollTop = el.scrollHeight;
    scheduleProgrammaticClear();
  }

  function handleScroll() {
    const el = feedRef.current;
    if (!el) return;
    if (!search && end < keys.length) {
      follow.current.onUserDetach();
      setAway(true);
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) loadNewer();
      scheduleAnchorSave();
      return;
    }
    const outcome = follow.current.onScroll(
      { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight },
      performance.now(),
    );
    if (outcome.consumedProgrammatic) return;
    if (outcome.repin) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    setAway(!outcome.pinned);
    if (outcome.pinned) {
      setUnread(0);
    } else if (!search && !first) {
      // Fix the front of the current page while reading older messages.
      setFirst(keys[start]);
    }
    scheduleAnchorSave();
  }

  function scrollToBottom() {
    const el = feedRef.current;
    if (!el) return;
    follow.current.beginExplicitPin(performance.now());
    // Unload extra older pages when explicitly returning to the bottom, reclaiming lightweight PAGE=60 DOM window.
    if (!search && first !== undefined) {
      pendingBottomReset.current = true;
      setFirst(undefined);
    }
    returnPosition.current = undefined;
    returnFirst.current = undefined;
    setCanReturn(false);
    el.scrollTop = el.scrollHeight;
    scheduleProgrammaticClear();
    setAway(false);
    setUnread(0);
    scheduleAnchorSave();
  }

  function jumpTo(key: string) {
    const targetIndex = keys.indexOf(key);
    const el = feedRef.current;
    if (targetIndex < 0 || !el) return;
    syncMeasuredHeights(el, measuredHeights.current);
    returnPosition.current = anchor(el, follow.current.pinned);
    returnFirst.current = first;
    setCanReturn(true);
    follow.current.onUserDetach();
    setAway(true);
    pendingJump.current = key;
    setJumpRevision((rev) => rev + 1);
    setFirst(keys[Math.floor(targetIndex / PAGE) * PAGE]);
  }

  function returnToPreviousPosition() {
    const savedPosition = returnPosition.current;
    if (!savedPosition) return;
    position.current = savedPosition;
    setFirst(returnFirst.current);
    requestAnimationFrame(() => {
      const feed = feedRef.current;
      if (feed) {
        if (savedPosition.pinned) {
          feed.scrollTop = feed.scrollHeight;
        } else {
          restore(feed, savedPosition);
        }
      }
      if (savedPosition.pinned) {
        follow.current.beginExplicitPin(performance.now());
        scheduleProgrammaticClear();
        setAway(false);
        setUnread(0);
      } else {
        follow.current.onUserDetach();
        setAway(true);
      }
      returnPosition.current = undefined;
      returnFirst.current = undefined;
      setCanReturn(false);
    });
  }

  // Load the target page before scrolling; the row does not exist in the DOM otherwise.
  useLayoutEffect(() => {
    const key = pendingJump.current;
    if (!key) return;
    const node = Array.from(feedRef.current?.querySelectorAll<HTMLElement>('[data-entry]') ?? [])
      .find((entry) => entry.dataset.entry === key);
    if (!node) return;
    pendingJump.current = undefined;
    const feed = feedRef.current;
    if (feed) {
      syncMeasuredHeights(feed, measuredHeights.current);
      const feedRect = feed.getBoundingClientRect();
      const nodeRect = node.getBoundingClientRect();
      const top = feed.scrollTop + nodeRect.top - feedRect.top - (feed.clientHeight - node.offsetHeight) / 2;
      feed.scrollTop = Math.max(0, top);
    }
    node.classList.remove('is-attention-pulse');
    void node.offsetWidth;
    node.classList.add('is-attention-pulse');
    follow.current.onUserDetach();
    setAway(true);
  }, [jumpRevision, start, end, keys.length]);

  function restorePosition() {
    restoreRequested.current = true;
  }

  function loadNewer() {
    const el = feedRef.current;
    if (!el || end >= keys.length) return;
    syncMeasuredHeights(el, measuredHeights.current);
    prepend.current = anchor(el, false);
    setFirst(keys[Math.min(Math.max(0, keys.length - WINDOW), start + PAGE)]);
  }

  function loadOlder() {
    const el = feedRef.current;
    if (!el) return;
    syncMeasuredHeights(el, measuredHeights.current);
    prepend.current = anchor(el, follow.current.pinned);
    setFirst(keys[Math.max(0, start - PAGE)]);
  }

  // User scroll intent listeners: wheel up, dragging scrollbar, touch, or PgUp/Up/Home immediately unpin.
  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) detachByUser();
    };
    const onPointerDown = (event: PointerEvent) => {
      // Clicking/dragging the native vertical scrollbar track sits outside clientWidth.
      const rect = el.getBoundingClientRect();
      if (event.clientX >= rect.left + el.clientWidth - 2) {
        detachByUser();
      }
    };
    const onTouchStart = () => {
      detachByUser();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'PageUp' || event.key === 'ArrowUp' || event.key === 'Home') {
        detachByUser();
      }
    };
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('pointerdown', onPointerDown, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('keydown', onKeyDown);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('pointerdown', onPointerDown);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('keydown', onKeyDown);
    };
  });

  useLayoutEffect(() => {
    const feed = feedRef.current!;
    const last = previous.current;
    const initial = !mounted.current;
    mounted.current = true;
    previous.current = { count: keys.length, search, filter };
    syncMeasuredHeights(feed, measuredHeights.current);

    if (pendingBottomReset.current) {
      pendingBottomReset.current = false;
      follow.current.beginExplicitPin(performance.now());
      feed.scrollTop = feed.scrollHeight;
      scheduleProgrammaticClear();
      setAway(false);
      setUnread(0);
      return;
    }

    if (restoreRequested.current) {
      restoreRequested.current = false;
      if (position.current) {
        restore(feed, position.current);
        if (position.current.pinned) {
          follow.current.beginExplicitPin(performance.now());
          setAway(false);
          setUnread(0);
        } else {
          follow.current.onUserDetach();
          setAway(true);
        }
      } else scrollToBottom();
      return;
    }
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
      follow.current.onUserDetach();
      setAway(true);
    } else if (initial || last.search || last.filter !== filter) {
      scrollToBottom();
    } else if (follow.current.pinned) {
      followToBottom();
    } else if (keys.length > last.count) {
      setUnread(n => n + keys.length - last.count);
    }
  }, [keys.length, search, filter, start, revision]);

  useLayoutEffect(() => {
    const feed = feedRef.current!;
    const observer = new ResizeObserver(() => {
      if (search) return;
      syncMeasuredHeights(feed, measuredHeights.current);
      if (follow.current.pinned) followToBottom();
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
    return () => {
      if (anchorTimer.current !== null) window.clearTimeout(anchorTimer.current);
      if (programmaticRaf.current !== null) window.cancelAnimationFrame(programmaticRaf.current);
      syncMeasuredHeights(feed, measuredHeights.current);
      if (!previous.current.search) saved.position = anchor(feed, follow.current.pinned);
    };
  }, [saved]);

  // Explicitly capture before the filtered DOM replaces the normal reading view.
  function beforeSearch() {
    if (!search && feedRef.current) {
      syncMeasuredHeights(feedRef.current, measuredHeights.current);
      position.current = anchor(feedRef.current, follow.current.pinned);
    }
  }
  function navigate(delta: number) {
    if (keys.length) setMatch((index + delta + keys.length) % keys.length);
  }
  return {
    feedRef,
    away,
    unread,
    handleScroll,
    scrollToBottom,
    start,
    end,
    loadOlder,
    loadNewer,
    beforeSearch,
    navigate,
    index,
    jumpTo,
    returnToPreviousPosition,
    canReturn,
    restorePosition,
    measuredHeights: measuredHeights.current,
  };
}
