import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Avatar } from './Avatar';
import { Icon } from './Icons';
import { MarkdownText } from './MarkdownText';

export interface ChatBubbleProps {
  /** 'user' aligns right; 'agent' aligns left */
  role: 'user' | 'agent';
  senderName: string;
  senderColor?: string;
  avatarFace?: string;
  avatarCls?: string;
  avatarDim?: boolean;
  /** Optional recipient display info (rendered with its own member color) */
  recipientName?: string;
  recipientColor?: string;
  time: string;
  /** Visual variant for special agent bubbles */
  variant?: 'default' | 'ask' | 'deliver' | 'notify' | 'warn' | 'err' | 'peer';
  badge?: string;
  /** Raw text used for Markdown rendering (when children not passed) and Copy action */
  text: string;
  /** Optional custom content (e.g. text + inline action button); if omitted, renders trimmed MarkdownText */
  children?: React.ReactNode;
  /** Play spring pop-in animation on mount */
  animatePop?: boolean;
  /** Compact style inside dense lists */
  compact?: boolean;
  /** Consecutive bubble from same sender/recipient: collapses duplicate avatar & header */
  grouped?: boolean;
  /** Click avatar or sender name to jump to sender's DM */
  onClickSender?: () => void;
  /** Click recipient name to jump to recipient's DM */
  onClickRecipient?: () => void;
  /** Quick @mention sender in group chat composer */
  onMentionSender?: () => void;
}

const DEFAULT_CLAMP_HEIGHT = 196;
const DELIVER_CLAMP_HEIGHT = 252;
const OVERFLOW_HYSTERESIS = 34;

function trimEdgeBlankLines(raw: string): string {
  return raw.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, '').trim();
}

