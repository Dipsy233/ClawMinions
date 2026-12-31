import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { sameAttachments, type AttachmentView } from '@claw-view';
import type { MemberIdentity } from '@claw-web/lib/mentions';
import { parseLeadingReplyQuote } from '@claw-web/lib/chatModel';
import type { AttachmentRouting } from '../../ui/attachmentPreview';
import { DesktopAttachmentCards } from '../../ui/AttachmentCards';
import { Avatar } from '@claw-web/components/Avatar';
import { Icon } from '@claw-web/components/Icons';
import { useEntryExpansion } from './FeedEntry';
import { MarkdownText } from '@claw-web/components/MarkdownText';
import { IdentityTag } from '@claw-web/components/Mentions';
import { findIdentityById, findIdentityByName, makeIdentity } from '@claw-web/lib/mentions';

export type BubbleGroupPos = 'single' | 'first' | 'middle' | 'last';

export interface BubbleRecipient {
  id?: string;
  name: string;
  color?: string;
  identity?: MemberIdentity;
  onClick?: () => void;
}

// Recipient presence can change while the message itself stays frozen.
export const RecipientActivity = React.createContext<ReadonlyMap<string, string>>(new Map());
const RecipientTag = React.memo(IdentityTag);

function RecipientChip({ recipient, identity }: { recipient: BubbleRecipient; identity: MemberIdentity }) {
  const activity = React.useContext(RecipientActivity).get(identity.id);
  const title = [
    activity && `${recipient.name} · 当前状态：${activity}`,
    recipient.onClick && `进入 ${recipient.name} 私聊`,
  ].filter(Boolean).join('\n');
  return <RecipientTag identity={identity} className="chat-msg-recipient" onClick={recipient.onClick} title={title || undefined} />;
}

export interface ChatBubbleProps {
  /** 'user' aligns right; 'agent' aligns left */
  role: 'user' | 'agent';
  senderName: string;
  senderColor?: string;
  avatarFace?: string;
  avatarCls?: string;
  avatarDim?: boolean;
  /** Recipients rendered as avatar + colored identity chips after the route arrow (multiple for group sends) */
  recipients?: BubbleRecipient[];
  /** Identity directory used to resolve `@mention` tokens, recipients and quote authors */
  mentions?: MemberIdentity[];
  time: string;
  /** Visual variant for special agent bubbles */
  variant?: 'default' | 'warn' | 'err' | 'peer' | 'private';
  badge?: string;
  /** Raw text used for Markdown rendering (when children not passed) and Copy action */
  text: string;
  /** Optional attachments carried as lazy metadata refs */
  attachments?: AttachmentView[];
  /** Routing context for resolving attachment thumbnails in multi-workspace sessions */
  attachmentRouting?: AttachmentRouting;
  /** Optional custom content (e.g. text + inline action button); if omitted, renders trimmed MarkdownText */
  children?: React.ReactNode;
  /** Play a short entry animation on mount */
  animatePop?: boolean;
  /** Compact style inside dense lists */
  compact?: boolean;
  /** Consecutive bubble from same sender/recipient: collapses duplicate avatar & header */
  grouped?: boolean;
  /** Position inside a consecutive bubble group for stacked corner radii */
  groupPos?: BubbleGroupPos;
  /** Render live streaming draft appearance */
  streamingDraft?: boolean;
  /** Whether the peer-pair spotlight filter is active for this sender -> recipient pair */
  pairSpotlightActive?: boolean;
  /** Click avatar or sender name to jump to sender's DM */
  onClickSender?: () => void;
  /** Click `→` route capsule in team chat to toggle pair spotlight filter */
  onTogglePairFilter?: () => void;
  /** Address an ordinary reply to this sender, without a quote. */
  onReplySender?: () => void;
  /** Quote reply to this specific message */
  onQuoteReply?: () => void;
  onForwardAttachments?: () => void;
  /** Click leading reply quote card to jump to quoted sequence */
  onJumpToQuote?: (seq?: number) => void;
  /** Optional quick retry action rendered inside the action bar (e.g. on failed member error bubbles) */
  onRetrySender?: () => void;
}

const DEFAULT_CLAMP_HEIGHT = 196;
const OVERFLOW_HYSTERESIS = 34;

