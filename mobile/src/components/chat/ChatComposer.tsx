import type { RefObject } from 'react';
import type { Member, RunView } from '@claw-view';
import { actorLabel, extractQuestionChoices, memberStatusText } from '@desktop-lib/format';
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
  directedTarget: string;
  defaultDmTargetId: string;
  defaultDmTargetLabel: string;
  resetDirectedTargetAfterSend: boolean;
  enterToSend: boolean;
  canSend: boolean;
  sending: boolean;
  canSubmitNow: boolean;
  draft: string;
  placeholder: string;
  error: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onShowTraces: () => void;
  onSelectChoice: (key: string) => void;
  onChangeDirectedTarget: (targetId: string) => void;
  onChangeDraft: (value: string) => void;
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
  directedTarget,
  defaultDmTargetId,
  defaultDmTargetLabel,
  resetDirectedTargetAfterSend,
  enterToSend,
  canSend,
  sending,
  canSubmitNow,
  draft,
  placeholder,
  error,
  textareaRef,
  onShowTraces,
  onSelectChoice,
  onChangeDirectedTarget,
  onChangeDraft,
  onSubmit,
}: ChatComposerProps) {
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
            <strong>{actorLabel(view, pendingQuestion.actorId ?? rootMemberId)} 正在等你确认</strong>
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
        {!pendingQuestion && (room === 'dm' || room === 'team') && allMembers.length > 1 && (
          <div className="mobile-mention-bar" aria-label="选择定向发送成员">
            <button
              type="button"
              className={`mobile-mention-chip ${!directedTarget ? 'is-on' : ''}`}
              onClick={() => onChangeDirectedTarget('')}
            >
              @{defaultDmTargetLabel} (默认)
            </button>
            {allMembers.filter(m => m.id !== defaultDmTargetId).map(m => (
              <button
                key={m.id}
                type="button"
                className={`mobile-mention-chip ${directedTarget === m.id ? 'is-on' : ''}`}
                onClick={() => onChangeDirectedTarget(directedTarget === m.id ? '' : m.id)}
              >
                @{m.name}
              </button>
            ))}
          </div>
        )}
        <div className={`im-composer-box ${directedTarget ? 'is-directed' : ''}`}>
          <textarea
            ref={textareaRef}
            rows={1}
            readOnly={sending}
            placeholder={
              !canSend
                ? '离线 · 重连中…'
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