export function ChatBubble({
  role,
  senderName,
  senderColor,
  avatarFace,
  avatarCls,
  avatarDim = false,
  recipientName,
  recipientColor,
  time,
  variant = 'default',
  badge,
  text,
  children,
  animatePop = false,
  compact = false,
  grouped = false,
  onClickSender,
  onClickRecipient,
  onMentionSender,
}: ChatBubbleProps) {
  const isUser = role === 'user';
  const cleanedText = trimEdgeBlankLines(text);
  const clampHeight = variant === 'deliver' ? DELIVER_CLAMP_HEIGHT : DEFAULT_CLAMP_HEIGHT;

  const contentRef = useRef<HTMLDivElement | null>(null);
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [popping, setPopping] = useState(animatePop);

  useEffect(() => {
    if (!popping) return;
    const id = window.setTimeout(() => setPopping(false), 360);
    return () => window.clearTimeout(id);
  }, [popping]);

  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el) return;

    const measure = () => {
      const fullHeight = el.scrollHeight;
      setOverflows(fullHeight > clampHeight + OVERFLOW_HYSTERESIS);
    };

    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [cleanedText, children, clampHeight]);

  const isClamped = overflows && !expanded;

  const handleBubbleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!overflows) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, textarea')) return;
    const selection = window.getSelection?.()?.toString();
    if (selection && selection.length > 0) return;
    if (isClamped) {
      setExpanded(true);
    } else if (!target?.closest('pre, code')) {
      setExpanded(false);
    }
  };

  const handleCopy = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!cleanedText) return;
    if (navigator.clipboard) {
      void navigator.clipboard.writeText(cleanedText).catch(() => {});
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  const handleChevronClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    setExpanded((v) => !v);
  };

  const variantCls = variant === 'default' ? '' : variant;

  return (
    <div
      className={`chat-msg ${isUser ? 'is-user' : 'is-agent'} ${variantCls} ${compact ? 'is-compact' : ''} ${grouped ? 'is-grouped' : ''} ${popping ? 'is-pop' : ''}`}
    >
      <div className="chat-msg-av">
        {grouped ? (
          <span className="chat-msg-av-spacer" aria-hidden="true" />
        ) : isUser ? (
          <Avatar kind="you" sm />
        ) : onClickSender ? (
          <button
            type="button"
            className="chat-av-btn"
            onClick={onClickSender}
            title={`进入 ${senderName} 私聊`}
          >
            <Avatar face={avatarFace} cls={avatarCls} sm dim={avatarDim} />
          </button>
        ) : (
          <Avatar face={avatarFace} cls={avatarCls} sm dim={avatarDim} />
        )}
      </div>

      <div className="chat-msg-col">
        {!grouped && (
          <div className="chat-msg-meta">
            {onClickSender && !isUser ? (
              <button
                type="button"
                className="chat-msg-sender is-link"
                style={senderColor ? { color: senderColor } : undefined}
                onClick={onClickSender}
                title={`进入 ${senderName} 私聊`}
              >
                {senderName}
              </button>
            ) : (
              <span className="chat-msg-sender" style={senderColor ? { color: senderColor } : undefined}>
                {senderName}
              </span>
            )}
            {recipientName && (
              <span className="chat-msg-to">
                <span className="chat-msg-arrow">→</span>
                {onClickRecipient ? (
                  <button
                    type="button"
                    className="chat-msg-rcpt is-link"
                    style={recipientColor ? { color: recipientColor } : undefined}
                    onClick={onClickRecipient}
                    title={`进入 ${recipientName} 私聊`}
                  >
                    {recipientName}
                  </button>
                ) : (
                  <span
                    className="chat-msg-rcpt"
                    style={recipientColor ? { color: recipientColor } : undefined}
                  >
                    {recipientName}
                  </span>
                )}
              </span>
            )}
            <time className="chat-msg-time">{time}</time>
            {badge && <span className={`chat-msg-badge ${variantCls}`}>{badge}</span>}
          </div>
        )}

        <div
          className={`chat-bubble ${overflows ? 'is-expandable' : ''} ${isClamped ? 'is-clamped' : ''} ${expanded ? 'is-expanded' : ''}`}
          onClick={handleBubbleClick}
          title={isClamped ? '点击展开完整消息' : undefined}
        >
          {(cleanedText || onMentionSender || (onClickSender && !isUser)) && (
            <div className="chat-bubble-actions">
              {onMentionSender && !isUser && (
                <button
                  type="button"
                  className="chat-bubble-act"
                  onClick={(e) => {
                    e.stopPropagation();
                    onMentionSender();
                  }}
                  title={`回复 @${senderName}`}
                >
                  回复
                </button>
              )}
              {onClickSender && !isUser && (
                <button
                  type="button"
                  className="chat-bubble-act"
                  onClick={(e) => {
                    e.stopPropagation();
                    onClickSender();
                  }}
                  title={`查看 ${senderName} 记录`}
                >
                  详情
                </button>
              )}
              {cleanedText && (
                <button
                  type="button"
                  className="chat-bubble-act"
                  onClick={handleCopy}
                  title="复制消息内容"
                  aria-label="复制消息内容"
                >
                  {copied ? '✓' : <Icon name="copy" className="ico-xs" />}
                </button>
              )}
            </div>
          )}

          <div
            ref={contentRef}
            className={`chat-bubble-content ${isClamped ? 'clamped' : ''}`}
            style={isClamped ? { maxHeight: `${clampHeight}px` } : undefined}
          >
            {children ?? (isUser ? <div className="chat-plain">{cleanedText}</div> : <MarkdownText text={cleanedText} />)}
            {isClamped && <div className="chat-bubble-fade" aria-hidden="true" />}
          </div>

          {overflows && (
            <button
              type="button"
              className="chat-bubble-corner-hint"
              onClick={handleChevronClick}
              aria-label={expanded ? '收起部分内容' : '展开全部内容'}
              title={expanded ? '收起部分内容' : '点击展开全部'}
            >
              <Icon name={expanded ? 'up' : 'down'} className="ico-xs" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
