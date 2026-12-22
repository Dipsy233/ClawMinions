import { useRef, type CSSProperties, type RefObject } from 'react';
import type { Member, RunView } from '@claw-view';
import { getAskerLabel, type ReplyQuoteRef } from '@claw-web/lib/chatModel';
import { actorLabel, extractQuestionChoices, memberStatusText } from '@claw-web/lib/format';
import { formatAttachmentBytes } from '@claw-web/lib/imageResize';
import {
  findIdentityById,
  findIdentityByName,
  getViewIdentities,
} from '@claw-web/lib/mentions';
import { IdentityTag } from '@claw-web/components/Mentions';
import type { MobileDraftAttachment } from '../../types/lan';
import { Avatar } from '../Avatar';
import { Icon } from '../Icons';
import type { ChatRoomId } from '../MemberListScreen';

type QuestionChoice = ReturnType<typeof extractQuestionChoices>[number];

export interface ChatComposerProps {
  view: RunView;
  room: ChatRoomId;
  rootMemberId?: string;
  allMembers: Member[];
  workingMembers: Member[];
  showTraces: boolean;
  pendingQuestion?: RunView['question'];
  choices: QuestionChoice[];
  selectedChoice: string;
  replyQuote?: ReplyQuoteRef | null;
  directedTarget: string;
  defaultDmTargetId: string;
  defaultDmTargetLabel: string;
  resetDirectedTargetAfterSend: boolean;
  enterToSend: boolean;
  canSend: boolean;
  sending: boolean;
  preparingImages?: boolean;
  canSubmitNow: boolean;
  draft: string;
  attachments?: MobileDraftAttachment[];
  placeholder: string;
  error: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onShowTraces: () => void;
  onSelectChoice: (key: string) => void;
  onClearReplyQuote?: () => void;
  onChangeDirectedTarget: (targetId: string) => void;
  onChangeDraft: (value: string) => void;
  onPickImages?: (files: FileList) => void;
  onRemoveAttachment?: (localId: string) => void;
  onSubmit: () => void;
}

