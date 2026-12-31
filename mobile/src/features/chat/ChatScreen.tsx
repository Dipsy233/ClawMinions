import { useEffect, useMemo, useRef, useState } from 'react';
import { type MemberStatus, type RunView, getTouchedFileOwners, rootId } from '@claw-view';
import { resolveMemberVisual } from '@claw-web/lib/avatars';
import {
  buildRoomFeed,
  formatOutgoingReplyQuote,
  canAnswerInRoom,
  getAskerIds,
  questionKey,
  resolveRoomMemberId,
} from '@claw-web/lib/chatModel';
import { actorLabel, extractQuestionChoices, memberStatusText, uiTerm } from '@claw-web/lib/format';
import { inferMimeFromFilename, prepareImageForUpload, SUPPORTED_IMAGE_MIMES } from '@claw-web/lib/imageResize';
import { useChatWindow } from './useChatWindow';
import { mobileDelivery, submissionKey } from './chatControls';
import {
  MAX_DRAFT_ATTACHMENTS, answerDraftKey, beginMobileDraftSend, buildMobileDraftKey, collectMobileAttachments,
  forwardMobileAttachments, releaseMobileAttachment, updateMobileDraft, useMobileDrafts,
} from './mobileDrafts';
import type { AttachmentLoader } from '../../lib/attachments';
import { useMobileSettings } from '../settings/preferences';
import type { AttachmentRef, ConnectionStatus, MobileDraftAttachment } from '../../types/lan';
import type { ChatRoomId } from '../../components/MemberListScreen';
import { ChatComposer } from './ChatComposer';
import { ChatFeed } from './ChatFeed';
import { ChatHeader } from './ChatHeader';

export interface ChatScreenProps {
  view: RunView;
  draftScope: string;
  room: ChatRoomId;
  canSend: boolean;
  connectionStatus?: ConnectionStatus;
  defaultShowTraces?: boolean;
  enterToSend?: boolean;
  autoFollowDmTarget?: boolean;
  resetDirectedTargetAfterSend?: boolean;
  onRead: (seq: number) => void;
  onLoadHistory: () => Promise<boolean>;
  isCurrentSubmission: (key: string) => boolean;
  onBack: () => void;
  onSwitchRoom: (nextRoom: ChatRoomId) => void;
  onOpenArtifacts?: (filePath?: string) => void;
  onRetryConnect?: () => void;
  onUploadAttachment?: (bytes: Uint8Array, options: { mime: string; name?: string }) => Promise<AttachmentRef>;
  attachmentLoader: AttachmentLoader;
  onSend: (text: string, targetId?: string, attachments?: AttachmentRef[]) => Promise<void>;
  onAnswer: (text: string, attachments?: AttachmentRef[]) => Promise<void>;
  onStop: () => Promise<void>;
  onStopMinion?: (targetId: string) => Promise<void>;
  onRetryMinion?: (targetId: string) => Promise<void>;
}

