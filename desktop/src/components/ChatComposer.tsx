import React, { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  extractCursorTriggerQuery,
  formatOutgoingReplyQuote,
  parseLeadingMention,
  type MentionCandidate,
  type ReplyQuoteRef,
} from '../lib/chatModel';
import type { TouchedFileEntry } from '../lib/format';
import { formatAttachmentBytes, prepareImageForUpload } from '../lib/imageResize';
import { buildSlashSuggestions, type SlashSuggestion, type SlashSuggestionContext } from '../lib/slashCommands';
import { isTauriRuntime, transport, type SessionRoutingOptions } from '../lib/transport';
import type { AttachmentRef, StagedDraftAttachment } from '../types/bridge';
import { rememberDesktopAttachmentPreview } from './AttachmentCards';
import { Avatar } from './Avatar';
import { Icon } from './Icons';
import { IdentityTag } from './Mentions';
import type { MemberIdentity } from '../lib/mentions';

export interface Recipient extends MentionCandidate {
  face: string;
  cls: string;
  color: string;
  desc: string;
  canDirectReply?: boolean;
  waitingForPeers?: boolean;
  isLeader?: boolean;
  roleBadgeLabel?: string;
  modelName?: string;
}

/** Identity capsule data for the composer's @ picker, 发给 row and reply bar. */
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

const IMAGE_PATH_RE = /\.(?:png|jpe?g|gif|webp)$/i;
const LONG_PASTE_CHAR_THRESHOLD = 5120;
const TEXT_ONLY_MODEL_RE = /(?:deepseek-(?:chat|reasoner|r1|v3|coder)|qwq|qwen2\.5-coder|codestral|o1-mini|o3-mini|llama-3(?:\.[13])?-(?:8b|70b))/i;

function isLikelyTextOnlyModel(modelName?: string): boolean {
  if (!modelName) return false;
  if (/vl|vision|omni|multimodal/i.test(modelName)) return false;
  return TEXT_ONLY_MODEL_RE.test(modelName);
}