function shouldRenderUserMarkdown(bodyText: string): boolean {
  if (!bodyText) return false;
  if (bodyText.includes('```') || /`[^`\n]+`/.test(bodyText) || /\*\*[^*\n]+\*\*/.test(bodyText)) return true;
  return /(?:^|\n)\s*(?:>\s|[-*•]\s+|\d+\.\s+|#{1,3}\s+)/.test(bodyText);
}

interface CopyButtonProps {
  content: string;
  label: string;
  iconOnly?: boolean;
}

export function MessageCopyButton({ content, label, iconOnly }: CopyButtonProps) {
  const [feedback, setFeedback] = useState<'已复制' | '复制失败' | null>(null);

  useEffect(() => {
    if (!feedback) return;
    const id = window.setTimeout(() => setFeedback(null), 1500);
    return () => window.clearTimeout(id);
  }, [feedback]);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(content);
      setFeedback('已复制');
    } catch {
      setFeedback('复制失败');
    }
  }

  return (
    <button
      type="button"
      className={iconOnly ? 'chat-bubble-act' : 'trace-foot-btn'}
      onClick={handleCopy}
      title={feedback ?? label}
      aria-label={feedback ?? label}
      aria-live="polite"
    >
      <Icon name={feedback === '已复制' ? 'check' : feedback ? 'x' : 'copy'} />
      {!iconOnly && (feedback ?? label)}
    </button>
  );
}

interface ActorNameProps {
  name: string;
  color?: string;
  onClick?: () => void;
}

function ActorName({ name, color, onClick }: ActorNameProps) {
  return onClick ? (
    <button type="button" className="chat-msg-name" style={{ '--sender-color': color } as React.CSSProperties} onClick={onClick} title={`进入 ${name} 私聊`}>
      {name}
    </button>
  ) : (
    <span className="chat-msg-name" style={{ '--sender-color': color } as React.CSSProperties}>{name}</span>
  );
}

const ChatBubbleImpl = function ChatBubble({
  role,
  senderName,
  senderColor,
  avatarFace,
  avatarCls,
  avatarDim = false,
  recipients,
  mentions,
  time,
  variant = 'default',
  badge,
  text,
  attachments,
  attachmentRouting,
  children,
  animatePop = false,
  compact = false,
  grouped = false,
  groupPos = 'single',
  streamingDraft = false,
  pairSpotlightActive = false,
  onClickSender,
  onTogglePairFilter,
  onReplySender,
  onQuoteReply,
  onForwardAttachments,
  onJumpToQuote,
  onRetrySender,
}: ChatBubbleProps) {
  const isUser = role === 'user';
  const cleanedText = text.trim();
  const parsedQuote = useMemo(() => parseLeadingReplyQuote(cleanedText), [cleanedText]);
  const quote = parsedQuote.quote;
  const quoteAction = attachments?.length ? '引用文字' : `引用回复 ${isUser ? '这条消息' : `@${senderName}`}`;
  const bodyText = parsedQuote.body.trim();
  const userRich = isUser && shouldRenderUserMarkdown(bodyText);

  // Leave room for one row of previews alongside a short message.
  const clampHeight = attachments?.length ? DEFAULT_CLAMP_HEIGHT * 2 : DEFAULT_CLAMP_HEIGHT;
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [overflows, setOverflows] = useState(false);
  const [internalExpanded, setInternalExpanded] = useState(false);
  const entryExpansion = useEntryExpansion();
  const expanded = entryExpansion?.open ?? internalExpanded;
  const setExpanded = (value: boolean) => {
    if (entryExpansion) {
      if (value !== expanded) entryExpansion.toggle();
    } else {
      setInternalExpanded(value);
    }
  };

  useLayoutEffect(() => {
    const el = contentRef.current!;
    const measure = () => setOverflows(el.scrollHeight > clampHeight + OVERFLOW_HYSTERESIS);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [cleanedText, children, clampHeight]);

  const isClamped = overflows && !expanded && !streamingDraft;
  const handleBubbleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!overflows || streamingDraft || window.getSelection()?.toString()) return;
    const target = event.target as HTMLElement;
    if (target.closest('button, a, input, textarea')) return;
    if (isClamped || !target.closest('pre, code')) setExpanded(isClamped);
  };

  const recipientList = recipients ?? [];
  const singleRecipient = recipientList.length === 1 ? recipientList[0] : undefined;
  const quoteIdentity = quote
    ? findIdentityById(mentions, quote.senderName) ?? findIdentityByName(mentions, quote.senderName)
    : undefined;
  const quoteLabel = quoteIdentity?.label ?? quote?.senderName;
  const quoteAuthor = quote ? (
    quoteIdentity ? (
      <IdentityTag
        identity={quoteIdentity}
        showAt
        className="reply-quote-chip"
        title={`@${quoteLabel}`}
      />
    ) : (
      <span className="reply-quote-author">@{quote.senderName}</span>
    )
  ) : null;

  const avatar = isUser
    ? <Avatar kind="you" />
    : variant === 'err'
      ? <Avatar kind="err" />
      : <Avatar face={avatarFace} cls={avatarCls} dim={avatarDim} />;
  const timestamp = <time className="chat-msg-time">{time}</time>;
  const variantCls = variant === 'default' ? '' : variant;
  const groupPosCls =
    groupPos === 'first'
      ? 'is-group-first is-group-start'
      : groupPos === 'middle'
        ? 'is-group-mid'
        : groupPos === 'last'
          ? 'is-group-last is-group-end'
          : '';

  return (
    <div
      className={`chat-msg is-${role} ${variantCls} ${compact ? 'is-compact' : ''} ${grouped ? 'is-grouped' : ''} ${groupPosCls} ${animatePop ? 'is-pop' : ''}`}
    >
      <div className="chat-msg-av">
        {grouped ? timestamp : onClickSender && !isUser ? (
          <button
            type="button"
            className="chat-av-btn"
            onClick={onClickSender}
            title={`进入 ${senderName} 私聊`}
            aria-label={`进入 ${senderName} 私聊`}
          >
            {avatar}
          </button>
        ) : avatar}
      </div>

      <div className="chat-msg-col">
        {!grouped && (
          <div className="chat-msg-meta">
            <ActorName name={senderName} color={senderColor} onClick={!isUser ? onClickSender : undefined} />
            {recipientList.length > 0 && (
              <span className={`chat-msg-to ${pairSpotlightActive ? 'is-spotlight' : ''} ${recipientList.length > 1 ? 'is-multi' : ''}`}>
                {onTogglePairFilter && singleRecipient ? (
                  <button
                    type="button"
                    className={`chat-msg-route-btn ${pairSpotlightActive ? 'on' : ''}`}
                    onClick={onTogglePairFilter}
                    title={pairSpotlightActive ? `取消聚焦 ${senderName} ↔ ${singleRecipient.name}` : `聚光灯：只看 ${senderName} ↔ ${singleRecipient.name} 往来对话`}
                    aria-label={pairSpotlightActive ? `取消聚焦 ${senderName} 与 ${singleRecipient.name} 对话` : `聚焦 ${senderName} 与 ${singleRecipient.name} 对话`}
                    aria-pressed={pairSpotlightActive}
                  >
                    <span className="chat-msg-arrow">→</span>
                  </button>
                ) : (
                  <span className="chat-msg-arrow">→</span>
                )}
                <span className="chat-msg-recipients">
                  {recipientList.map((recipient, index) => {
                    const identity = recipient.identity
                      ?? findIdentityById(mentions, recipient.id)
                      ?? findIdentityByName(mentions, recipient.name)
                      ?? makeIdentity(recipient.id ?? recipient.name, recipient.name, recipient.color);
                    return (
                      <RecipientChip
                        key={recipient.id ?? `${recipient.name}_${index}`}
                        identity={identity}
                        recipient={recipient}
                      />
                    );
                  })}
                </span>
              </span>
            )}
            {badge && <span className="chat-msg-badge">{badge}</span>}
            {timestamp}
          </div>
        )}

        <div className="chat-msg-body">
          <div
            className={`chat-bubble ${isClamped ? 'is-clamped' : ''} ${streamingDraft ? 'is-streaming-draft' : ''}`}
            onClick={handleBubbleClick}
            title={isClamped ? '点击展开完整消息' : undefined}
          >
            <div
              ref={contentRef}
              className="chat-bubble-content"
              style={isClamped ? { maxHeight: `${clampHeight}px` } : undefined}
              onFocus={isClamped ? event => {
                // Keyboard focus should reveal clipped controls. Expanding on pointer
                // down can move a thumbnail out from under the pending click.
                if (!event.target.matches(':focus-visible')) return;
                const box = event.currentTarget;
                const visibleEnd = box.getBoundingClientRect().bottom - OVERFLOW_HYSTERESIS;
                if (box.scrollTop || event.target.getBoundingClientRect().bottom > visibleEnd) setExpanded(true);
              } : undefined}
            >
              {quote && !children && (
                onJumpToQuote && quote.seq !== undefined ? (
                  <button
                    type="button"
                    className="chat-reply-quote is-clickable"
                    onClick={(e) => {
                      e.stopPropagation();
                      onJumpToQuote(quote.seq);
                    }}
                    title={`点击回跳到 @${quoteLabel} 的原消息`}
                    aria-label={`跳转到 @${quoteLabel} 的被引用消息`}
                  >
                    {quoteAuthor}
                    <span className="reply-quote-text">{quote.excerpt}</span>
                  </button>
                ) : (
                  <div className="chat-reply-quote">
                    {quoteAuthor}
                    <span className="reply-quote-text">{quote.excerpt}</span>
                  </div>
                )
              )}
              {children ?? (bodyText ? <MarkdownText text={bodyText} streaming={streamingDraft} mentions={mentions} /> : null)}
              {streamingDraft && <span className="trace-cursor" aria-hidden="true" />}
              {attachments && attachments.length > 0 && (
                <DesktopAttachmentCards attachments={attachments} routing={attachmentRouting} />
              )}
            </div>
            {overflows && !streamingDraft && (
              <button
                type="button"
                className={`chat-bubble-corner-hint ${expanded ? 'is-expanded' : ''}`}
                onClick={() => setExpanded(!expanded)}
                aria-expanded={expanded}
                aria-label={expanded ? '收起' : '展开全文'}
                title={expanded ? '收起' : '展开全文'}
              >
                <Icon name={expanded ? 'up' : 'down'} className="ico-xs" />
              </button>
            )}
          </div>

          {!streamingDraft && (
            <div className="chat-bubble-actions">
              {onRetrySender && !isUser && (
                <button
                  type="button"
                  className="chat-bubble-act"
                  onClick={onRetrySender}
                  title={`原地重试 ${senderName}（不插入新消息）`}
                  aria-label={`原地重试 ${senderName}`}
                >
                  <Icon name="refresh" />
                </button>
              )}
              {onReplySender && !isUser && (
                <button
                  type="button"
                  className="chat-bubble-act"
                  onClick={onReplySender}
                  title={`回复 @${senderName}（不带引用）`}
                  aria-label={`回复 @${senderName}`}
                >
                  <Icon name="reply" />
                </button>
              )}
              {onQuoteReply && (
                <button
                  type="button"
                  className="chat-bubble-act"
                  onClick={onQuoteReply}
                  title={attachments?.length ? '引用文字和附件名，不附带文件' : quoteAction}
                  aria-label={quoteAction}
                >
                  <Icon name="chat" />
                </button>
              )}
              {onForwardAttachments && (
                <button
                  type="button"
                  className="chat-bubble-act"
                  onClick={onForwardAttachments}
                  title="转发附件：仅添加到当前草稿"
                  aria-label="转发附件"
                >
                  <Icon name="reply" className="forward-icon" />
                </button>
              )}
              {onClickSender && !isUser && (
                <button
                  type="button"
                  className="chat-bubble-act"
                  onClick={onClickSender}
                  title={`查看 ${senderName} 记录`}
                  aria-label={`查看 ${senderName} 记录`}
                >
                  <Icon name="history" />
                </button>
              )}
              {cleanedText && <MessageCopyButton content={bodyText || cleanedText} label="复制消息内容" iconOnly />}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

function sameRecipientList(prev: BubbleRecipient[] | undefined, next: BubbleRecipient[] | undefined): boolean {
  if (prev === next) return true;
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.color !== b.color ||
      a.identity !== b.identity ||
      Boolean(a.onClick) !== Boolean(b.onClick)
    ) return false;
  }
  return true;
}

export const ChatBubble = React.memo(ChatBubbleImpl, (prev, next) => (
  prev.role === next.role &&
  prev.senderName === next.senderName &&
  prev.senderColor === next.senderColor &&
  prev.avatarFace === next.avatarFace &&
  prev.avatarCls === next.avatarCls &&
  prev.avatarDim === next.avatarDim &&
  sameRecipientList(prev.recipients, next.recipients) &&
  prev.mentions === next.mentions &&
  prev.time === next.time &&
  prev.variant === next.variant &&
  prev.badge === next.badge &&
  prev.text === next.text &&
  sameAttachments(prev.attachments, next.attachments) &&
  prev.attachmentRouting?.workspaceKey === next.attachmentRouting?.workspaceKey &&
  prev.attachmentRouting?.workspacePath === next.attachmentRouting?.workspacePath &&
  prev.attachmentRouting?.sessionKey === next.attachmentRouting?.sessionKey &&
  prev.compact === next.compact &&
  prev.grouped === next.grouped &&
  prev.groupPos === next.groupPos &&
  prev.streamingDraft === next.streamingDraft &&
  prev.pairSpotlightActive === next.pairSpotlightActive &&
  prev.animatePop === next.animatePop &&
  prev.children === next.children &&
  Boolean(prev.onClickSender) === Boolean(next.onClickSender) &&
  Boolean(prev.onTogglePairFilter) === Boolean(next.onTogglePairFilter) &&
  Boolean(prev.onReplySender) === Boolean(next.onReplySender) &&
  Boolean(prev.onQuoteReply) === Boolean(next.onQuoteReply) &&
  Boolean(prev.onForwardAttachments) === Boolean(next.onForwardAttachments) &&
  Boolean(prev.onJumpToQuote) === Boolean(next.onJumpToQuote) &&
  Boolean(prev.onRetrySender) === Boolean(next.onRetrySender)
));
