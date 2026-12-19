import { useEffect, useMemo, useRef, useState } from 'react';
import { type MemberStatus, type RunView, rootId } from '@claw-view';
import { resolveMemberVisual } from '@desktop-lib/avatars';
import { buildRoomFeed, resolveDefaultDmTarget, resolveRoomMemberId } from '@desktop-lib/chatModel';
import { actorLabel, extractQuestionChoices, memberStatusText } from '@desktop-lib/format';
import { prepareImageForUpload } from '@desktop-lib/imageResize';
import type { AttachmentRef, ConnectionStatus, MobileDraftAttachment } from '../types/lan';
import type { ChatRoomId } from './MemberListScreen';
import { ChatComposer } from './chat/ChatComposer';
import { ChatFeed, rememberMobileAttachmentBlobUrl } from './chat/ChatFeed';
import { ChatHeader } from './chat/ChatHeader';

export interface ChatScreenProps {
  view: RunView;
  room: ChatRoomId;
  canSend: boolean;
  connectionStatus?: ConnectionStatus;
  defaultShowTraces?: boolean;
  enterToSend?: boolean;
  autoFollowDmTarget?: boolean;
  resetDirectedTargetAfterSend?: boolean;
  onBack: () => void;
  onSwitchRoom: (nextRoom: ChatRoomId) => void;
  onOpenArtifacts?: () => void;
  onRetryConnect?: () => void;
  onUploadAttachment?: (bytes: Uint8Array, options: { mime: string; name?: string }) => Promise<AttachmentRef>;
  onFetchAttachmentBlob?: (idOrUri: string, signal?: AbortSignal) => Promise<Blob>;
  onSend: (text: string, targetId?: string, attachments?: AttachmentRef[]) => Promise<void>;
  onAnswer: (text: string, attachments?: AttachmentRef[]) => Promise<void>;
  onStop: () => Promise<void>;
  onStopMinion?: (targetId: string) => Promise<void>;
  onRetryMinion?: (targetId: string) => Promise<void>;
}