export function ChatScreen({
  view,
  draftScope,
  room,
  canSend,
  connectionStatus = 'connected',
  defaultShowTraces = false,
  enterToSend = false,
  autoFollowDmTarget = true,
  resetDirectedTargetAfterSend = true,
  onRead,
  onLoadHistory,
  isCurrentSubmission,
  onBack,
  onSwitchRoom,
  onOpenArtifacts,
  onRetryConnect,
  onUploadAttachment,
  attachmentLoader,
  onSend,
  onAnswer,
  onStop,
  onStopMinion,
  onRetryMinion,
}: ChatScreenProps) {
  const drafts = useMobileDrafts();
  const { settings } = useMobileSettings();
  const ordinaryKey = buildMobileDraftKey(view.runId, room, draftScope);
  const question = questionKey(view);
  const eligible = canAnswerInRoom(view, room);
  // An arriving question must not commandeer a live keyboard, quote or pending photo.
  const [answeringKey, setAnsweringKey] = useState(() => eligible && !drafts[ordinaryKey] ? question : '');
  const answering = eligible && answeringKey === question;
  const draftKey = answering ? answerDraftKey(draftScope, question) : ordinaryKey;
  const sendKey = submissionKey(view, draftScope);
  const [showTraces, setShowTraces] = useState(defaultShowTraces);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [onlyAttachments, setOnlyAttachments] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [confirmStop, setConfirmStop] = useState<'run' | 'member' | null>(null);
  const [error, setError] = useState('');
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const rId = rootId(view);
  const memberId = resolveRoomMemberId(room, rId);
  const roomMember = memberId ? view.members[memberId] : undefined;
  const isRoot = room === 'root';
  const visual = useMemo(
    () => (roomMember || isRoot ? resolveMemberVisual(view, roomMember, isRoot) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [view, roomMember, rId, isRoot, settings.avatarPreset],
  );
  const activeRun = view.status === 'running' || view.status === 'waiting';
  const pendingQuestion = view.status === 'waiting' ? view.question : undefined;
  const askerCount = getAskerIds(view).length;
  const choices = useMemo(
    () => (pendingQuestion && askerCount <= 1 ? extractQuestionChoices(pendingQuestion.text) : []),
    [pendingQuestion?.text, askerCount],
  );

  const roomDraft = drafts[draftKey];
  const selectedChoice = roomDraft?.choice ?? '';
  const draft = roomDraft?.text ?? '';
  const currentAttachments = roomDraft?.attachments ?? [];
  const currentReplyQuote = roomDraft?.replyTo;
  const preparingImages = Boolean(roomDraft?.preparing);
  const sending = Boolean(roomDraft?.sending);
  const directedTarget = roomDraft?.targetId || roomDraft?.recipientAtStart || '';
  const delivery = mobileDelivery(view, room, roomDraft?.targetId || '', autoFollowDmTarget, roomDraft?.recipientAtStart);
  const dmDefault = room === 'dm' && !answering ? delivery.defaultId : undefined;
  const setDirectedTarget = (targetId: string) => updateMobileDraft(draftKey, { targetId, recipientAtStart: undefined }, dmDefault);

  // On a page reload only the text was persisted. Freeze the visible destination again before editing.
  useEffect(() => {
    if (dmDefault && !directedTarget && draft) updateMobileDraft(draftKey, {}, dmDefault);
  }, [draftKey, dmDefault, directedTarget, draft]);

  const entries = useMemo(
    () => buildRoomFeed(view, room, { showTraces, searchQuery: query, typeFilter: onlyAttachments ? 'attachment' : '' }),
    [view, view.items, view.items.length, view.seq, rId, room, showTraces, query, onlyAttachments],
  );

  const feed = useChatWindow({
    view, room, entries, query, onlyAttachments, showTraces, canSend, onRead, onLoadHistory,
    clearFilters: () => { setQuery(''); setOnlyAttachments(false); setSearchOpen(false); },
  });

  useEffect(() => {
    setShowTraces(defaultShowTraces);
  }, [defaultShowTraces]);

  useEffect(() => {
    setQuery('');
    setOnlyAttachments(false);
    setSearchOpen(false);
    setConfirmStop(null);
    setError('');
  }, [ordinaryKey]);

  useEffect(() => { setConfirmStop(null); }, [sendKey, canSend]);

  // Intercept Android back when search or stop confirm overlay is open
  useEffect(() => {
    if (!searchOpen && !confirmStop) return;
    const onBackEvent = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (confirmStop) setConfirmStop(null);
      else if (searchOpen) { setSearchOpen(false); setQuery(''); setOnlyAttachments(false); }
    };
    window.addEventListener('android-back', onBackEvent, true);
    return () => window.removeEventListener('android-back', onBackEvent, true);
  }, [searchOpen, confirmStop]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [draft]);

  async function handlePickImages(files: FileList) {
    if (!onUploadAttachment || preparingImages || sending) return;
    const picked = Array.from(files);
    if (picked.length + currentAttachments.length > MAX_DRAFT_ATTACHMENTS) {
      setError(`每条消息最多可添加 ${MAX_DRAFT_ATTACHMENTS} 个附件`);
      return;
    }
    if (picked.some(file => !SUPPORTED_IMAGE_MIMES.has(file.type.toLowerCase() || inferMimeFromFilename(file.name) || ''))) {
      setError('仅支持上传 PNG、JPEG、GIF 或 WebP 图片');
      return;
    }
    updateMobileDraft(draftKey, { preparing: true }, dmDefault);
    setError('');
    const preparedItems: MobileDraftAttachment[] = [];
    try {
      for (const file of picked) {
        const prepared = await prepareImageForUpload(file, { name: file.name });
        const previewUrl = URL.createObjectURL(prepared.blob);
        preparedItems.push({
          localId: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
          bytes: prepared.bytes,
          mime: prepared.mime,
          name: prepared.name,
          width: prepared.width,
          height: prepared.height,
          previewUrl,
        });
      }
      updateMobileDraft(draftKey, previous => {
        const attachments = [...(previous.attachments ?? []), ...preparedItems];
        if (attachments.length > MAX_DRAFT_ATTACHMENTS) throw new Error(`每条消息最多可添加 ${MAX_DRAFT_ATTACHMENTS} 个附件`);
        return { ...previous, attachments };
      });
    } catch (reason) {
      preparedItems.forEach(releaseMobileAttachment);
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      updateMobileDraft(draftKey, { preparing: false });
    }
  }

  function handleRemoveAttachment(localId: string) {
    updateMobileDraft(draftKey, previous => ({
      ...previous,
      attachments: previous.attachments?.filter(item => item.localId !== localId),
    }));
  }

  async function handleSubmit() {
    if (!canSubmitNow) return;
    const picked = choices.find(c => c.key === selectedChoice);
    const baseComposed = answering
      ? [picked ? `${picked.key}: ${picked.label}` : '', draft.trim()].filter(Boolean).join('。')
      : draft.trim();
    const composed = currentReplyQuote
      ? formatOutgoingReplyQuote(currentReplyQuote, baseComposed)
      : baseComposed;
    if (!composed && currentAttachments.length === 0) return;

    const finish = beginMobileDraftSend(draftKey, resetDirectedTargetAfterSend);
    if (!finish) return;
    setError('');
    try {
      const verify = () => {
        if (!isCurrentSubmission(sendKey)) throw new Error('会话、连接、领队或问题已变更，未发送。请核对后重试。');
      };
      const refs = await collectMobileAttachments(currentAttachments, attachmentLoader.scope, verify, onUploadAttachment);
      verify();
      if (answering) await onAnswer(composed, refs);
      else await onSend(composed, delivery.targetId, refs);
    } catch (reason) {
      finish(false);
      setError(reason instanceof Error ? reason.message : String(reason));
      return;
    }
    finish(true);
    feed.onScrollToBottom();
  }

  async function handleStop() {
    if (stopping || !canSend) return;
    setStopping(true);
    try {
      if (confirmStop === 'member') {
        if (memberId && onStopMinion) await onStopMinion(memberId);
      } else if (confirmStop === 'run') await onStop();
      setConfirmStop(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setStopping(false);
    }
  }

  const roomTitle =
    room === 'dm'
      ? uiTerm('inbox')
      : room === 'team'
        ? uiTerm('group')
        : isRoot
          ? uiTerm('root')
          : roomMember?.name || memberId || uiTerm('crew');

  let roomStatus: MemberStatus | undefined;
  if (roomMember || isRoot) {
    roomStatus = roomMember?.status ?? 'idle';
    if (eligible) roomStatus = 'waiting';
    else if (isRoot && view.status === 'completed') roomStatus = 'done';
  }

  const roomSub =
    room === 'team'
      ? `${Object.keys(view.members).length} 位成员协作`
      : room === 'dm'
        ? view.status === 'running'
          ? '团队正在处理任务…'
          : view.status === 'waiting'
            ? pendingQuestion ? '等待你的回复' : '正在同步问题'
            : view.status === 'completed'
              ? '本轮已结束 · 可继续追问'
              : view.status === 'stopped'
                ? '已停止 · 可继续发消息'
                : '发送消息以启动任务'
        : roomMember
          ? memberStatusText(view, roomMember)
          : '待命 · 发消息启动任务';

  const allMembers = view.order.map(id => view.members[id]).filter((m): m is NonNullable<typeof m> => Boolean(m && m.status !== 'retired'));
  const workingMembers = allMembers.filter(m => m.status === 'running' || m.status === 'retry');
  const touchedFileCount = getTouchedFileOwners(view).size;

  const canSubmitNow =
    canSend
    && !sending
    && !preparingImages
    && !delivery.blocked
    && (!pendingQuestion || answering)
    && (Boolean(draft.trim()) || currentAttachments.length > 0 || Boolean(currentReplyQuote) || (Boolean(pendingQuestion) && Boolean(selectedChoice)));
  const defaultDmTargetId = delivery.defaultId;
  const defaultDmTargetLabel = defaultDmTargetId ? actorLabel(view, defaultDmTargetId) : uiTerm('root');

  const placeholder = answering
    ? choices.length
      ? '补充说明，或直接点选上方选项…'
      : '输入你的回答…'
    : !view.runId || view.status === 'idle'
      ? '输入任务目标，立即开始协作…'
      : pendingQuestion
        ? '编辑普通消息草稿…'
        : room === 'dm' || room === 'team'
          ? allMembers.length > 1 ? '输入消息，点选成员可更改收件人…' : '输入消息…'
          : `发消息给 ${roomTitle}…`;

  return (
    <div className="page-shell chat-shell">
      <ChatHeader
        view={view}
        room={room}
        roomTitle={roomTitle}
        roomSub={roomSub}
        roomStatus={roomStatus}
        visual={visual}
        memberId={memberId}
        touchedFileCount={touchedFileCount}
        showTraces={showTraces}
        searchOpen={searchOpen}
        query={query}
        canSend={canSend}
        stopping={stopping}
        activeRun={activeRun}
        confirmStop={confirmStop}
        connectionStatus={connectionStatus}
        onBack={onBack}
        onSwitchRoom={onSwitchRoom}
        onOpenArtifacts={onOpenArtifacts ? () => onOpenArtifacts() : undefined}
        onToggleTraces={() => setShowTraces(v => !v)}
        onToggleSearch={() => {
          if (searchOpen) { setQuery(''); setOnlyAttachments(false); }
          setSearchOpen(v => !v);
        }}
        onChangeQuery={setQuery}
        onlyAttachments={onlyAttachments}
        onToggleAttachmentFilter={() => setOnlyAttachments(v => !v)}
        onRetryMinion={
          memberId && onRetryMinion
            ? () => {
                void onRetryMinion(memberId).catch(reason => setError(reason instanceof Error ? reason.message : String(reason)));
              }
            : undefined
        }
        onStopMinion={memberId && onStopMinion ? () => setConfirmStop('member') : undefined}
        onRequestStopRun={() => setConfirmStop('run')}
        onCancelStopRun={() => setConfirmStop(null)}
        onConfirmStopRun={() => void handleStop()}
        onRetryConnect={onRetryConnect}
      />

      <ChatFeed
        view={view}
        {...feed}
        draftKey={ordinaryKey}
        expandedGroups={expandedGroups}
        attachmentLoader={attachmentLoader}
        onForwardAttachments={sending || preparingImages ? undefined : refs => {
          try {
            forwardMobileAttachments(draftKey, attachmentLoader.scope, refs, dmDefault);
            setError('');
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
          }
        }}
        onToggleGroup={(groupKey, nextOpen) => setExpandedGroups(prev => ({ ...prev, [groupKey]: nextOpen }))}
        onSwitchRoom={onSwitchRoom}
        onDirectReply={answering || sending || (room !== 'dm' && room !== 'team') ? undefined : senderId => {
          setDirectedTarget(senderId);
          setError('');
          textareaRef.current?.focus();
        }}
        onQuoteReply={answering || sending ? undefined : quote => {
          updateMobileDraft(draftKey, { replyTo: quote }, dmDefault);
          if ((room === 'dm' || room === 'team') && quote.senderId && quote.senderId !== 'user') {
            setDirectedTarget(quote.senderId);
          }
          textareaRef.current?.focus();
        }}
      />

      <ChatComposer
        view={view}
        room={room}
        rootMemberId={rId}
        allMembers={allMembers}
        workingMembers={workingMembers}
        showTraces={showTraces}
        pendingQuestion={pendingQuestion}
        answering={answering}
        eligible={eligible}
        deliveryHint={delivery.hint}
        onToggleAnswer={() => {
          if (!eligible) onSwitchRoom('dm');
          else setAnsweringKey(answering ? '' : question);
        }}
        choices={choices}
        selectedChoice={selectedChoice}
        replyQuote={currentReplyQuote}
        directedTarget={directedTarget}
        defaultDmTargetId={defaultDmTargetId}
        defaultDmTargetLabel={defaultDmTargetLabel}
        resetDirectedTargetAfterSend={resetDirectedTargetAfterSend}
        enterToSend={enterToSend}
        canSend={canSend}
        sending={sending}
        preparingImages={preparingImages}
        canSubmitNow={canSubmitNow}
        draft={draft}
        attachments={currentAttachments}
        placeholder={placeholder}
        error={error}
        textareaRef={textareaRef}
        onShowTraces={() => setShowTraces(true)}
        onSelectChoice={choice => updateMobileDraft(draftKey, { choice })}
        onClearReplyQuote={() => updateMobileDraft(draftKey, { replyTo: undefined })}
        onChangeDirectedTarget={setDirectedTarget}
        onChangeDraft={text => updateMobileDraft(draftKey, { text }, dmDefault)}
        onPickImages={onUploadAttachment ? handlePickImages : undefined}
        onRemoveAttachment={handleRemoveAttachment}
        onSubmit={() => void handleSubmit()}
      />
    </div>
  );
}