export function ChatComposer({
  view,
  room,
  rootMemberId,
  allMembers,
  workingMembers,
  showTraces,
  pendingQuestion,
  choices,
  selectedChoice,
  replyQuote = null,
  directedTarget,
  defaultDmTargetId,
  defaultDmTargetLabel,
  resetDirectedTargetAfterSend,
  enterToSend,
  canSend,
  sending,
  preparingImages = false,
  canSubmitNow,
  draft,
  attachments = [],
  placeholder,
  error,
  textareaRef,
  onShowTraces,
  onSelectChoice,
  onClearReplyQuote,
  onChangeDirectedTarget,
  onChangeDraft,
  onPickImages,
  onRemoveAttachment,
  onSubmit,
}: ChatComposerProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const identities = getViewIdentities(view);
  const defaultIdentity = findIdentityById(identities, defaultDmTargetId)
    ?? findIdentityById(identities, rootMemberId)
    ?? identities.find(identity => identity.isRoot)
    ?? identities[0];
  const replyIdentity = replyQuote
    ? (findIdentityById(identities, replyQuote.senderId)
      ?? findIdentityByName(identities, replyQuote.senderName))
    : undefined;

  return (
    <>
      {!pendingQuestion && workingMembers.length > 0 && !showTraces && (
        <div className="live-pulse-bar" role="status">
          <span className="trace-spinner" aria-hidden="true" />
          <span className="live-pulse-text">
            {workingMembers.slice(0, 2).map(m => `${actorLabel(view, m.id)}：${memberStatusText(view, m)}`).join(' · ')}
          </span>
          {room !== 'dm' && (
            <button type="button" className="live-pulse-toggle" onClick={onShowTraces}>
              展开过程
            </button>
          )}
        </div>
      )}

      {pendingQuestion && (
        <div className="answer-box">
          <div className="answer-box-head">
            <span className="ask-strip-badge">等待回复</span>
            <strong>{pendingQuestion.actorIds && pendingQuestion.actorIds.length > 1
              ? `同时回复：${getAskerLabel(view)}`
              : `${actorLabel(view, pendingQuestion.actorId ?? rootMemberId)} 正在等你确认`}</strong>
          </div>
          <p className="answer-box-q">{pendingQuestion.text}</p>
          {choices.length > 0 && (
            <div className="choice-grid">
              {choices.map(c => (
                <button
                  key={c.key}
                  type="button"
                  className={`choice-pill ${selectedChoice === c.key ? 'is-selected' : ''}`}
                  onClick={() => onSelectChoice(selectedChoice === c.key ? '' : c.key)}
                >
                  <b>{c.key}</b>
                  <span>{c.label}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {error && (
        <p className="composer-error" role="alert">
          {error}
        </p>
      )}

      <form
        className="im-composer"
        onSubmit={event => {
          event.preventDefault();
          onSubmit();
        }}
      >
        {replyQuote && (
          <div className="mobile-reply-preview" role="status" aria-label="引用回复预览">
            <Icon name="reply" className="ico-xs reply-preview-ico" />
            <div className="mobile-reply-preview-body">
              {replyIdentity ? (
                <IdentityTag identity={replyIdentity} showAt className="mobile-reply-quote-chip" />
              ) : (
                <strong style={replyQuote.senderColor ? { color: replyQuote.senderColor } : undefined}>
                  引用 @{replyQuote.senderName}
                </strong>
              )}
              <span>{replyQuote.excerpt || '[图片]'}</span>
            </div>
            {onClearReplyQuote && (
              <button
                type="button"
                className="mobile-reply-preview-close"
                aria-label="取消引用回复"
                onClick={onClearReplyQuote}
              >
                <Icon name="x" className="ico-xs" />
              </button>
            )}
          </div>
        )}

        {!pendingQuestion && (room === 'dm' || room === 'team') && allMembers.length > 1 && (
          <div className="mobile-mention-bar" aria-label="选择定向发送成员">
            <button
              type="button"
              className={`mobile-mention-chip ${!directedTarget || directedTarget === defaultDmTargetId ? 'is-on' : ''}`}
              style={{ '--id-color': defaultIdentity?.color ?? 'var(--accent)' } as CSSProperties}
              onClick={() => onChangeDirectedTarget('')}
            >
              {defaultIdentity && (
                <Avatar
                  kind={defaultIdentity.isUser ? 'you' : 'member'}
                  face={defaultIdentity.isUser ? undefined : defaultIdentity.face}
                  cls={defaultIdentity.isUser ? 'ayou' : defaultIdentity.cls}
                  size="xs"
                />
              )}
              <span className="mobile-mention-chip-label">@{defaultIdentity?.label ?? defaultDmTargetLabel}</span>
              <span className="mobile-mention-chip-suffix">默认</span>
            </button>
            {allMembers.filter(m => m.id !== defaultDmTargetId).map(m => {
              const identity = findIdentityById(identities, m.id) ?? identities.find(i => i.id === m.id);
              return (
                <button
                  key={m.id}
                  type="button"
                  className={`mobile-mention-chip ${directedTarget === m.id ? 'is-on' : ''}`}
                  style={{ '--id-color': identity?.color ?? 'var(--mute)' } as CSSProperties}
                  onClick={() => onChangeDirectedTarget(directedTarget === m.id ? '' : m.id)}
                >
                  {identity && (
                    <Avatar kind="member" face={identity.face} cls={identity.cls} size="xs" />
                  )}
                  <span className="mobile-mention-chip-label">@{identity?.label ?? m.name}</span>
                </button>
              );
            })}
          </div>
        )}

        {attachments.length > 0 && (
          <div className="mobile-att-strip" aria-label="待发送图片附件">
            {attachments.map(att => {
              const dims = att.width && att.height ? `${att.width}×${att.height}` : '';
              const size = formatAttachmentBytes(att.bytes.length);
              const meta = [dims, size].filter(Boolean).join(' · ');
              return (
                <div key={att.localId} className="mobile-att-chip">
                  <div className="mobile-att-thumb">
                    <img src={att.previewUrl} alt={att.name} />
                  </div>
                  <div className="mobile-att-copy">
                    <span className="mobile-att-name">{att.name}</span>
                    <span className="mobile-att-meta">{meta}</span>
                  </div>
                  {onRemoveAttachment && (
                    <button
                      type="button"
                      className="mobile-att-remove"
                      disabled={sending}
                      aria-label={`移除附件 ${att.name}`}
                      onClick={() => onRemoveAttachment(att.localId)}
                    >
                      <Icon name="x" className="ico-xs" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <div className={`im-composer-box ${directedTarget ? 'is-directed' : ''}`}>
          {onPickImages && (
            <>
              <button
                type="button"
                className={`im-attach-btn ${attachments.length > 0 ? 'is-active' : ''}`}
                disabled={!canSend || sending || preparingImages}
                aria-label="添加图片附件"
                title="添加图片附件"
                onClick={() => fileInputRef.current?.click()}
              >
                <Icon name="image" className="ico-xs" />
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                hidden
                onChange={e => {
                  if (e.target.files?.length) onPickImages(e.target.files);
                  e.target.value = '';
                }}
              />
            </>
          )}
          <textarea
            ref={textareaRef}
            rows={1}
            readOnly={sending}
            placeholder={
              !canSend
                ? '离线 · 重连中…'
                : preparingImages
                  ? '正在压缩并准备图片…'
                  : directedTarget
                    ? `定向发给 @${actorLabel(view, directedTarget)}${resetDirectedTargetAfterSend ? '（发后归位）' : ''}…`
                    : placeholder
            }
            value={draft}
            onChange={event => onChangeDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              if ((enterToSend && !event.shiftKey) || (!enterToSend && (event.ctrlKey || event.metaKey))) {
                event.preventDefault();
                onSubmit();
              }
            }}
            aria-label={pendingQuestion ? '输入回答' : '输入消息'}
          />
          <button
            type="submit"
            className="im-send-btn"
            disabled={!canSubmitNow}
            aria-label={pendingQuestion ? '提交回答' : '发送消息'}
          >
            <Icon name="send" className="ico-xs" />
          </button>
        </div>
      </form>
    </>
  );
}
