import React, { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  extractCursorTriggerQuery,
  formatOutgoingReplyQuote,
  parseLeadingMention,
  type MentionCandidate,
  type ReplyQuoteRef,
} from '@claw-web/lib/chatModel';
import type { TouchedFileEntry } from '@claw-web/lib/format';
import { formatAttachmentBytes } from '@claw-web/lib/imageResize';
import { useUserPreferences } from '@claw-web/lib/preferences';
import { buildSlashSuggestions, type SlashSuggestion, type SlashSuggestionContext } from '../../shell/slashCommands';
import { isTauriRuntime, transport, type SessionRoutingOptions } from '../../bridge/transport';
import type { AttachmentRef, StagedDraftAttachment } from '../../bridge/types';
import { releasePreview, stageDesktopImageBlobs, stageDesktopImagePaths, useComposerFiles } from './useComposerFiles';
import { Avatar } from '@claw-web/components/Avatar';
import { Icon } from '@claw-web/components/Icons';
import { IdentityTag } from '@claw-web/components/Mentions';
import type { MemberIdentity } from '@claw-web/lib/mentions';

export interface Recipient extends MentionCandidate {
  face: string;
  cls: string;
  color: string;
  desc: string;
  canDirectReply?: boolean;
  waitingForPeers?: boolean;
  isLeader?: boolean;
  modelName?: string;
}

/** Identity capsule data for the composer's @ picker, recipient button and reply bar. */
function recipientIdentity(recipient: Recipient): MemberIdentity {
  return {
    id: recipient.id,
    label: recipient.label,
    aliases: recipient.aliases,
    face: recipient.face,
    cls: recipient.cls,
    color: recipient.color,
    ...(recipient.isLeader ? { isRoot: true } : {}),
  };
}

export interface Draft {
  text: string;
  choiceKey?: string;
  /** undefined follows the default; [] explicitly deselects everyone. */
  targetIds?: string[];
  autoTarget?: boolean;
  attachments?: StagedDraftAttachment[];
  replyTo?: ReplyQuoteRef;
}

export interface ComposerHandle {
  mention: (id: string) => void;
  quoteReply: (ref: ReplyQuoteRef, targetId: string | undefined) => void;
}

interface ChatComposerProps {
  ref: React.Ref<ComposerHandle>;
  draft: Draft | undefined;
  onDraft: (draft: Draft) => void;
  context: SlashSuggestionContext;
  recipients?: Recipient[];
  fixedRecipient?: Recipient;
  touchedFiles?: TouchedFileEntry[];
  targetModelName?: string;
  defaultTarget: string;
  placeholder?: string;
  commandsOnly: boolean;
  disconnected?: boolean;
  busy?: boolean;
  resetDirectedTargetAfterSend?: boolean;
  routing?: SessionRoutingOptions;
  workspacePath?: string;
  onError?: (message: string) => void;
  onCommand: (command: string) => Promise<void>;
  onSend: (text: string, targets: string[], attachments?: AttachmentRef[]) => Promise<boolean>;
  onStop?: () => Promise<void>;
}

const TEXT_ONLY_MODEL_RE = /(?:deepseek-(?:chat|reasoner|r1|v3|coder)|qwq|qwen2\.5-coder|codestral|o1-mini|o3-mini|llama-3(?:\.[13])?-(?:8b|70b))/i;

function isLikelyTextOnlyModel(modelName?: string): boolean {
  if (!modelName) return false;
  if (/vl|vision|omni|multimodal/i.test(modelName)) return false;
  return TEXT_ONLY_MODEL_RE.test(modelName);
}

function resizeEditor(el: HTMLTextAreaElement) {
  const scroll = el.scrollTop;
  el.style.height = 'auto';
  if (!el.value) return;
  // Measure without the scrollbar: a wrapped line can otherwise keep it visible after deletion.
  el.style.overflowY = 'hidden';
  el.style.height = `${el.scrollHeight}px`;
  el.style.overflowY = '';
  if (scroll) el.scrollTop = scroll;
}

