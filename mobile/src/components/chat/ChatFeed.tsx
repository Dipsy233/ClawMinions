import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { type AttachmentView, type ConvItem, type RunView, rootId } from '@claw-view';
import { resolveMemberVisual } from '@desktop-lib/avatars';
import {
  collectDeliveryChecks,
  getCachedTestCommand,
  memberToRoomId,
  parseLeadingReplyQuote,
  type FeedEntry,
  type ReplyQuoteRef,
} from '@desktop-lib/chatModel';
import { actorLabel, renderPhrase } from '@desktop-lib/format';
import { formatAttachmentBytes } from '@desktop-lib/imageResize';
import { Avatar } from '../Avatar';
import { Icon } from '../Icons';
import { MarkdownText } from '../MarkdownText';
import type { ChatRoomId } from '../MemberListScreen';

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

const BADGE_LABEL: Partial<Record<ConvItem['kind'], string>> = {
  deliver: '交付',
  ask: '提问',
  notify: '通知',
  warn: '警告',
  err: '错误',
};

const MAX_MOBILE_BLOB_CACHE = 48;
const mobileAttachmentBlobUrlCache = new Map<string, string>();
const mobileAttachmentInFlight = new Map<string, Promise<string>>();

export function rememberMobileAttachmentBlobUrl(uri: string, blobUrl: string): void {
  if (!uri || !blobUrl) return;
  if (mobileAttachmentBlobUrlCache.has(uri)) {
    const prev = mobileAttachmentBlobUrlCache.get(uri)!;
    if (prev !== blobUrl && prev.startsWith('blob:')) {
      try { URL.revokeObjectURL(prev); } catch { /* ignore */ }
    }
    mobileAttachmentBlobUrlCache.delete(uri);
  }
  mobileAttachmentBlobUrlCache.set(uri, blobUrl);
  while (mobileAttachmentBlobUrlCache.size > MAX_MOBILE_BLOB_CACHE) {
    const oldest = mobileAttachmentBlobUrlCache.keys().next().value;
    if (oldest === undefined) break;
    const evicted = mobileAttachmentBlobUrlCache.get(oldest);
    mobileAttachmentBlobUrlCache.delete(oldest);
    if (evicted && evicted.startsWith('blob:')) {
      try { URL.revokeObjectURL(evicted); } catch { /* ignore */ }
    }
  }
}

export interface LightboxGalleryItem {
  att: AttachmentView;
  url: string;
}

