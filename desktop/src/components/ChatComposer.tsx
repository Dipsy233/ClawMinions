import React, { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { extractTrailingMentionQuery, parseLeadingMention, type MentionCandidate } from '../lib/chatModel';
import { buildSlashSuggestions, type SlashSuggestion, type SlashSuggestionContext } from '../lib/slashCommands';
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
  onCommand: (command: string) => Promise<void>;
  onSend: (text: string, target: string) => Promise<boolean>;
  onStop?: () => Promise<void>;
}

function useAutosize(value: string) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);
  return ref;
}

export function ChatComposer({
  ref, draft: initialDraft, onDraft: saveDraft, context, recipients, defaultTarget, placeholder,
  commandsOnly, disconnected, busy = false, resetDirectedTargetAfterSend = true, onCommand, onSend, onStop,
}: ChatComposerProps) {
  const [draft, setDraft] = useState(initialDraft);
  const onDraft = (value: Draft) => {
    setDraft(value);
    saveDraft(value);
  };
  const text = draft?.text ?? '';
  const target = draft?.targetId ?? defaultTarget;
  const recipient = recipients?.find((m) => m.id === target);
  const [picker, setPicker] = useState<'members' | 'commands' | 'dismissed' | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const isDirectedNonDefault = Boolean(recipients && target && target !== defaultTarget);
  const input = useAutosize(text);
  const area = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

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
  const canSend = !sending && !busy && !!text.trim() && (
    text.trim().startsWith('/') || (!disconnected && !commandsOnly && (!recipients || !!recipient))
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

  function selectMember(id: string) {
    if (sending) return;
    const next = mention ? text.slice(0, mention.startIdx) : text;
    onDraft({ text: next, targetId: id, autoTarget: false });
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
      } else if (await onSend(parsed.cleanText, parsed.targetId ?? target)) {
        // Respect user preference: reset directed @recipient back to defaultTarget after send,
        // or preserve the manually chosen recipient when disabled.
        onDraft({ text: '', targetId: resetDirectedTargetAfterSend ? undefined : draft?.targetId });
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
    <div className={`inbar ${isDirectedNonDefault ? 'is-directed' : ''}`} ref={area}>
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
            aria-label="恢复默认发送对象" onClick={() => { onDraft({ text, targetId: undefined }); input.current?.focus(); }}>
            <Icon name="x" className="ico-xs" />
          </button>}
          {text && <span className="composer-target-lock">收件人已锁定</span>}
        </div>
      )}
      <textarea
        ref={input} rows={2} value={text} readOnly={sending}
        aria-label="输入消息" aria-controls={open ? 'chat-suggestions' : undefined}
        aria-activedescendant={open ? `suggestion-${selected}` : undefined}
        placeholder={placeholder ?? '输入消息，或输入 / 使用命令'}
        onChange={(e) => {
          const hasText = Boolean(e.target.value);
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
        <span className="composer-hint">
          {disconnected
            ? '正在准备运行环境 · 草稿已保留'
            : isDirectedNonDefault && recipient && recipient.canDirectReply === false
              ? `定向唤醒 @${recipient.label}（结论经上级汇总${resetDirectedTargetAfterSend ? ' · 发后归位' : ''}）`
              : isDirectedNonDefault
                ? `定向发给 @${recipient?.label ?? ''}${resetDirectedTargetAfterSend ? '（发后归位默认）' : '（保持当前对象）'}`
                : 'Enter 发送 · Shift+Enter 换行'}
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
  onSelect: (key: string) => void;
  onNote: (value: string) => void;
  onSend: () => void | Promise<void>;
  onPreview?: () => void;
}

export function AnswerComposer({
  name, choices, selected, note, onSelect, onNote, onSend, onPreview,
}: AnswerComposerProps) {
  const [sending, setSending] = useState(false);
  const input = useAutosize(note);
  const canSend = !sending && (!!selected || !!note.trim());
  const send = async () => {
    if (!canSend) return;
    setSending(true);
    try {
      await onSend();
    } finally {
      setSending(false);
    }
  };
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
      <div className="answer-foot">
        <textarea
          ref={input} rows={1} value={note} readOnly={sending} id={onPreview ? 'demo-note' : undefined}
          aria-label={`回复 ${name}`}
          placeholder={selected ? '补充说明（可选）' : '输入你的回复…'}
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