function useComposerSize(text: string) {
  const { preferences } = useUserPreferences();
  const area = useRef<HTMLDivElement>(null);
  const details = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (input.current) resizeEditor(input.current);
  }, [text, preferences.uiFontScale]);
  useLayoutEffect(() => {
    const shell = area.current!;
    const extra = details.current!;
    const editor = input.current!;
    let width = editor.offsetWidth;
    const observer = new ResizeObserver(() => {
      shell.style.setProperty('--composer-details-height', `${extra.getBoundingClientRect().height}px`);
      if (width !== editor.offsetWidth) {
        width = editor.offsetWidth;
        resizeEditor(editor);
      }
    });
    observer.observe(extra);
    observer.observe(editor, { box: 'border-box' });
    return () => observer.disconnect();
  }, []);
  return { area, details, input };
}

function useAnswerSize(value: string, maxHeight: number) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(el.scrollHeight, maxHeight);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = el.scrollHeight > maxHeight ? 'auto' : 'hidden';
  }, [value, maxHeight]);
  return ref;
}

export function stripPreviewFields(list?: StagedDraftAttachment[]): AttachmentRef[] | undefined {
  if (!list || list.length === 0) return undefined;
  return list.map(({ previewUrl: _previewUrl, ...rest }) => rest);
}