function MobileAttachmentCards({
  attachments,
  fetchAttachmentBlob,
  onPreviewGallery,
}: {
  attachments: AttachmentView[];
  fetchAttachmentBlob?: (idOrUri: string, signal?: AbortSignal) => Promise<Blob>;
  onPreviewGallery: (items: LightboxGalleryItem[], startIndex: number) => void;
}) {
  const [urls, setUrls] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const att of attachments) {
      const hit = mobileAttachmentBlobUrlCache.get(att.uri);
      if (hit) init[att.uri] = hit;
    }
    return init;
  });

  useEffect(() => {
    if (!fetchAttachmentBlob) return;
    let cancelled = false;
    for (const att of attachments) {
      const cached = mobileAttachmentBlobUrlCache.get(att.uri);
      if (cached) {
        setUrls(prev => (prev[att.uri] === cached ? prev : { ...prev, [att.uri]: cached }));
        continue;
      }
      let pending = mobileAttachmentInFlight.get(att.uri);
      if (!pending) {
        pending = fetchAttachmentBlob(att.uri)
          .then(blob => {
            const url = URL.createObjectURL(blob);
            rememberMobileAttachmentBlobUrl(att.uri, url);
            return url;
          })
          .finally(() => {
            mobileAttachmentInFlight.delete(att.uri);
          });
        mobileAttachmentInFlight.set(att.uri, pending);
      }
      void pending
        .then(url => {
          if (!cancelled && url) {
            setUrls(prev => ({ ...prev, [att.uri]: url }));
          }
        })
        .catch(() => { /* fallback placeholder */ });
    }
    return () => {
      cancelled = true;
    };
  }, [attachments, fetchAttachmentBlob]);

  if (!attachments.length) return null;

  return (
    <div className="mobile-msg-att-grid">
      {attachments.map((att, idx) => {
        const url = urls[att.uri] || '';
        const label = att.name || att.uri.replace(/^attachment:\/\//, '').slice(0, 16) || 'image';
        const dims = att.width && att.height ? `${att.width}×${att.height}` : '';
        const size = att.bytes > 0 ? formatAttachmentBytes(att.bytes) : '';
        const meta = [dims, size].filter(Boolean).join(' · ');
        const ratio = att.width && att.height && att.width > 0 && att.height > 0
          ? `${att.width} / ${att.height}`
          : '138 / 92';
        return (
          <button
            key={`${att.id}_${idx}`}
            type="button"
            className="mobile-msg-att-card"
            disabled={!url}
            onClick={() => {
              if (!url) return;
              const gallery: LightboxGalleryItem[] = [];
              let targetIdx = 0;
              for (let k = 0; k < attachments.length; k++) {
                const candidate = attachments[k]!;
                const cUrl = urls[candidate.uri];
                if (cUrl) {
                  if (k === idx) targetIdx = gallery.length;
                  gallery.push({ att: candidate, url: cUrl });
                }
              }
              onPreviewGallery(gallery.length > 0 ? gallery : [{ att, url }], targetIdx);
            }}
          >
            <div className="mobile-msg-att-thumb" style={{ aspectRatio: ratio }}>
              {url ? (
                <img src={url} alt={label} loading="lazy" width={att.width || undefined} height={att.height || undefined} />
              ) : (
                <div className="mobile-msg-att-placeholder">
                  <Icon name="image" className="ico-xs" />
                  <span>加载中…</span>
                </div>
              )}
            </div>
            <div className="mobile-msg-att-info">
              <span className="mobile-msg-att-name">{label}</span>
              {meta && <span className="mobile-msg-att-meta">{meta}</span>}
            </div>
          </button>
        );
      })}
    </div>
  );
}