export function ChatScreen({
  view,
  room,
  canSend,
  connectionStatus = 'connected',
  defaultShowTraces = false,
  enterToSend = false,
  autoFollowDmTarget = true,
  resetDirectedTargetAfterSend = true,
  onBack,
  onSwitchRoom,
  onOpenArtifacts,
  onRetryConnect,
  onUploadAttachment,
  onFetchAttachmentBlob,
  onSend,
  onAnswer,
  onStop,
  onStopMinion,
  onRetryMinion,
}: ChatScreenProps) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [draftAttachments, setDraftAttachments] = useState<Record<string, MobileDraftAttachment[]>>({});
  const [preparingImages, setPreparingImages] = useState(false);
  const [directedTarget, setDirectedTarget] = useState<string>('');
  const [selectedChoice, setSelectedChoice] = useState('');
  const [showTraces, setShowTraces] = useState(defaultShowTraces);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(120);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [error, setError] = useState('');
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [atBottom, setAtBottom] = useState(true);

  const feedRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const stickBottom = useRef(true);
  const preloadAnchorHeight = useRef<number | null>(null);

  const rId = rootId(view);
  const memberId = resolveRoomMemberId(room, rId);
  const roomMember = memberId ? view.members[memberId] : undefined;
  const isRoot = room === 'root';
  const visual = roomMember || isRoot ? resolveMemberVisual(view, roomMember, isRoot) : null;
  const activeRun = view.status === 'running' || view.status === 'waiting';
  const pendingQuestion = view.status === 'waiting' ? view.question : undefined;
  const choices = useMemo(
    () => (pendingQuestion ? extractQuestionChoices(pendingQuestion.text) : []),
    [pendingQuestion?.text],
  );

  const draftKey = `${view.runId ?? 'blank'}:${room}`;
  const draft = drafts[draftKey] ?? '';
  const currentAttachments = draftAttachments[draftKey] ?? [];

  const entries = useMemo(
    () => buildRoomFeed(view, room, { showTraces, searchQuery: query }),
    [view, view.items, view.items.length, view.seq, room, showTraces, query],
  );

  useEffect(() => {
    setShowTraces(defaultShowTraces);
  }, [defaultShowTraces]);

  useEffect(() => {
    setLimit(120);
    setQuery('');
    setSearchOpen(false);
    setConfirmStop(false);
    setDirectedTarget('');
    setError('');
    stickBottom.current = true;
    setAtBottom(true);
  }, [room, view.runId]);

  // Intercept Android back when search or stop confirm overlay is open
  useEffect(() => {
    if (!searchOpen && !confirmStop) return;
    const onBackEvent = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (confirmStop) setConfirmStop(false);
      else if (searchOpen) { setSearchOpen(false); setQuery(''); }
    };
    window.addEventListener('android-back', onBackEvent, true);
    return () => window.removeEventListener('android-back', onBackEvent, true);
  }, [searchOpen, confirmStop]);

  // Keep latest message visible when virtual keyboard resizes feed container
  useEffect(() => {
    const el = feedRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stickBottom.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    setSelectedChoice('');
  }, [pendingQuestion?.text]);

  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    if (preloadAnchorHeight.current !== null) {
      el.scrollTop += el.scrollHeight - preloadAnchorHeight.current;
      preloadAnchorHeight.current = null;
      return;
    }
    if (stickBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [entries.length, view.seq, room, limit]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [draft]);

  function scrollToBottom() {
    if (!feedRef.current) return;
    stickBottom.current = true;
    setAtBottom(true);
    feedRef.current.scrollTo({ top: feedRef.current.scrollHeight, behavior: 'smooth' });
  }

  async function handlePickImages(files: FileList) {
    if (!onUploadAttachment || preparingImages || sending) return;
    const picked = Array.from(files).filter(f => f.type.startsWith('image/') || /\.(?:png|jpe?g|gif|webp)$/i.test(f.name));
    if (!picked.length) return;
    setPreparingImages(true);
    setError('');
    try {
      const preparedItems: MobileDraftAttachment[] = [];
      for (const file of picked) {
        const prepared = await prepareImageForUpload(file, { name: file.name });
        const previewBlob = new Blob([prepared.bytes as unknown as BlobPart], { type: prepared.mime });
        const previewUrl = URL.createObjectURL(previewBlob);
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
      setDraftAttachments(prev => ({
        ...prev,
        [draftKey]: [...(prev[draftKey] ?? []), ...preparedItems].slice(0, 12),
      }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPreparingImages(false);
    }
  }

  function handleRemoveAttachment(localId: string) {
    setDraftAttachments(prev => {
      const list = prev[draftKey] ?? [];
      const removed = list.find(x => x.localId === localId);
      if (removed?.previewUrl.startsWith('blob:')) {
        try { URL.revokeObjectURL(removed.previewUrl); } catch { /* ignore */ }
      }
      const next = list.filter(x => x.localId !== localId);
      return { ...prev, [draftKey]: next };
    });
  }

  async function handleSubmit() {
    if (!canSend || sending || preparingImages) return;
    const picked = choices.find(c => c.key === selectedChoice);
    const composed = pendingQuestion
      ? [picked ? `${picked.key}: ${picked.label}` : '', draft.trim()].filter(Boolean).join('。')
      : draft.trim();
    if (!composed && currentAttachments.length === 0) return;

    setSending(true);
    setError('');
    try {
      let uploadedRefs: AttachmentRef[] | undefined;
      if (currentAttachments.length > 0 && onUploadAttachment) {
        uploadedRefs = [];
        for (const item of currentAttachments) {
          const ref = await onUploadAttachment(item.bytes, {
            mime: item.mime,
            name: item.name,
          });
          // Seed preview cache with the local blob URL so message bubble renders immediately without a redundant download!
          rememberMobileAttachmentBlobUrl(ref.uri, item.previewUrl);
          uploadedRefs.push(ref);
        }
      }
      const effectiveText = composed || (uploadedRefs?.length ? '请查看附件图片。' : '');
      if (pendingQuestion) {
        await onAnswer(effectiveText, uploadedRefs);
        setSelectedChoice('');
      } else {
        const defaultDmTargetId = room === 'dm'
          ? resolveDefaultDmTarget(view, autoFollowDmTarget, '')
          : (rId ?? '');
        const effectiveDefaultTarget = defaultDmTargetId && defaultDmTargetId !== rId ? defaultDmTargetId : undefined;
        const target = room.startsWith('member:')
          ? room.slice(7)
          : room === 'root'
            ? rId
            : directedTarget || effectiveDefaultTarget;
        await onSend(effectiveText, target, uploadedRefs);
        if (resetDirectedTargetAfterSend) {
          setDirectedTarget('');
        }
      }
      setDrafts(prev => ({ ...prev, [draftKey]: '' }));
      setDraftAttachments(prev => ({ ...prev, [draftKey]: [] }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSending(false);
    }
  }

  async function handleStop() {
    if (stopping || !canSend) return;
    setStopping(true);
    try {
      await onStop();
      setConfirmStop(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setStopping(false);
    }
  }

  const roomTitle =
    room === 'dm' ? '我的消息' : room === 'team' ? '团队群聊' : isRoot ? '领队' : roomMember?.name || memberId || '成员';

  let roomStatus: MemberStatus | undefined;
  if (roomMember || isRoot) {
    roomStatus = roomMember?.status ?? 'idle';
    if (pendingQuestion && pendingQuestion.actorId === (memberId ?? rId)) roomStatus = 'waiting';
    else if (isRoot && view.status === 'completed') roomStatus = 'done';
    else if (isRoot && view.status === 'stopped') roomStatus = 'failed';
  }

  const roomSub =
    room === 'team'
      ? `${Object.keys(view.members).length} 位成员协作`
      : room === 'dm'
        ? view.status === 'running'
          ? '团队正在处理任务…'
          : view.status === 'waiting'
            ? '等待你的回复'
            : view.status === 'completed'
              ? '本轮已交付 · 可继续追问'
              : view.status === 'stopped'
                ? '已停止 · 可继续发消息'
                : '发送消息以启动任务'
        : roomMember
          ? memberStatusText(view, roomMember)
          : '待命 · 发消息启动任务';

  const allMembers = useMemo(
    () => view.order.map(id => view.members[id]).filter((m): m is NonNullable<typeof m> => Boolean(m && m.status !== 'retired')),
    [view, view.order, view.members, view.seq],
  );
  const workingMembers = useMemo(
    () => allMembers.filter(m => m.status === 'running' || m.status === 'retry'),
    [allMembers, view.seq],
  );
  const touchedFileCount = useMemo(
    () => new Set(allMembers.flatMap(m => m.touchedFiles)).size,
    [allMembers, view.seq],
  );

  const canSubmitNow =
    canSend && !sending && !preparingImages && (Boolean(draft.trim()) || currentAttachments.length > 0 || (Boolean(pendingQuestion) && Boolean(selectedChoice)));
  const defaultDmTargetId = room === 'dm'
    ? resolveDefaultDmTarget(view, autoFollowDmTarget, rId ?? '')
    : (rId ?? '');
  const defaultDmTargetLabel = defaultDmTargetId ? actorLabel(view, defaultDmTargetId) : '领队';

  const placeholder = pendingQuestion
    ? choices.length
      ? '补充说明，或直接点选上方选项…'
      : '输入你的回答…'
    : !view.runId || view.status === 'idle'
      ? '输入任务目标，立即开始协作…'
      : room === 'dm'
        ? `回复 @${defaultDmTargetLabel}，或点选下方成员…`
        : room === 'team'
          ? view.status === 'running'
            ? '发送消息给团队…'
            : '继续追问或下达新指令…'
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
        onOpenArtifacts={onOpenArtifacts}
        onToggleTraces={() => setShowTraces(v => !v)}
        onToggleSearch={() => setSearchOpen(v => !v)}
        onChangeQuery={setQuery}
        onRetryMinion={
          memberId && onRetryMinion
            ? () => {
                void onRetryMinion(memberId).catch(reason => setError(reason instanceof Error ? reason.message : String(reason)));
              }
            : undefined
        }
        onStopMinion={
          memberId && onStopMinion
            ? () => {
                void onStopMinion(memberId).catch(reason => setError(reason instanceof Error ? reason.message : String(reason)));
              }
            : undefined
        }
        onRequestStopRun={() => setConfirmStop(true)}
        onCancelStopRun={() => setConfirmStop(false)}
        onConfirmStopRun={() => void handleStop()}
        onRetryConnect={onRetryConnect}
      />

      <ChatFeed
        view={view}
        entries={entries}
        limit={limit}
        query={query}
        draftKey={draftKey}
        expandedGroups={expandedGroups}
        atBottom={atBottom}
        feedRef={feedRef}
        fetchAttachmentBlob={onFetchAttachmentBlob}
        onScroll={() => {
          const el = feedRef.current;
          if (!el) return;
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
          stickBottom.current = nearBottom;
          setAtBottom(nearBottom);
        }}
        onLoadOlder={() => {
          if (feedRef.current) preloadAnchorHeight.current = feedRef.current.scrollHeight;
          stickBottom.current = false;
          setLimit(n => n + 120);
        }}
        onToggleGroup={(groupKey, nextOpen) => setExpandedGroups(prev => ({ ...prev, [groupKey]: nextOpen }))}
        onSwitchRoom={onSwitchRoom}
        onScrollToBottom={scrollToBottom}
      />

      <ChatComposer
        view={view}
        room={room}
        rootMemberId={rId}
        allMembers={allMembers}
        workingMembers={workingMembers}
        showTraces={showTraces}
        pendingQuestion={pendingQuestion}
        choices={choices}
        selectedChoice={selectedChoice}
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
        onSelectChoice={setSelectedChoice}
        onChangeDirectedTarget={setDirectedTarget}
        onChangeDraft={value => setDrafts(prev => ({ ...prev, [draftKey]: value }))}
        onPickImages={onUploadAttachment ? handlePickImages : undefined}
        onRemoveAttachment={handleRemoveAttachment}
        onSubmit={() => void handleSubmit()}
      />
    </div>
  );
}
