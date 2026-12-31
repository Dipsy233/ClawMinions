import { useRef, type CSSProperties, type RefObject } from 'react';
import type { Member, RunView } from '@claw-view';
import { getAskerIds, getAskerLabel, type ReplyQuoteRef } from '@claw-web/lib/chatModel';
import { actorLabel, extractQuestionChoices, memberStatusText } from '@claw-web/lib/format';
import { formatAttachmentBytes, SUPPORTED_IMAGE_MIMES } from '@claw-web/lib/imageResize';
import {
  findIdentityById,
  findIdentityByName,
  getViewIdentities,
} from '@claw-web/lib/mentions';
import { IdentityTag } from '@claw-web/components/Mentions';
import type { MobileDraftAttachment } from '../../types/lan';
import { Avatar } from '@claw-web/components/Avatar';
import { Icon } from '@claw-web/components/Icons';
import type { ChatRoomId } from '../../components/MemberListScreen';

type QuestionChoice = ReturnType<typeof extractQuestionChoices>[number];

export interface ChatComposerProps {
  view: RunView;
  room: ChatRoomId;
  rootMemberId?: string;
  allMembers: Member[];
  workingMembers: Member[];
  showTraces: boolean;
  pendingQuestion?: RunView['question'];
  answering: boolean;
  eligible: boolean;
  deliveryHint: string;
  onToggleAnswer: () => void;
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
  answering,
  eligible,
  deliveryHint,
  onToggleAnswer,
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
      {view.status === 'running' && (room === 'team' || room === 'dm') && workingMembers.length > 0 && (room === 'dm' || !showTraces) && (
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

      {pendingQuestion && !answering && (
        <button type="button" className="ask-strip" disabled={sending} onClick={onToggleAnswer}>
          <span className="ask-strip-badge">待回答</span>
          <span className="ask-strip-text">{getAskerLabel(view) || actorLabel(view, rootMemberId)}：{pendingQuestion.text}</span>
          <strong>{eligible ? '切换到回答' : '去回答'}</strong>
          <Icon name="right" className="ico-xs" />
        </button>
      )}

      {pendingQuestion && answering && (
        <div className="answer-box">
          <div className="answer-box-head">
            <span className="ask-strip-badge">回答</span>
            <strong>{getAskerIds(view).length > 1 ? '同时回复：' : '回复：'}{getAskerLabel(view) || actorLabel(view, rootMemberId)}</strong>
            <button type="button" className="btn-ghost-sm" disabled={sending} onClick={onToggleAnswer}>暂存</button>
          </div>
          <p className="answer-box-q">{pendingQuestion.text}</p>
          {choices.length > 0 && (
            <div className="choice-grid">
              {choices.map(c => (
                <button
                  key={c.key}
                  type="button"
                  disabled={sending}
                  aria-pressed={selectedChoice === c.key}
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
        {!answering && (pendingQuestion || deliveryHint) && (
          <div className="delivery-hint" role="status">
            {pendingQuestion ? `普通消息${deliveryHint} · 回答后可发送` : deliveryHint}
          </div>
        )}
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
              <span>{replyQuote.excerpt || '[附件]'}</span>
            </div>
            {onClearReplyQuote && (
              <button
                type="button"
                disabled={sending}
                className="mobile-reply-preview-close"
                aria-label="取消引用回复"
                onClick={onClearReplyQuote}
              >
                <Icon name="x" className="ico-xs" />
              </button>
            )}
          </div>
        )}

        {!answering && (room === 'dm' || room === 'team') && (allMembers.length > 1 || directedTarget) && (
          <div className="mobile-mention-bar" aria-label="选择定向发送成员">
            <button
              type="button"
              disabled={sending}
              aria-pressed={!directedTarget || directedTarget === defaultDmTargetId}
              className={`mobile-mention-chip ${!directedTarget || directedTarget === defaultDmTargetId ? 'is-on' : ''}`}
              style={{ '--id-color': defaultIdentity?.color ?? 'var(--accent)' } as CSSProperties}
              onClick={() => onChangeDirectedTarget(directedTarget === defaultDmTargetId ? '' : defaultDmTargetId)}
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
                  disabled={sending}
                  aria-pressed={directedTarget === m.id}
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
          <div className="mobile-att-strip" aria-label="待发送附件">
            {attachments.map(att => {
              const info = 'ref' in att ? att.ref : att;
              const name = info.name || ('uri' in info ? info.uri : '图片');
              const dims = info.width && info.height ? `${info.width}×${info.height}` : '';
              const size = formatAttachmentBytes(typeof info.bytes === 'number' ? info.bytes : info.bytes.length);
              const meta = ['ref' in att ? '转发' : '', dims, size].filter(Boolean).join(' · ');
              return (
                <div key={att.localId} className="mobile-att-chip">
                  <div className="mobile-att-thumb">
                    {'ref' in att
                      ? <Icon name={info.mime === 'text/plain' ? 'file' : 'image'} className="ico" />
                      : <img src={att.previewUrl} alt={name} />}
                  </div>
                  <div className="mobile-att-copy">
                    <span className="mobile-att-name">{name}</span>
                    <span className="mobile-att-meta">{meta}</span>
                  </div>
                  {onRemoveAttachment && (
                    <button
                      type="button"
                      className="mobile-att-remove"
                      disabled={sending}
                      aria-label={`移除附件 ${name}`}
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
                accept={Array.from(SUPPORTED_IMAGE_MIMES).join(',')}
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
                ? '暂不可发送，可编辑草稿…'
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
            aria-label={answering ? '输入回答' : '输入消息'}
          />
          <button
            type="submit"
            className="im-send-btn"
            disabled={!canSubmitNow}
            aria-label={answering ? '提交回答' : '发送消息'}
          >
            {sending ? <span className="trace-spinner" /> : <Icon name={answering ? 'check' : 'send'} className="ico-xs" />}
          </button>
        </div>
      </form>
    </>
  );
}