function MobileDeliveryEvidence({
  view,
  item,
  onOpenArtifact,
}: {
  view: RunView;
  item: ConvItem;
  onOpenArtifact?: (filePath?: string) => void;
}) {
  const senderFiles = useMemo(() => {
    const member = item.from ? view.members[item.from] : undefined;
    if (member && member.touchedFiles.length > 0) {
      return [...new Set(member.touchedFiles.map(f => f.replace(/\\/g, '/')))];
    }
    return [...new Set(Object.values(view.members).flatMap(m => m.touchedFiles.map(f => f.replace(/\\/g, '/'))))];
  }, [view.members, view.seq, item.from]);

  const checkTraces = useMemo(
    () => collectDeliveryChecks(view, item.from, item.seq).slice(-4),
    [view, view.items.length, view.seq, item.from, item.seq],
  );

  if (senderFiles.length === 0 && checkTraces.length === 0) return null;

  const shownFiles = senderFiles.slice(0, 5);
  const extraFileCount = senderFiles.length - shownFiles.length;

  return (
    <div className="mobile-delivery-evidence" aria-label="交付关联产物与验证证据">
      {shownFiles.length > 0 && (
        <div className="delivery-evidence-row">
          {shownFiles.map(file => {
            const name = file.split('/').pop() || file;
            return (
              <button
                key={file}
                type="button"
                className="delivery-file-chip"
                onClick={() => onOpenArtifact?.(file)}
                disabled={!onOpenArtifact}
                title={file}
              >
                <Icon name="file" className="ico-xs" />
                <span>{name}</span>
              </button>
            );
          })}
          {extraFileCount > 0 && (
            <button
              type="button"
              className="delivery-file-chip is-more"
              onClick={() => onOpenArtifact?.()}
              disabled={!onOpenArtifact}
            >
              +{extraFileCount} 个文件
            </button>
          )}
        </div>
      )}

      {checkTraces.length > 0 && (
        <div className="delivery-evidence-row">
          {checkTraces.map(trace => {
            const cmd = (getCachedTestCommand(trace) || trace.toolTarget || 'test').replace(/\s+/g, ' ').trim();
            const shortCmd = cmd.length > 36 ? `${cmd.slice(0, 34)}…` : cmd;
            const passed = trace.exitCode === 0;
            return (
              <span
                key={trace.seq}
                className={`delivery-check-pill ${passed ? 'is-pass' : 'is-fail'}`}
                title={`${cmd} (exit ${trace.exitCode})`}
              >
                <Icon name={passed ? 'check' : 'x'} className="ico-xs" />
                <code>{shortCmd}</code>
                <em>exit {trace.exitCode}</em>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function TraceRow({ view, item }: { view: RunView; item: ConvItem }) {
  const [open, setOpen] = useState(false);
  const content = item.phrase ? renderPhrase(view, item.phrase) : item.text;
  const status = item.status ?? 'done';
  const label = item.kind === 'think' ? '思考' : item.toolName || '工具';
  const preview = (item.toolTarget || content).replace(/\s+/g, ' ').trim();

  return (
    <div className={`trace-item is-${status} ${open ? 'is-open' : ''}`}>
      <button type="button" className="trace-trigger" onClick={() => setOpen(v => !v)} aria-expanded={open}>
        {status === 'running' ? (
          <span className="trace-spinner" aria-hidden="true" />
        ) : (
          <Icon name={item.kind === 'think' ? 'sparkles' : 'terminal'} className="ico-xs" />
        )}
        <span className="trace-actor">{actorLabel(view, item.from)}</span>
        <span className="trace-kind">{label}</span>
        {preview && <span className="trace-preview">{preview}</span>}
        <Icon name={open ? 'down' : 'right'} className="ico-xs trace-chev" />
      </button>
      {open && (
        <div className="trace-detail">
          {content && <pre>{content}</pre>}
          {item.toolArgs && <pre>{item.toolArgs}</pre>}
          {item.toolResult && <pre>{item.toolResult}</pre>}
        </div>
      )}
    </div>
  );
}

function MessageItem({
  view,
  item,
  grouped,
  fetchAttachmentBlob,
  onPreviewGallery,
  onClickMember,
  onQuoteReply,
  onJumpToQuoteSeq,
  onOpenArtifact,
}: {
  view: RunView;
  item: ConvItem;
  grouped: boolean;
  fetchAttachmentBlob?: (idOrUri: string, signal?: AbortSignal) => Promise<Blob>;
  onPreviewGallery: (items: LightboxGalleryItem[], startIndex: number) => void;
  onClickMember: (room: ChatRoomId) => void;
  onQuoteReply?: (quote: ReplyQuoteRef) => void;
  onJumpToQuoteSeq?: (seq: number) => void;
  onOpenArtifact?: (filePath?: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const isUser = item.kind === 'user';
  const rId = rootId(view);
  const rawText = (item.phrase ? renderPhrase(view, item.phrase) : item.text).trim();
  const parsedQuote = useMemo(() => parseLeadingReplyQuote(rawText), [rawText]);
  const bodyText = parsedQuote.body.trim();
  const isLong = bodyText.length > 600 || bodyText.split('\n').length > 14;
  const senderMember = item.from ? view.members[item.from] : undefined;
  const senderVisual = !isUser ? resolveMemberVisual(view, senderMember, item.from === rId) : null;
  const senderRoom = !isUser ? (memberToRoomId(item.from, rId) as ChatRoomId | undefined) : undefined;
  const recipientRoom = item.to && item.to !== 'user' ? (memberToRoomId(item.to, rId) as ChatRoomId | undefined) : undefined;
  const badge = BADGE_LABEL[item.kind];

  if (item.kind === 'sys') {
    return (
      <div className="sys-pill-row">
        {rawText || '系统更新'}
      </div>
    );
  }

  async function copyText() {
    const textToCopy = bodyText || rawText;
    if (!textToCopy) return;
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      /* ignore clipboard error */
    }
  }

  function handleQuote() {
    if (!onQuoteReply) return;
    const senderName = isUser ? actorLabel(view, 'user') : actorLabel(view, item.from);
    const excerpt = (bodyText || (item.attachments?.length ? '[图片]' : '')).replace(/\s+/g, ' ').trim().slice(0, 100);
    onQuoteReply({
      seq: item.seq,
      senderId: isUser ? 'user' : item.from,
      senderName,
      senderColor: senderVisual?.color,
      excerpt,
    });
  }

  return (
    <article
      data-msg-seq={item.seq}
      className={`msg-row is-${isUser ? 'user' : 'agent'} kind-${item.kind} ${grouped ? 'is-grouped' : ''}`}
    >
      {!isUser && (
        <div className="msg-av-col">
          {!grouped && (
            senderRoom ? (
              <button type="button" className="msg-av-btn" onClick={() => onClickMember(senderRoom)} aria-label={`进入 ${actorLabel(view, item.from)} 聊天`}>
                <Avatar
                  kind={item.kind === 'err' ? 'err' : 'member'}
                  face={senderVisual?.face}
                  cls={senderVisual?.cls}
                  dim={senderVisual?.dimmed}
                  size="sm"
                />
              </button>
            ) : (
              <Avatar
                kind={item.kind === 'err' ? 'err' : 'member'}
                face={senderVisual?.face}
                cls={senderVisual?.cls}
                dim={senderVisual?.dimmed}
                size="sm"
              />
            )
          )}
        </div>
      )}

      <div className="msg-col">
        {!grouped && (
          <div className="msg-meta">
            {!isUser && (
              <span className="msg-name" style={{ color: senderVisual?.color }}>
                {actorLabel(view, item.from)}
              </span>
            )}
            {item.to && item.to !== 'user' && (
              <span className="msg-to">
                <span className="msg-arrow">→</span>
                {recipientRoom ? (
                  <button type="button" className="msg-to-btn" onClick={() => onClickMember(recipientRoom)}>
                    {actorLabel(view, item.to)}
                  </button>
                ) : (
                  <span>{actorLabel(view, item.to)}</span>
                )}
              </span>
            )}
            {badge && <span className={`msg-badge kind-${item.kind}`}>{badge}</span>}
            <time className="msg-time">{clock.format(item.at)}</time>
          </div>
        )}

        <div className={`msg-bubble ${isLong && !expanded ? 'is-clamped' : ''}`}>
          {parsedQuote.quote && (
            <button
              type="button"
              className="mobile-msg-quote-card"
              onClick={() => {
                if (parsedQuote.quote?.seq !== undefined && onJumpToQuoteSeq) {
                  onJumpToQuoteSeq(parsedQuote.quote.seq);
                }
              }}
              disabled={parsedQuote.quote.seq === undefined || !onJumpToQuoteSeq}
            >
              <strong>@{parsedQuote.quote.senderName}</strong>
              <span>{parsedQuote.quote.excerpt}</span>
            </button>
          )}
          <div className="msg-bubble-content">
            {bodyText ? (isUser ? <div className="msg-plain">{bodyText}</div> : <MarkdownText text={bodyText} />) : null}
            {item.attachments && item.attachments.length > 0 && (
              <MobileAttachmentCards
                attachments={item.attachments}
                fetchAttachmentBlob={fetchAttachmentBlob}
                onPreviewGallery={onPreviewGallery}
              />
            )}
          </div>

          {item.kind === 'deliver' && (
            <MobileDeliveryEvidence view={view} item={item} onOpenArtifact={onOpenArtifact} />
          )}

          <div className="msg-bubble-foot">
            {isLong && (
              <button type="button" className="bubble-mini-btn" onClick={() => setExpanded(v => !v)}>
                {expanded ? '收起' : '展开全文'}
              </button>
            )}
            {onQuoteReply && (bodyText || (item.attachments?.length ?? 0) > 0) && (
              <button type="button" className="bubble-mini-btn" onClick={handleQuote} aria-label="引用回复此消息">
                <Icon name="reply" className="ico-xs" />
                <span>引用</span>
              </button>
            )}
            {(bodyText || rawText) && (
              <button type="button" className="bubble-mini-btn" onClick={() => void copyText()} aria-label="复制消息">
                <Icon name={copied ? 'check' : 'copy'} className="ico-xs" />
              </button>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}

export interface ChatFeedProps {
  view: RunView;
  entries: FeedEntry[];
  limit: number;
  query: string;
  draftKey: string;
  expandedGroups: Record<string, boolean>;
  atBottom: boolean;
  unreadBelowCount?: number;
  pendingAlertLabel?: string;
  feedRef: RefObject<HTMLDivElement | null>;
  fetchAttachmentBlob?: (idOrUri: string, signal?: AbortSignal) => Promise<Blob>;
  onScroll: () => void;
  onUserDetach?: () => void;
  onLoadOlder: () => void;
  onToggleGroup: (groupKey: string, nextOpen: boolean) => void;
  onSwitchRoom: (room: ChatRoomId) => void;
  onScrollToBottom: () => void;
  onQuoteReply?: (quote: ReplyQuoteRef) => void;
  onOpenArtifact?: (filePath?: string) => void;
}

export function ChatFeed({
  view,
  entries,
  limit,
  query,
  draftKey,
  expandedGroups,
  atBottom,
  unreadBelowCount = 0,
  pendingAlertLabel,
  feedRef,
  fetchAttachmentBlob,
  onScroll,
  onUserDetach,
  onLoadOlder,
  onToggleGroup,
  onSwitchRoom,
  onScrollToBottom,
  onQuoteReply,
  onOpenArtifact,
}: ChatFeedProps) {
  const [lightbox, setLightbox] = useState<{ items: LightboxGalleryItem[]; index: number; zoom: number } | null>(null);
  const pinchDistRef = useRef<number | null>(null);
  const lastTapAtRef = useRef<number>(0);
  const closeLightboxRef = useRef<HTMLButtonElement>(null);
  const lightboxOpen = lightbox !== null;

  useEffect(() => {
    if (!lightboxOpen) return;
    const previous = document.activeElement as HTMLElement | null;
    // Move focus out of the composer so its virtual keyboard cannot cover the preview.
    closeLightboxRef.current?.focus({ preventScroll: true });
    const onBack = (e: Event) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      setLightbox(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onBack(e); };
    window.addEventListener('android-back', onBack, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('android-back', onBack, true);
      window.removeEventListener('keydown', onKey, true);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [lightboxOpen]);

  function handleJumpToQuoteSeq(targetSeq: number) {
    const el = feedRef.current?.querySelector(`[data-msg-seq="${targetSeq}"]`) as HTMLElement | null;
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('is-quote-flash');
      setTimeout(() => el.classList.remove('is-quote-flash'), 1200);
    }
  }

  const visible = entries.slice(-limit);
  const renderedRows: ReactNode[] = [];
  const isCompletedTrace = (entry: FeedEntry | undefined) =>
    entry?.kind === 'item' && (entry.item.kind === 'act' || entry.item.kind === 'think') && entry.item.status === 'done';

  let prevMsg: ConvItem | null = null;
  for (let i = 0; i < visible.length; i++) {
    const entry = visible[i]!;
    if (!query.trim() && isCompletedTrace(entry)) {
      let end = i;
      while (end + 1 < visible.length && isCompletedTrace(visible[end + 1])) end++;
      if (end > i && entry.kind === 'item') {
        const batch = visible.slice(i, end + 1).flatMap(row => (row.kind === 'item' ? [row.item] : []));
        const groupKey = `${draftKey}:grp:${entry.item.seq}`;
        const isOpen = Boolean(expandedGroups[groupKey]);
        const actorNames = [...new Set(batch.map(it => actorLabel(view, it.from)))].join('、');
        renderedRows.push(
          <div key={groupKey} className={`trace-group ${isOpen ? 'is-open' : ''}`}>
            <button
              type="button"
              className="trace-group-toggle"
              onClick={() => onToggleGroup(groupKey, !isOpen)}
              aria-expanded={isOpen}
            >
              <Icon name="terminal" className="ico-xs" />
              <span>已完成 {batch.length} 项执行记录 · {actorNames}</span>
              <Icon name={isOpen ? 'down' : 'right'} className="ico-xs trace-chev" />
            </button>
            {isOpen && (
              <div className="trace-group-body">
                {batch.map(it => <TraceRow key={it.seq} view={view} item={it} />)}
              </div>
            )}
          </div>,
        );
        prevMsg = null;
        i = end;
        continue;
      }
    }

    if (entry.kind === 'team_join') {
      renderedRows.push(
        <div key={entry.key} className="sys-pill-row">
          {entry.memberIds.map(id => actorLabel(view, id)).join('、')} 加入团队
        </div>,
      );
      prevMsg = null;
      continue;
    }

    const item = entry.item;
    if (item.kind === 'act' || item.kind === 'think') {
      renderedRows.push(<TraceRow key={item.seq} view={view} item={item} />);
      prevMsg = null;
      continue;
    }

    const grouped = Boolean(
      prevMsg
      && item.kind !== 'sys'
      && prevMsg.kind === item.kind
      && prevMsg.from === item.from
      && prevMsg.to === item.to
      && item.at - prevMsg.at < 120_000,
    );
    renderedRows.push(
      <MessageItem
        key={item.seq}
        view={view}
        item={item}
        grouped={grouped}
        fetchAttachmentBlob={fetchAttachmentBlob}
        onPreviewGallery={(items, startIndex) => setLightbox({ items, index: startIndex, zoom: 1 })}
        onClickMember={onSwitchRoom}
        onQuoteReply={onQuoteReply}
        onJumpToQuoteSeq={handleJumpToQuoteSeq}
        onOpenArtifact={onOpenArtifact}
      />,
    );
    prevMsg = item.kind === 'sys' ? null : item;
  }

  const currentLb = lightbox ? lightbox.items[lightbox.index] : undefined;

  return (
    <div className="chat-feed-wrap">
      <div
        ref={feedRef}
        className="chat-feed"
        aria-live="polite"
        onScroll={onScroll}
        onTouchStart={onUserDetach}
        onWheel={e => {
          if (e.deltaY < 0) onUserDetach?.();
        }}
      >
        {entries.length > limit && (
          <button type="button" className="load-older-btn" onClick={onLoadOlder}>
            加载更早消息（还有 {entries.length - limit} 条）
          </button>
        )}

        {entries.length === 0 ? (
          <div className="chat-empty">
            <p>
              {query
                ? '没有找到匹配的消息'
                : !view.runId || view.status === 'idle'
                  ? '在下方输入任务目标（支持上传手机相册图片），电脑端的 AI 团队会立即开始协作。'
                  : '暂无消息记录'}
            </p>
          </div>
        ) : (
          renderedRows
        )}
      </div>

      {!atBottom && entries.length > 0 && (
        <div className="chat-float-stack">
          {pendingAlertLabel && (
            <button
              type="button"
              className="scroll-alert-pill"
              onClick={onScrollToBottom}
            >
              <span>{pendingAlertLabel}</span>
              <Icon name="down" className="ico-xs" />
            </button>
          )}
          <button
            type="button"
            className={`scroll-down-fab ${unreadBelowCount > 0 ? 'has-unread' : ''}`}
            onClick={onScrollToBottom}
            aria-label={unreadBelowCount > 0 ? `回到底部（${unreadBelowCount} 条新消息）` : '回到底部'}
          >
            <Icon name="down" className="ico-xs" />
            {unreadBelowCount > 0 && (
              <span>{unreadBelowCount > 99 ? '99+' : unreadBelowCount} 条新消息</span>
            )}
          </button>
        </div>
      )}

      {lightbox && currentLb && createPortal(
        <div
          className="mobile-att-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={currentLb.att.name || '图片预览'}
          onClick={event => { event.stopPropagation(); setLightbox(null); }}
        >
          <div className="mobile-att-lightbox-head" onClick={e => e.stopPropagation()}>
            <div className="mobile-att-lightbox-title">
              <strong>
                {lightbox.items.length > 1 ? `[${lightbox.index + 1}/${lightbox.items.length}] ` : ''}
                {currentLb.att.name || currentLb.att.uri}
              </strong>
              <span>
                {[
                  currentLb.att.width && currentLb.att.height ? `${currentLb.att.width}×${currentLb.att.height}` : '',
                  currentLb.att.bytes > 0 ? formatAttachmentBytes(currentLb.att.bytes) : '',
                ].filter(Boolean).join(' · ')}
              </span>
            </div>
            <div className="mobile-att-lightbox-tools">
              <button
                type="button"
                className="mobile-att-lightbox-tool"
                aria-label={lightbox.zoom > 1 ? '还原 1x 缩放' : '放大 2x'}
                onClick={() => setLightbox(prev => (prev ? { ...prev, zoom: prev.zoom > 1 ? 1 : 2 } : null))}
              >
                <Icon name={lightbox.zoom > 1 ? 'zoomOut' : 'zoomIn'} className="ico-xs" />
                <span>{lightbox.zoom}x</span>
              </button>
              <button
                type="button"
                ref={closeLightboxRef}
                className="mobile-att-lightbox-close"
                aria-label="关闭预览"
                onClick={() => setLightbox(null)}
              >
                <Icon name="x" className="ico-xs" />
              </button>
            </div>
          </div>

          <div
            className={`mobile-att-lightbox-body ${lightbox.zoom > 1 ? 'is-zoomed' : ''}`}
            onClick={e => {
              if (e.target === e.currentTarget && lightbox.zoom === 1) {
                setLightbox(null);
              }
            }}
            onTouchStart={e => {
              if (e.touches.length === 2) {
                const dx = e.touches[0]!.clientX - e.touches[1]!.clientX;
                const dy = e.touches[0]!.clientY - e.touches[1]!.clientY;
                pinchDistRef.current = Math.hypot(dx, dy);
              }
            }}
            onTouchMove={e => {
              if (e.touches.length === 2 && pinchDistRef.current) {
                const dx = e.touches[0]!.clientX - e.touches[1]!.clientX;
                const dy = e.touches[0]!.clientY - e.touches[1]!.clientY;
                const nextDist = Math.hypot(dx, dy);
                const ratio = nextDist / pinchDistRef.current;
                setLightbox(prev => {
                  if (!prev) return null;
                  const nextZoom = Math.min(3, Math.max(1, Math.round(prev.zoom * ratio * 10) / 10));
                  return { ...prev, zoom: nextZoom };
                });
                pinchDistRef.current = nextDist;
              }
            }}
            onTouchEnd={() => {
              pinchDistRef.current = null;
            }}
          >
            {lightbox.items.length > 1 && (
              <button
                type="button"
                className="mobile-att-nav is-prev"
                aria-label="上一张图片"
                disabled={lightbox.index <= 0}
                onClick={e => {
                  e.stopPropagation();
                  setLightbox(prev => (prev && prev.index > 0 ? { ...prev, index: prev.index - 1, zoom: 1 } : prev));
                }}
              >
                <Icon name="back" className="ico" />
              </button>
            )}

            <img
              src={currentLb.url}
              alt={currentLb.att.name || currentLb.att.uri}
              style={lightbox.zoom > 1 ? { width: `${lightbox.zoom * 94}vw`, maxWidth: 'none', maxHeight: 'none' } : undefined}
              onClick={e => {
                e.stopPropagation();
                const now = Date.now();
                if (now - lastTapAtRef.current < 300) {
                  setLightbox(prev => (prev ? { ...prev, zoom: prev.zoom > 1 ? 1 : 2 } : null));
                  lastTapAtRef.current = 0;
                } else {
                  lastTapAtRef.current = now;
                }
              }}
              onDoubleClick={e => {
                e.stopPropagation();
                setLightbox(prev => (prev ? { ...prev, zoom: prev.zoom > 1 ? 1 : 2 } : null));
              }}
            />

            {lightbox.items.length > 1 && (
              <button
                type="button"
                className="mobile-att-nav is-next"
                aria-label="下一张图片"
                disabled={lightbox.index >= lightbox.items.length - 1}
                onClick={e => {
                  e.stopPropagation();
                  setLightbox(prev => (
                    prev && prev.index < prev.items.length - 1
                      ? { ...prev, index: prev.index + 1, zoom: 1 }
                      : prev
                  ));
                }}
              >
                <Icon name="right" className="ico" />
              </button>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