function useAutosize(value: string, maxHeight = 220) {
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

export async function stageDesktopImageBlobs(
  blobs: Array<{ blob: Blob; name?: string }>,
  routing?: SessionRoutingOptions,
): Promise<StagedDraftAttachment[]> {
  const out: StagedDraftAttachment[] = [];
  for (const item of blobs) {
    const prepared = await prepareImageForUpload(item.blob, { name: item.name });
    const previewUrl = URL.createObjectURL(prepared.blob);
    if (isTauriRuntime()) {
      const staged = await transport.stageAttachmentBlob(prepared.blob, {
        ...routing,
        name: prepared.name,
      });
      rememberDesktopAttachmentPreview(staged.uri, prepared.blob, routing?.workspaceKey);
      out.push({ ...staged, previewUrl });
    } else {
      const demoId = `demo-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.png`;
      out.push({
        id: demoId,
        kind: 'staged',
        uri: `attachment://${demoId}`,
        mime: prepared.mime,
        bytes: prepared.bytes.length,
        ...(prepared.width ? { width: prepared.width } : {}),
        ...(prepared.height ? { height: prepared.height } : {}),
        name: prepared.name,
        previewUrl,
      });
    }
  }
  return out;
}

export async function stageDesktopImagePaths(
  paths: string[],
  routing?: SessionRoutingOptions,
): Promise<StagedDraftAttachment[]> {
  const out: StagedDraftAttachment[] = [];
  for (const filePath of paths) {
    if (!IMAGE_PATH_RE.test(filePath)) continue;
    const staged = await transport.stageAttachmentPath(filePath, routing);
    let previewUrl = '';
    try {
      const loaded = await transport.readAttachmentBlob(staged.uri, routing);
      previewUrl = URL.createObjectURL(loaded);
      rememberDesktopAttachmentPreview(staged.uri, loaded, routing?.workspaceKey);
    } catch {
      /* optional preview */
    }
    out.push({ ...staged, ...(previewUrl ? { previewUrl } : {}) });
  }
  return out;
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
  const [picker, setPicker] = useState<'members' | 'commands' | 'dismissed' | null>(null);
  const [cursorIdx, setCursorIdx] = useState<number>(() => text.length);
  const [highlight, setHighlight] = useState(0);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [staging, setStaging] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [longPasteNotice, setLongPasteNotice] = useState<{ lines: number; kb: string; collapsed: boolean } | null>(null);
  const isDirectedNonDefault = Boolean(recipients && (multi || targets[0] !== defaultTarget));
  const input = useAutosize(text, longPasteNotice?.collapsed ? 64 : 220);
  const area = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!text) setLongPasteNotice(null);
  }, [text]);

  // Toolbar commands can run without discarding the message already in the editor.
  const commandText = picker === 'commands' && !text.startsWith('/') ? '/' : text;
  const { profiles, recentRuns, limits, resources, pluginCommands } = context;
  const commands = useMemo(() => {
    if (picker === 'dismissed' || picker === 'members') return [];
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
  const canAttach = !commandsOnly && !disconnected && !sending && !staging;
  const canSend = !sending && !staging && !busy && hasPayload && (
    isSlash || (!disconnected && !commandsOnly && targets.length > 0 && !missingTarget)
  );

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
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!area.current?.contains(event.target as Node)) setPicker('dismissed');
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);

  function appendStagedAttachments(added: StagedDraftAttachment[]) {
    if (added.length === 0) return;
    const cur = draftRef.current ?? { text: '' };
    const existing = cur.attachments ?? [];
    const merged = [...existing];
    for (const item of added) {
      if (!merged.some((x) => x.uri === item.uri)) merged.push(item);
    }
    onDraft({ ...cur, attachments: merged.slice(0, 12) });
  }

  function removeAttachment(idx: number) {
    const cur = draftRef.current ?? { text: '' };
    const removed = cur.attachments?.[idx];
    if (removed?.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(removed.previewUrl);
    const next = (cur.attachments ?? []).filter((_, i) => i !== idx);
    onDraft({ ...cur, attachments: next.length ? next : undefined });
  }

  function clearReplyQuote() {
    const cur = draftRef.current ?? { text: '' };
    onDraft({ ...cur, replyTo: undefined });
    input.current?.focus();
  }

  // Listen for native Tauri drag-drop file paths when inside Tauri runtime
  useEffect(() => {
    if (!isTauriRuntime() || commandsOnly) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void (async () => {
      try {
        const { getCurrentWebview } = await import('@tauri-apps/api/webview');
        const off = await getCurrentWebview().onDragDropEvent(async (event) => {
          if (disposed) return;
          if (event.payload.type === 'enter' || event.payload.type === 'over') {
            setDragOver(true);
          } else if (event.payload.type === 'leave') {
            setDragOver(false);
          } else if (event.payload.type === 'drop') {
            setDragOver(false);
            const imgPaths = (event.payload.paths ?? []).filter((p) => IMAGE_PATH_RE.test(p));
            if (!imgPaths.length) return;
            setStaging(true);
            try {
              const staged = await stageDesktopImagePaths(imgPaths, routing);
              appendStagedAttachments(staged);
              input.current?.focus();
            } catch (err) {
              onError?.(err instanceof Error ? err.message : String(err));
            } finally {
              setStaging(false);
            }
          }
        });
        if (disposed) off();
        else unlisten = off;
      } catch {
        /* ignore when webview drag-drop API is unavailable */
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [commandsOnly, defaultTarget, routing?.sessionKey, routing?.workspaceKey]);

  async function handleAttachButtonClick() {
    if (!canAttach) return;
    if (isTauriRuntime()) {
      setStaging(true);
      try {
        const paths = await transport.pickImageFiles(workspacePath);
        if (paths.length > 0) {
          const staged = await stageDesktopImagePaths(paths, routing);
          appendStagedAttachments(staged);
          input.current?.focus();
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

  async function handleBrowserFiles(filesList: FileList | File[]) {
    const listArr = Array.from(filesList).filter((f) => f.type.startsWith('image/') || IMAGE_PATH_RE.test(f.name));
    if (listArr.length === 0) return;
    setStaging(true);
    try {
      const staged = await stageDesktopImageBlobs(
        listArr.map((file) => ({ blob: file, name: file.name })),
        routing,
      );
      appendStagedAttachments(staged);
      input.current?.focus();
    } catch (err) {
      onError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setStaging(false);
    }
  }

  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageBlobs: Array<{ blob: Blob; name?: string }> = [];
    if (canAttach) {
      for (const item of items) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) imageBlobs.push({ blob: file, name: file.name || `clipboard-${Date.now()}.png` });
        }
      }
    }
    if (imageBlobs.length > 0) {
      e.preventDefault();
      setStaging(true);
      void stageDesktopImageBlobs(imageBlobs, routing)
        .then((staged) => {
          appendStagedAttachments(staged);
        })
        .catch((err) => {
          onError?.(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          setStaging(false);
        });
      return;
    }

    const hasAnyFiles = (e.clipboardData?.files?.length ?? 0) > 0;
    const pastedText = e.clipboardData?.getData('text/plain') ?? '';
    if (!hasAnyFiles && pastedText.length >= LONG_PASTE_CHAR_THRESHOLD) {
      const lineCount = pastedText.split(/\r?\n/).length;
      const kb = (new Blob([pastedText]).size / 1024).toFixed(1);
      setLongPasteNotice({ lines: lineCount, kb, collapsed: true });
    }
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    if (!canAttach) return;
    const droppedFiles = e.dataTransfer?.files;
    if (!droppedFiles || droppedFiles.length === 0) return;
    const hasImages = Array.from(droppedFiles).some((f) => f.type.startsWith('image/') || IMAGE_PATH_RE.test(f.name));
    if (!hasImages) return;
    e.preventDefault();
    setDragOver(false);
    void handleBrowserFiles(droppedFiles);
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

  async function send() {
    if (!canSend) return;
    const trimmed = text.trim();
    const outgoingText = draft?.replyTo && !trimmed.startsWith('/')
      ? formatOutgoingReplyQuote(draft.replyTo, trimmed)
      : trimmed;
    setSending(true);
    setPicker(null);
    input.current?.focus();
    try {
      if (trimmed.startsWith('/')) {
        onDraft({ ...draft, text: '' });
        setLongPasteNotice(null);
        await onCommand(trimmed);
      } else if (await onSend(outgoingText, targets, stripPreviewFields(attachments))) {
        setLongPasteNotice(null);
        for (const att of attachments) if (att.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(att.previewUrl);
        onDraft({
          text: '',
          targetIds: resetDirectedTargetAfterSend || draft?.autoTarget ? undefined : draft?.targetIds,
        });
      }
    } finally {
      setSending(false);
    }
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
    } else if (e.key === 'Escape' && replyTo) {
      e.preventDefault();
      clearReplyQuote();
    } else if (enter) {
      e.preventDefault();
      void send();
    }
  }

  const targetWarning = missingTarget ? '成员已离开，请重选' : !targets.length ? '请选择收件人' : '';
  function composerHint() {
    if (disconnected) return '正在准备运行环境 · 草稿已保留';
    if (dragOver) return '松开以添加图片附件';
    if (targetWarning) return targetWarning;
    if (!isDirectedNonDefault) return 'Enter 发送 · Shift+Enter 换行 · 支持 @成员 / #文件 / 粘贴图片';
    return resetDirectedTargetAfterSend ? '发送后恢复默认对象' : '发送后保留收件人';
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
      className={`inbar ${isDirectedNonDefault ? 'is-directed' : ''} ${dragOver ? 'is-dragover' : ''}`}
      ref={area}
      onDragOver={(e) => {
        if (canAttach && Array.from(e.dataTransfer?.types ?? []).includes('Files')) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false);
      }}
      onDrop={handleDrop}
    >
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
              const badgeLabel = m.roleBadgeLabel ?? (m.isLeader ? '领队' : m.canDirectReply ? '直连' : m.canDirectReply === false ? '内部邮箱' : undefined);
              const badgeTone = m.isLeader ? 'leader' : m.canDirectReply ? 'direct' : 'internal';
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
                  {badgeLabel && (
                    <span className={`chat-role-badge is-${badgeTone}`}>{badgeLabel}</span>
                  )}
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
      {replyTo && (
        <div
          className="composer-reply-bar"
          style={replyTo.senderColor ? ({ '--reply-bar-color': replyTo.senderColor, borderLeftColor: replyTo.senderColor } as React.CSSProperties) : undefined}
        >
          <div className="reply-bar-main">
            {replyIdentityRecipient ? (
              <IdentityTag
                identity={recipientIdentity(replyIdentityRecipient)}
                showAt
                className="reply-bar-chip"
                title={`回复 @${replyTo.senderName}`}
              />
            ) : (
              <span className="reply-bar-author" style={replyTo.senderColor ? { color: replyTo.senderColor } : undefined}>
                回复 @{replyTo.senderName}
              </span>
            )}
            <span className="reply-bar-text">{replyTo.excerpt || '[图片]'}</span>
          </div>
          <button
            type="button"
            className="reply-bar-close"
            onClick={clearReplyQuote}
            title="取消引用回复"
            aria-label="取消引用回复"
          >
            ×
          </button>
        </div>
      )}
      {recipients && (
        <div className="composer-recipient-row">
          <span>发给</span>
          <button type="button" disabled={sending} className="composer-recipient" aria-haspopup="listbox"
            aria-expanded={members.length > 0} title={`切换发送对象（左键单选 · 右键多选）${targetNames ? `：${targetNames}` : ''}`}
            onClick={() => { setPicker(members.length ? 'dismissed' : 'members'); input.current?.focus(); }}>
            {multi && <span className="recipient-count">{targets.length} 人</span>}
            {targetWarning ? (
              <span className="recipient-warning">{targetWarning}</span>
            ) : (
              <span className="composer-recipient-chips">
                {targets.map((id, index) => {
                  const member = selectedRecipients[index];
                  return member ? (
                    <IdentityTag
                      key={id}
                      identity={recipientIdentity(member)}
                      className="composer-recipient-chip"
                      title={`@${member.label}`}
                    />
                  ) : (
                    <span key={id} className="composer-recipient-missing">{id}（已离开）</span>
                  );
                })}
              </span>
            )}
            <Icon name="down" className="ico-xs" />
          </button>
          {isDirectedNonDefault && <button type="button" className="mention-reset-btn" title="恢复默认发送对象"
            disabled={sending} aria-label="恢复默认发送对象" onClick={() => {
              onDraft({ ...draft, text, targetIds: undefined, autoTarget: false });
              setPicker('dismissed');
              input.current?.focus();
            }}>
            <Icon name="x" className="ico-xs" />
          </button>}
          <span className="composer-target-lock" aria-live="polite">
            {targetWarning ? '左键重选' : hasPayload ? '收件人已锁定' : '勾选可多选'}
          </span>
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
        <div
          className="composer-vision-hint"
          role="note"
          style={{ fontSize: 11.5, color: 'var(--o)', display: 'flex', alignItems: 'center', gap: 6 }}
        >
          <Icon name="info" className="ico-xs" />
          <span>提示：当前目标绑定的模型（{effectiveModelName}）可能为纯文本模型，若不支持多模态图片可切换视觉模型。</span>
        </div>
      )}
      {longPasteNotice && (
        <div
          className="composer-long-paste-bar"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '4px 9px',
            borderRadius: 7,
            border: '1px solid var(--line2)',
            background: 'var(--elev)',
            fontSize: 11.5,
            color: 'var(--mute)',
          }}
        >
          <span>[已粘贴长文本 · {longPasteNotice.lines} 行 / {longPasteNotice.kb} KB]</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="inline-link"
              style={{ marginLeft: 0 }}
              onClick={() => setLongPasteNotice((prev) => (prev ? { ...prev, collapsed: !prev.collapsed } : null))}
            >
              {longPasteNotice.collapsed ? '展开编辑' : '紧凑折叠'}
            </button>
            <button
              type="button"
              className="inline-link"
              style={{ marginLeft: 0, color: 'var(--r)' }}
              onClick={() => {
                setLongPasteNotice(null);
                onDraft({ ...draft, text: '' });
                input.current?.focus();
              }}
            >
              清空
            </button>
          </div>
        </div>
      )}
      <textarea
        ref={input} rows={2} value={text} readOnly={sending}
        style={{ maxHeight: longPasteNotice?.collapsed ? 64 : 220, overflowY: 'auto' }}
        aria-label="输入消息" aria-controls={open ? 'chat-suggestions' : undefined}
        aria-activedescendant={open ? `suggestion-${selected}` : undefined}
        aria-describedby={members.length ? 'recipient-help' : undefined}
        placeholder={multi ? `同时发给 ${targets.length} 位成员` : placeholder ?? '输入消息（支持 @成员、#文件、粘贴/拖拽图片），或输入 / 使用命令'}
        onPaste={handlePaste}
        onSelect={(e) => setCursorIdx(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
        onClick={(e) => {
          if (picker === 'members') setPicker('dismissed');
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
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) void handleBrowserFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <div className="composer-tools">
        <button
          type="button" disabled={sending} className={`slash-btn ${commands.length ? 'on' : ''}`}
          aria-haspopup="listbox" aria-expanded={commands.length > 0} title="打开斜杠命令菜单 (/)"
          onClick={() => {
            setPicker(commands.length ? 'dismissed' : 'commands');
            input.current?.focus();
          }}
        >
          <Icon name="slash" /> 命令
        </button>
        {!commandsOnly && (
          <button
            type="button"
            disabled={!canAttach}
            className={`slash-btn ${attachments.length > 0 ? 'on' : ''}`}
            title="添加图片附件（也可 Ctrl+V 粘贴或直接拖拽图片）"
            aria-label="添加图片附件"
            onClick={() => void handleAttachButtonClick()}
          >
            <Icon name="image" /> {staging ? '处理中…' : attachments.length > 0 ? `图片 (${attachments.length})` : '图片'}
          </button>
        )}
        <span className="composer-hint">{composerHint()}</span>
        {onStop && (
          <button
            type="button"
            className="stop-pill"
            onClick={async () => {
              if (stopping) return;
              setStopping(true);
              try { await onStop(); } finally { setStopping(false); }
            }}
          >
            {stopping ? '停止中…' : '停止'}
          </button>
        )}
        <button className="send-pill" disabled={!canSend} onClick={() => void send()}>
          {sending ? '发送中…' : '发送'} <Icon name="send" />
        </button>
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
  onPreview?: () => void;
}

export function AnswerComposer({
  name, choices, selected, note, attachments = [], routing, workspacePath, onError, onSelect, onNote, onAttachments, onSend, onPreview,
}: AnswerComposerProps) {
  const [sending, setSending] = useState(false);
  const [staging, setStaging] = useState(false);
  const input = useAutosize(note, 140);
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
        {onPreview && (
          <button type="button" className="preview-btn" onClick={onPreview}>
            <Icon name="eye" /> 预览方案
          </button>
        )}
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
          ref={input} rows={1} value={note} readOnly={sending} id={onPreview ? 'demo-note' : undefined}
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
