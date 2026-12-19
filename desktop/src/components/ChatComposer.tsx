import React, { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { extractTrailingMentionQuery, parseLeadingMention, type MentionCandidate } from '../lib/chatModel';
import { formatAttachmentBytes, prepareImageForUpload, uint8ToBase64 } from '../lib/imageResize';
import { buildSlashSuggestions, type SlashSuggestion, type SlashSuggestionContext } from '../lib/slashCommands';
import { isTauriRuntime, transport, type SessionRoutingOptions } from '../lib/transport';
import type { AttachmentRef, StagedDraftAttachment } from '../types/bridge';
import { rememberDesktopAttachmentPreview } from './AttachmentCards';
import { Avatar } from './Avatar';
import { Icon } from './Icons';

export interface Recipient extends MentionCandidate {
  face: string;
  cls: string;
  color: string;
  desc: string;
  canDirectReply?: boolean;
}

export interface Draft {
  text: string;
  targetId?: string;
  autoTarget?: boolean;
  attachments?: StagedDraftAttachment[];
}

export interface ComposerHandle {
  mention: (id: string) => void;
}

interface ChatComposerProps {
  ref: React.Ref<ComposerHandle>;
  draft: Draft | undefined;
  onDraft: (draft: Draft) => void;
  context: SlashSuggestionContext;
  recipients?: Recipient[];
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
  onSend: (text: string, target: string, attachments?: AttachmentRef[]) => Promise<boolean>;
  onStop?: () => Promise<void>;
}

const IMAGE_PATH_RE = /\.(?:png|jpe?g|gif|webp)$/i;

function useAutosize(value: string) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);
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
    const base64 = uint8ToBase64(prepared.bytes);
    const previewUrl = `data:${prepared.mime};base64,${base64}`;
    if (isTauriRuntime()) {
      const staged = await transport.stageAttachmentBytes(base64, {
        ...routing,
        name: prepared.name,
      });
      rememberDesktopAttachmentPreview(staged.uri, previewUrl, routing?.workspaceKey);
      out.push({ ...staged, previewUrl });
    } else {
      // Demo / browser preview fallback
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
      const loaded = await transport.readAttachmentDataUrl(staged.uri, routing);
      previewUrl = loaded.dataUrl;
      rememberDesktopAttachmentPreview(staged.uri, previewUrl, routing?.workspaceKey);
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
  ref, draft: initialDraft, onDraft: saveDraft, context, recipients, defaultTarget, placeholder,
  commandsOnly, disconnected, busy = false, resetDirectedTargetAfterSend = true, routing, workspacePath, onError, onCommand, onSend, onStop,
}: ChatComposerProps) {
  const [draft, setDraft] = useState(initialDraft);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const onDraft = (value: Draft) => {
    draftRef.current = value;
    setDraft(value);
    saveDraft(value);
  };
  const text = draft?.text ?? '';
  const attachments = draft?.attachments ?? [];
  const target = draft?.targetId ?? defaultTarget;
  const recipient = recipients?.find((m) => m.id === target);
  const [picker, setPicker] = useState<'members' | 'commands' | 'dismissed' | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [staging, setStaging] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const isDirectedNonDefault = Boolean(recipients && target && target !== defaultTarget);
  const input = useAutosize(text);
  const area = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Toolbar commands can run without discarding the message already in the editor.
  const commandText = picker === 'commands' && !text.startsWith('/') ? '/' : text;
  const { profiles, recentRuns, limits, resources, pluginCommands } = context;
  const commands = useMemo(() => {
    if (picker === 'dismissed' || picker === 'members') return [];
    return buildSlashSuggestions(commandText, { profiles, recentRuns, limits, resources, pluginCommands });
  }, [picker, commandText, profiles, recentRuns, limits, resources, pluginCommands]);
  const mention = recipients && !picker && !text.startsWith('/') ? extractTrailingMentionQuery(text) : null;
  const query = mention?.query.toLowerCase();
  const members = picker === 'members' || mention
    ? recipients?.filter((m) => !query || m.aliases.some((a) => a.toLowerCase().includes(query))) ?? []
    : [];
  const count = commands.length + members.length;
  const open = count > 0;
  const selected = Math.min(highlight, count - 1);
  const isSlash = text.trim().startsWith('/');
  const hasPayload = Boolean(text.trim()) || (!isSlash && attachments.length > 0);
  const canAttach = !commandsOnly && !disconnected && !sending && !staging;
  const canSend = !sending && !staging && !busy && hasPayload && (
    isSlash || (!disconnected && !commandsOnly && (!recipients || !!recipient))
  );

  useLayoutEffect(() => {
    setHighlight(Math.max(0, commands.findIndex((c) => c.current)));
  }, [commands, query]);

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
    const next = (cur.attachments ?? []).filter((_, i) => i !== idx);
    onDraft({ ...cur, attachments: next.length ? next : undefined });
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
  }, [commandsOnly, routing?.sessionKey, routing?.workspaceKey]);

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

  async function handleBrowserFiles(files: FileList | File[]) {
    const listArr = Array.from(files).filter((f) => f.type.startsWith('image/') || IMAGE_PATH_RE.test(f.name));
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
    if (!canAttach) return;
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageBlobs: Array<{ blob: Blob; name?: string }> = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) imageBlobs.push({ blob: file, name: file.name || `clipboard-${Date.now()}.png` });
      }
    }
    if (imageBlobs.length === 0) return;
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
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    if (!canAttach) return;
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    const hasImages = Array.from(files).some((f) => f.type.startsWith('image/') || IMAGE_PATH_RE.test(f.name));
    if (!hasImages) return;
    e.preventDefault();
    setDragOver(false);
    void handleBrowserFiles(files);
  }

  function selectMember(id: string) {
    if (sending) return;
    const next = mention ? text.slice(0, mention.startIdx) : text;
    onDraft({ ...draft, text: next, targetId: id, autoTarget: false });
    setPicker('dismissed');
    input.current?.focus();
  }
  useImperativeHandle(ref, () => ({ mention: selectMember }));

  async function pickCommand(item: SlashSuggestion, complete = false) {
    if (sending) return;
    input.current?.focus();
    if (complete || item.insertOnly) {
      onDraft({ ...draft, text: `${item.value.trimEnd()} ` });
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
    const parsed = recipients ? parseLeadingMention(trimmed, recipients) : { cleanText: trimmed };
    setSending(true);
    setPicker(null);
    input.current?.focus();
    try {
      if (trimmed.startsWith('/')) {
        onDraft({ ...draft, text: '' });
        await onCommand(trimmed);
      } else if (await onSend(parsed.cleanText, parsed.targetId ?? target, stripPreviewFields(attachments))) {
        // Respect user preference: reset directed @recipient back to defaultTarget after send,
        // or preserve the manually chosen recipient when disabled.
        onDraft({
          text: '',
          targetId: resetDirectedTargetAfterSend ? undefined : draft?.targetId,
          attachments: undefined,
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
    } else if (open && (e.key === 'Tab' || enter)) {
      e.preventDefault();
      if (commands.length) void pickCommand(commands[selected]!, e.key === 'Tab');
      else selectMember(members[selected]!.id);
    } else if (enter) {
      e.preventDefault();
      void send();
    }
  }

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
          <div ref={list} className="cmd-popup-list" role="listbox" id="chat-suggestions"
            aria-label={commands.length ? '斜杠命令候选' : '选择发送对象'}>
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
            {members.map((m, i) => (
              <button
                type="button" role="option" aria-selected={i === selected} id={`suggestion-${i}`}
                key={m.id} className={`mention-item ${i === selected ? 'on' : ''}`}
                onMouseMove={() => setHighlight(i)} onMouseDown={(e) => e.preventDefault()}
                onClick={() => selectMember(m.id)}
              >
                <Avatar face={m.face} cls={m.cls} sm />
                <span className="mention-label" style={{ color: m.color }}>@{m.label}</span>
                <span className="cmd-desc">{m.desc}</span>
                {target === m.id && <Icon name="check" className="ico acc" />}
              </button>
            ))}
          </div>
          <div className="cmd-popup-foot">
            ↑↓ 选择 · {commands.length ? 'Tab 补全 · Enter 执行' : 'Enter 确认'} · Esc 关闭
          </div>
        </div>
      )}
      {recipients && (
        <div className="composer-recipient-row">
          <span>发给</span>
          <button type="button" disabled={sending} className="composer-recipient" aria-haspopup="listbox"
            aria-expanded={members.length > 0} title="切换发送对象"
            onClick={() => { setPicker(members.length ? 'dismissed' : 'members'); input.current?.focus(); }}>
            <span style={{ color: recipient?.color }}>{recipient?.label ?? '成员已离开，请重选'}</span>
            <Icon name="down" className="ico-xs" />
          </button>
          {isDirectedNonDefault && <button type="button" className="mention-reset-btn" title="恢复默认发送对象"
            aria-label="恢复默认发送对象" onClick={() => { onDraft({ ...draft, text, targetId: undefined }); input.current?.focus(); }}>
            <Icon name="x" className="ico-xs" />
          </button>}
          {(text || attachments.length > 0) && <span className="composer-target-lock">收件人已锁定</span>}
        </div>
      )}
      <ComposerAttachmentStrip
        attachments={attachments}
        disabled={sending || staging}
        onRemove={removeAttachment}
      />
      <textarea
        ref={input} rows={2} value={text} readOnly={sending}
        aria-label="输入消息" aria-controls={open ? 'chat-suggestions' : undefined}
        aria-activedescendant={open ? `suggestion-${selected}` : undefined}
        placeholder={placeholder ?? '输入消息（支持粘贴或拖拽图片），或输入 / 使用命令'}
        onPaste={handlePaste}
        onChange={(e) => {
          const hasText = Boolean(e.target.value) || attachments.length > 0;
          onDraft({
            ...draft,
            text: e.target.value,
            targetId: hasText ? (draft?.targetId ?? defaultTarget) : (draft?.autoTarget ? undefined : draft?.targetId),
            autoTarget: hasText ? (draft?.targetId ? draft.autoTarget : true) : false,
          });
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
        <span className="composer-hint">
          {disconnected
            ? '正在准备运行环境 · 草稿已保留'
            : dragOver
              ? '松开以添加图片附件'
              : isDirectedNonDefault && recipient && recipient.canDirectReply === false
                ? `定向唤醒 @${recipient.label}（结论经上级汇总${resetDirectedTargetAfterSend ? ' · 发后归位' : ''}）`
                : isDirectedNonDefault
                  ? `定向发给 @${recipient?.label ?? ''}${resetDirectedTargetAfterSend ? '（发后归位默认）' : '（保持当前对象）'}`
                  : 'Enter 发送 · Shift+Enter 换行 · 支持粘贴/拖拽图片'}
        </span>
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
  const input = useAutosize(note);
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