export function ComposerAttachmentStrip({
  attachments,
  disabled,
  onRemove,
}: {
  attachments: StagedDraftAttachment[];
  disabled?: boolean;
  onRemove: (idx: number) => void;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className="composer-att-strip" aria-label="已添加图片附件">
      {attachments.map((att, idx) => {
        const label = att.name || att.uri.replace(/^attachment:\/\//, '').slice(0, 18);
        const dims = att.width && att.height ? `${att.width}×${att.height}` : '';
        const size = att.bytes > 0 ? formatAttachmentBytes(att.bytes) : '';
        const meta = [dims, size].filter(Boolean).join(' · ');
        return (
          <div key={`${att.id}_${idx}`} className="composer-att-chip" title={`${label}${meta ? ` (${meta})` : ''}`}>
            <div className="composer-att-thumb">
              {att.previewUrl ? (
                <img src={att.previewUrl} alt={label} />
              ) : (
                <Icon name="image" className="ico-xs" />
              )}
            </div>
            <div className="composer-att-copy">
              <span className="composer-att-name">{label}</span>
              {meta && <span className="composer-att-meta">{meta}</span>}
            </div>
            <button
              type="button"
              disabled={disabled}
              className="composer-att-remove"
              aria-label={`移除附件 ${label}`}
              title="移除附件"
              onClick={() => onRemove(idx)}
            >
              <Icon name="x" className="ico-xs" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function ChatComposer({
  ref, draft: initialDraft, onDraft: saveDraft, context, recipients, fixedRecipient, touchedFiles, targetModelName, defaultTarget, placeholder,
  commandsOnly, disconnected, busy = false, resetDirectedTargetAfterSend = true, routing, workspacePath, onError, onCommand, onSend, onStop,
}: ChatComposerProps) {
  const [draft, setDraft] = useState(initialDraft);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const onDraft = (value: Draft) => {
    // Lock the default on the first draft payload, including attachment-only messages.
    const hasContent = Boolean(value.text || value.attachments?.length || value.replyTo);
    if (hasContent && !value.targetIds) {
      value = { ...value, targetIds: [defaultTarget], autoTarget: true };
    } else if (!hasContent && value.autoTarget) {
      value = { ...value, targetIds: undefined, autoTarget: false };
    }
    draftRef.current = value;
    setDraft(value);
    saveDraft(value);
  };
  const text = draft?.text ?? '';
  const attachments = draft?.attachments ?? [];
  const replyTo = draft?.replyTo;
  const targets = draft?.targetIds ?? [defaultTarget];
  const selectedRecipients = targets.map((id) => fixedRecipient ?? recipients?.find((m) => m.id === id));
  const recipient = selectedRecipients[0];
  const multi = targets.length > 1;
  const missingTarget = Boolean(recipients && selectedRecipients.includes(undefined));
  const targetNames = selectedRecipients.map((m, i) => m?.label ?? `${targets[i]}（已离开）`).join('、');
  const replyIdentityRecipient = replyTo
    ? recipients?.find((m) => m.id === replyTo.senderId)
    : undefined;
  const [picker, setPicker] = useState<'members' | 'commands' | 'actions' | 'dismissed' | null>(null);
  const [cursorIdx, setCursorIdx] = useState<number>(() => text.length);
  const [highlight, setHighlight] = useState(0);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const { area, details, input } = useComposerSize(text);
  const list = useRef<HTMLDivElement>(null);
  const actionsOpen = picker === 'actions';
  const isDirectedNonDefault = Boolean(recipients && (multi || targets[0] !== defaultTarget));

  // Toolbar commands can run without discarding the message already in the editor.
  const commandText = picker === 'commands' && !text.startsWith('/') ? '/' : text;
  const { profiles, recentRuns, limits, resources, pluginCommands } = context;
  const commands = useMemo(() => {
    if (picker && picker !== 'commands') return [];
    return buildSlashSuggestions(commandText, { profiles, recentRuns, limits, resources, pluginCommands });
  }, [picker, commandText, profiles, recentRuns, limits, resources, pluginCommands]);

  const effectiveCursor = Math.min(text.length, Math.max(0, cursorIdx));
  const cursorTrigger = !picker && !text.startsWith('/')
    ? extractCursorTriggerQuery(text, effectiveCursor)
    : null;

  const mentionTrigger = recipients && cursorTrigger?.trigger === '@' ? cursorTrigger : null;
  const fileTrigger = touchedFiles && touchedFiles.length > 0 && cursorTrigger?.trigger === '#' ? cursorTrigger : null;

  const mentionQuery = mentionTrigger?.query.toLowerCase();
  const members = picker === 'members' || mentionTrigger
    ? recipients?.filter((m) => !mentionQuery || m.aliases.some((a) => a.toLowerCase().includes(mentionQuery))) ?? []
    : [];

  const fileQuery = fileTrigger?.query.toLowerCase();
  const files = useMemo(() => {
    if (!fileTrigger || !touchedFiles) return [];
    return touchedFiles
      .filter((f) => !fileQuery || f.path.toLowerCase().includes(fileQuery) || f.name.toLowerCase().includes(fileQuery))
      .slice(0, 20);
  }, [fileTrigger, fileQuery, touchedFiles]);

  const count = commands.length + members.length + files.length;
  const open = count > 0;
  const selected = Math.min(highlight, Math.max(0, count - 1));
  const isSlash = text.trim().startsWith('/');
  const hasPayload = Boolean(text.trim()) || (!isSlash && (attachments.length > 0 || Boolean(replyTo)));
  const targetWarning = missingTarget ? '成员已离开，请重选' : !targets.length ? '请选择收件人' : '';
  const canMessage = !commandsOnly && !disconnected && !busy && !sending;
  const dropTarget = canMessage && !targetWarning && !text && !attachments.length && !replyTo
    ? JSON.stringify(targets) : null;
  const liveDropTarget = useRef(dropTarget);
  useLayoutEffect(() => { liveDropTarget.current = dropTarget; }, [dropTarget]);
  const { canAttach, dragOver, dragHandlers, onPaste, staging, pickImage } = useComposerFiles({
    area, routing, workspacePath, disabled: !canMessage, imageCount: attachments.length,
    onReady: addFiles, onError,
  });
  const canSend = !sending && !staging && !busy && hasPayload && (isSlash || (canMessage && !targetWarning));

  const effectiveModelName = selectedRecipients.map((m) => m?.modelName || targetModelName).find(isLikelyTextOnlyModel);
  const showVisionHint = attachments.length > 0 && effectiveModelName;

  const currentCommand = commands.findIndex((c) => c.current);
  useLayoutEffect(() => {
    setHighlight(Math.max(0, currentCommand));
  }, [currentCommand, commandText, picker, mentionQuery, fileQuery]);

  useLayoutEffect(() => {
    list.current?.children[selected]?.scrollIntoView({ block: 'nearest' });
  }, [selected, open]);

  useEffect(() => {
    if (!open && !actionsOpen) return;
    const close = (event: PointerEvent) => {
      if (!area.current?.contains(event.target as Node)) setPicker('dismissed');
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open, actionsOpen]);

  function addFiles(images: StagedDraftAttachment[], paths: string[], drop: boolean) {
    const current = draftRef.current;
    const cur = current ?? { text: '' };
    if (paths.length && cur.text.trimStart().startsWith('/')) {
      images.forEach(releasePreview);
      onError?.('请先完成斜杠命令，再拖入文件。');
      return;
    }
    const merged = [...(cur.attachments ?? [])];
    for (const image of images) {
      if (merged.some(item => item.uri === image.uri)) releasePreview(image);
      else merged.push(image);
    }
    const next: Draft = {
      ...cur,
      text: [cur.text, ...paths.map(path => `文件：${path}`)].filter(Boolean).join('\n'),
      attachments: merged.length ? merged : undefined,
    };
    // Keep the draft for retry. Never send edits made while the file was being prepared.
    onDraft(next);
    setPicker('dismissed');
    input.current?.focus();
    if (drop && current === draft && dropTarget && dropTarget === liveDropTarget.current) {
      void submit(next);
    }
  }

  function removeAttachment(idx: number) {
    const cur = draftRef.current ?? { text: '' };
    const removed = cur.attachments?.[idx];
    if (removed) releasePreview(removed);
    const next = (cur.attachments ?? []).filter((_, i) => i !== idx);
    onDraft({ ...cur, attachments: next.length ? next : undefined });
  }

  function clearReplyQuote() {
    const cur = draftRef.current ?? { text: '' };
    onDraft({ ...cur, replyTo: undefined });
    input.current?.focus();
  }

  function selectMember(id: string, toggle = false) {
    if (sending) return;
    const cur = draftRef.current ?? { text: '' };
    const curText = cur.text ?? '';
    let nextText = curText;
    let nextCursor = effectiveCursor;
    if (mentionTrigger) {
      const before = curText.slice(0, mentionTrigger.startIdx);
      const after = curText.slice(mentionTrigger.endIdx);
      nextText = `${before}${after}`;
      nextCursor = before.length;
    }
    const targetIds = !toggle
      ? [id]
      : targets.includes(id)
        ? targets.filter((target) => target !== id)
        : [...targets, id];
    onDraft({ ...cur, text: nextText, targetIds, autoTarget: false });
    setCursorIdx(nextCursor);
    setPicker(toggle ? 'members' : 'dismissed');
    requestAnimationFrame(() => {
      const el = input.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  }

  function selectFile(filePath: string) {
    if (sending || !fileTrigger) return;
    const cur = draftRef.current ?? { text: '' };
    const curText = cur.text ?? '';
    const before = curText.slice(0, fileTrigger.startIdx);
    const after = curText.slice(fileTrigger.endIdx);
    const insertion = `${filePath}${after.startsWith(' ') ? '' : ' '}`;
    const nextText = `${before}${insertion}${after}`;
    const nextCursor = before.length + insertion.length;
    onDraft({ ...cur, text: nextText });
    setCursorIdx(nextCursor);
    setPicker('dismissed');
    requestAnimationFrame(() => {
      const el = input.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  }

  function quoteReply(replyRef: ReplyQuoteRef, targetId: string | undefined) {
    if (sending) return;
    const cur = draftRef.current ?? { text: '' };
    setPicker('dismissed');
    onDraft({
      ...cur,
      replyTo: replyRef,
      ...(recipients && targetId ? { targetIds: [targetId], autoTarget: false } : {}),
    });
    requestAnimationFrame(() => input.current?.focus());
  }

  useImperativeHandle(ref, () => ({ mention: selectMember, quoteReply }));

  async function pickCommand(item: SlashSuggestion, complete = false) {
    if (sending) return;
    input.current?.focus();
    if (complete || item.insertOnly) {
      const next = `${item.value.trimEnd()} `;
      onDraft({ ...draft, text: next });
      setCursorIdx(next.length);
      setPicker(null);
      return;
    }
    setSending(true);
    setPicker('dismissed');
    if (text.startsWith('/')) onDraft({ ...draft, text: '' });
    try {
      await onCommand(item.value);
    } finally {
      setSending(false);
    }
  }

  async function submit(message: Draft) {
    const trimmed = message.text.trim();
    const outgoingText = message.replyTo && !trimmed.startsWith('/')
      ? formatOutgoingReplyQuote(message.replyTo, trimmed)
      : trimmed;
    setSending(true);
    setPicker(null);
    input.current?.focus();
    try {
      if (trimmed.startsWith('/')) {
        onDraft({ ...message, text: '' });
        await onCommand(trimmed);
      } else if (await onSend(outgoingText, targets, stripPreviewFields(message.attachments))) {
        message.attachments?.forEach(releasePreview);
        onDraft({
          text: '',
          targetIds: resetDirectedTargetAfterSend || message.autoTarget ? undefined : message.targetIds,
        });
      }
    } finally {
      setSending(false);
    }
  }

  function send() {
    if (canSend && draft) void submit(draft);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const enter = e.key === 'Enter' && !e.shiftKey;
    if (open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      setHighlight((selected + count + (e.key === 'ArrowDown' ? 1 : -1)) % count);
    } else if (open && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setPicker('dismissed');
    } else if (members.length && e.key === ' ' && (picker === 'members' || e.ctrlKey)) {
      e.preventDefault();
      if (!e.repeat) selectMember(members[selected]!.id, true);
    } else if (picker === 'members' && e.key === 'Tab') {
      setPicker('dismissed');
    } else if (open && (e.key === 'Tab' || enter)) {
      e.preventDefault();
      if (commands.length && selected < commands.length) {
        void pickCommand(commands[selected]!, e.key === 'Tab');
      } else if (members.length && selected - commands.length < members.length) {
        selectMember(members[selected - commands.length]!.id);
      } else if (files.length) {
        const f = files[selected - commands.length - members.length];
        if (f) selectFile(f.path);
      }
    } else if (e.key === 'Escape' && replyTo && !sending && !actionsOpen) {
      e.preventDefault();
      clearReplyQuote();
    } else if (enter) {
      e.preventDefault();
      send();
    }
  }

  const waiting = selectedRecipients.filter((m) => m?.waitingForPeers);
  const routingNote = waiting.length
    ? `${multi ? `${waiting.length} 位收件人` : '对方'}正在等待队友，消息只入邮箱，不解除等待`
    : recipient?.canDirectReply === false && !multi ? '发送后，对方可直接回复你' : '';

  const popupAriaLabel = commands.length
    ? '斜杠命令候选'
    : files.length
      ? '选择工作区文件'
      : '选择发送对象';

  return (
    <div
      className={`inbar message-composer ${isDirectedNonDefault ? 'is-directed' : ''} ${dragOver ? 'is-dragover' : ''}`}
      ref={area}
      {...dragHandlers}
      onKeyDown={e => {
        if (actionsOpen && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setPicker('dismissed');
          input.current?.focus();
        }
      }}
    >
      {dragOver && (
        <div className="composer-drop-hint" role="status">
          <span>{dropTarget ? `松开发送给 ${targetNames}` : '松开加入草稿'}</span>
        </div>
      )}
      {open && (
        <div className={commands.length ? 'cmd-popup' : 'mention-popup'}>
          <div ref={list} className="cmd-popup-list" role="listbox" id="chat-suggestions" aria-label={popupAriaLabel}
            aria-multiselectable={members.length ? true : undefined}>
            {commands.map((item, i) => (
              <button
                type="button" role="option" aria-selected={i === selected} id={`suggestion-${i}`}
                key={item.value} className={`cmd-item ${i === selected ? 'hi' : ''}`}
                onMouseMove={() => setHighlight(i)} onMouseDown={(e) => e.preventDefault()}
                onClick={() => void pickCommand(item)}
              >
                <span className="cmd-name">{item.label}</span>
                {item.argHint && <span className="cmd-arg">{item.argHint}</span>}
                <span className="cmd-desc">{item.desc}</span>
                {item.badge && <span className="tagv">{item.badge}</span>}
                {item.current && <Icon name="check" className="ico acc" />}
              </button>
            ))}
            {members.map((m, idx) => {
              const i = commands.length + idx;
              return (
                <button
                  type="button" role="option" tabIndex={-1} aria-selected={targets.includes(m.id)} id={`suggestion-${i}`}
                  key={m.id} className={`mention-item ${i === selected ? 'on' : ''}`}
                  onMouseMove={() => setHighlight(i)} onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => selectMember(m.id, Boolean((e.target as Element).closest('.recipient-check')))}
                  onContextMenu={(e) => { e.preventDefault(); selectMember(m.id, true); }}
                >
                  <span className="recipient-check" title="勾选或取消，不影响其他收件人" aria-hidden="true">{targets.includes(m.id) && <Icon name="check" className="ico-xs" />}</span>
                  <Avatar face={m.face} cls={m.cls} sm />
                  <IdentityTag
                    identity={recipientIdentity(m)}
                    showAt
                    showAvatar={false}
                    className="mention-pick-chip"
                    title={`@${m.label}`}
                  />
                  <span className="cmd-desc">{m.desc}</span>
                </button>
              );
            })}
            {files.map((f, idx) => {
              const i = commands.length + members.length + idx;
              return (
                <button
                  type="button" role="option" aria-selected={i === selected} id={`suggestion-${i}`}
                  key={f.path} className={`mention-item ${i === selected ? 'on' : ''}`}
                  onMouseMove={() => setHighlight(i)} onMouseDown={(e) => e.preventDefault()}
                  onClick={() => selectFile(f.path)}
                >
                  <Icon name="file" className="ico-xs" />
                  <span className="mention-label mono">#{f.name}</span>
                  <span className="cmd-desc mono">{f.path}</span>
                  <span className="tagv">{f.op}</span>
                </button>
              );
            })}
          </div>
          {members.length ? (
            <div className="cmd-popup-foot recipient-help" id="recipient-help">
              <strong>左键单选 · 右键多选</strong>
              点击方框增减 · ↑↓ 移动 · Enter 单选 · {mentionTrigger ? 'Ctrl+空格' : '空格'} 多选 · Esc 关闭
            </div>
          ) : (
            <div className="cmd-popup-foot">
              ↑↓ 选择 · {commands.length ? 'Tab 补全 · Enter 执行' : 'Tab / Enter 插入路径'} · Esc 关闭
            </div>
          )}
        </div>
      )}
      <div className="composer-details" ref={details}>
        {replyTo && (
          <div className="composer-reply-bar">
            <div className="reply-bar-main">
              {replyIdentityRecipient ? (
                <IdentityTag
                  identity={recipientIdentity(replyIdentityRecipient)}
                  showAt
                  className="reply-bar-chip"
                  title={`回复 @${replyTo.senderName}`}
                />
              ) : (
                <span className="reply-bar-author">
                  回复 @{replyTo.senderName}
                </span>
              )}
              <span className="reply-bar-text">{replyTo.excerpt || '[图片]'}</span>
            </div>
            <button
              type="button"
              className="reply-bar-close"
              disabled={sending} onClick={clearReplyQuote}
              title="取消引用回复"
              aria-label="取消引用回复"
            >
              ×
            </button>
          </div>
        )}
        {routingNote && !isSlash && !targetWarning && !disconnected && (
          <div className="composer-route-note" role="note">{routingNote}</div>
        )}
        <ComposerAttachmentStrip
          attachments={attachments}
          disabled={sending || staging}
          onRemove={removeAttachment}
        />
        {showVisionHint && (
          <div className="composer-vision-hint" role="note">
            <Icon name="info" className="ico-xs" />
            <span>提示：当前目标绑定的模型（{effectiveModelName}）可能为纯文本模型，若不支持多模态图片可切换视觉模型。</span>
          </div>
        )}
        {staging && <div className="composer-route-note" role="status">正在添加文件…</div>}
      </div>
      <div className="composer-line">
        {recipients && (
          <div className="composer-recipient-row">
            <button type="button" disabled={sending} className="composer-recipient" aria-haspopup="listbox"
              aria-expanded={members.length > 0} aria-label={targetWarning || `发给 ${targetNames}`}
              title={`切换发送对象（左键单选 · 右键多选）${targetNames ? `：${targetNames}` : ''}`}
              onClick={() => { setPicker(members.length ? 'dismissed' : 'members'); input.current?.focus(); }}>
              {targetWarning ? (
                <span className="recipient-warning">{targetWarning}</span>
              ) : recipient && (
                <IdentityTag identity={recipientIdentity(recipient)} showAt className="composer-recipient-chip" />
              )}
              {multi && <span className="recipient-count">+{targets.length - 1}</span>}
            </button>
            {isDirectedNonDefault && <button type="button" className="mention-reset-btn" title="恢复默认发送对象"
              disabled={sending} aria-label="恢复默认发送对象" onClick={() => {
                onDraft({ ...draft, text, targetIds: undefined, autoTarget: false });
                setPicker('dismissed');
                input.current?.focus();
              }}>
              <Icon name="x" className="ico-xs" />
            </button>}
          </div>
        )}
        <textarea
          ref={input} rows={1} value={text} readOnly={sending}
          aria-label="输入消息" aria-controls={open ? 'chat-suggestions' : undefined}
          aria-activedescendant={open ? `suggestion-${selected}` : undefined}
          aria-describedby={members.length ? 'recipient-help' : undefined}
          placeholder={multi ? `同时发给 ${targets.length} 位成员` : placeholder ?? '输入消息，或拖入文件发送'}
          onPaste={onPaste}
          onSelect={(e) => setCursorIdx(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
          onClick={(e) => {
            if (picker === 'members' || actionsOpen) setPicker('dismissed');
            setCursorIdx(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
          }}
          onKeyUp={(e) => setCursorIdx(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
          onChange={(e) => {
            const val = e.target.value;
            // Commit a typed or pasted @prefix to the visible draft, never reroute at send time.
            if (recipients && (!draft?.targetIds || draft.autoTarget) && /^\s*@\S+\s/.test(val)) {
              const { targetId } = parseLeadingMention(val, recipients);
              const body = val.replace(/^\s*@\S+\s+/, '');
              if (targetId && !body.startsWith('/')) {
                onDraft({ ...draft, text: body, targetIds: [targetId], autoTarget: false });
                setCursorIdx(body.length);
                setPicker('dismissed');
                return;
              }
            }
            setCursorIdx(e.target.selectionStart ?? val.length);
            onDraft({ ...draft, text: val });
            setPicker(null);
          }}
          onKeyDown={onKeyDown}
        />
        <div className="composer-tools">
          <button
            type="button" className={`slash-btn ${actionsOpen ? 'on' : ''}`} disabled={sending}
            aria-label="更多操作" title="更多操作" aria-expanded={actionsOpen}
            onClick={() => setPicker(actionsOpen ? 'dismissed' : 'actions')}
          >
            <Icon name="plus" />
          </button>
          {actionsOpen && (
            <div className="composer-actions">
              <button type="button" title="斜杠命令 (/)" aria-label="命令" onClick={() => {
                setPicker('commands');
                input.current?.focus();
              }}>
                <Icon name="slash" /> 命令
              </button>
              {!commandsOnly && (
                <button type="button" disabled={!canAttach} aria-label="添加图片附件" title="也可直接粘贴图片" onClick={() => {
                  setPicker('dismissed');
                  input.current?.focus();
                  void pickImage();
                }}>
                  <Icon name="image" /> 添加图片
                </button>
              )}
            </div>
          )}
          {onStop && (
            <button
              type="button"
              className="stop-pill" disabled={stopping} aria-label="停止" title="停止"
              onClick={async () => {
                if (stopping) return;
                setStopping(true);
                try { await onStop(); } finally { setStopping(false); }
              }}
            >
              <Icon name="stop" />
            </button>
          )}
          <button type="button" className="send-pill" aria-label="发送" title="发送 (Enter) · Shift+Enter 换行"
            disabled={!canSend} onClick={send}>
            <Icon name="send" />
          </button>
        </div>
      </div>
    </div>
  );
}

interface AnswerComposerProps {
  name: string;
  choices: { key: string; label: string }[];
  selected: string;
  note: string;
  attachments?: StagedDraftAttachment[];
  routing?: SessionRoutingOptions;
  workspacePath?: string;
  onError?: (message: string) => void;
  onSelect: (key: string) => void;
  onNote: (value: string) => void;
  onAttachments?: (next: StagedDraftAttachment[]) => void;
  onSend: () => void | Promise<void>;
}

export function AnswerComposer({
  name, choices, selected, note, attachments = [], routing, workspacePath, onError, onSelect, onNote, onAttachments, onSend,
}: AnswerComposerProps) {
  const [sending, setSending] = useState(false);
  const [staging, setStaging] = useState(false);
  const input = useAnswerSize(note, 140);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const canSend = !sending && !staging && (!!selected || !!note.trim() || attachments.length > 0);
  const send = async () => {
    if (!canSend) return;
    setSending(true);
    try {
      await onSend();
    } finally {
      setSending(false);
    }
  };

  async function handleAttachClick() {
    if (!onAttachments || sending || staging) return;
    if (isTauriRuntime()) {
      setStaging(true);
      try {
        const paths = await transport.pickImageFiles(workspacePath);
        if (paths.length) {
          const staged = await stageDesktopImagePaths(paths, routing);
          onAttachments([...attachments, ...staged].slice(0, 12));
        }
      } catch (err) {
        onError?.(err instanceof Error ? err.message : String(err));
      } finally {
        setStaging(false);
      }
      return;
    }
    fileInputRef.current?.click();
  }

  return (
    <div className="inbar answer-card">
      <div className="answer-lead">
        <Icon name="reply" />
        <strong>回复 {name}</strong>
      </div>
      {choices.length > 0 && (
        <div className="choices">
          {choices.map(({ key, label }) => (
            <button
              type="button" key={key} aria-pressed={selected === key} disabled={sending}
              className={`choice ${selected === key ? 'on' : ''}`}
              onClick={() => onSelect(key)}
            >
              <kbd>{key}</kbd> {label}
              {selected === key && <Icon name="check" />}
            </button>
          ))}
        </div>
      )}
      {onAttachments && (
        <ComposerAttachmentStrip
          attachments={attachments}
          disabled={sending || staging}
          onRemove={(idx) => onAttachments(attachments.filter((_, i) => i !== idx))}
        />
      )}
      <div className="answer-foot">
        {onAttachments && (
          <>
            <button
              type="button"
              className={`slash-btn ${attachments.length ? 'on' : ''}`}
              disabled={sending || staging}
              title="添加图片附件（也可粘贴图片）"
              onClick={() => void handleAttachClick()}
            >
              <Icon name="image" /> {staging ? '…' : attachments.length ? `${attachments.length}` : ''}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              multiple
              hidden
              onChange={(e) => {
                const files = e.target.files ? Array.from(e.target.files) : [];
                e.target.value = '';
                if (!files.length || !onAttachments) return;
                setStaging(true);
                void stageDesktopImageBlobs(files.map((f) => ({ blob: f, name: f.name })), routing)
                  .then((staged) => onAttachments([...attachments, ...staged].slice(0, 12)))
                  .catch((err) => onError?.(err instanceof Error ? err.message : String(err)))
                  .finally(() => setStaging(false));
              }}
            />
          </>
        )}
        <textarea
          ref={input} rows={1} value={note} readOnly={sending}
          aria-label={`回复 ${name}`}
          placeholder={selected ? '补充说明（可选，支持粘贴图片）' : '输入你的回复（支持粘贴图片）…'}
          onPaste={(e) => {
            if (!onAttachments || sending || staging) return;
            const items = Array.from(e.clipboardData?.items ?? []);
            const blobs: Array<{ blob: Blob; name?: string }> = [];
            for (const it of items) {
              if (it.kind === 'file' && it.type.startsWith('image/')) {
                const f = it.getAsFile();
                if (f) blobs.push({ blob: f, name: f.name || `clipboard-${Date.now()}.png` });
              }
            }
            if (!blobs.length) return;
            e.preventDefault();
            setStaging(true);
            void stageDesktopImageBlobs(blobs, routing)
              .then((staged) => onAttachments([...attachments, ...staged].slice(0, 12)))
              .catch((err) => onError?.(err instanceof Error ? err.message : String(err)))
              .finally(() => setStaging(false));
          }}
          onChange={(e) => onNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button className="answer-send" disabled={!canSend} onClick={() => void send()}>
          发送 <Icon name="send" />
        </button>
      </div>
    </div>
  );
}
