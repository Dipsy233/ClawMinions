import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ConvItem, Member, RunView } from '@claw-tui/model/view-model';
import { rootId } from '@claw-tui/adapter/reduce';
import { Avatar } from './Avatar';
import { ChatBubble } from './ChatBubble';
import {
  CollapsibleTrace,
  extractFirstLine,
  extractLatestLine,
} from './CollapsibleTrace';
import { Icon } from './Icons';
import { LedgerView } from './LedgerView';
import { resolveMemberVisual } from '../lib/avatars';
import {
  buildRoomFeed,
  extractTrailingMentionQuery,
  getAskerMemberRoomId,
  isPeerMessageInMemberRoom,
  memberToRoomId,
  parseLeadingMention,
  resolveRoomMemberId,
  type FeedEntry,
  type MentionCandidate,
} from '../lib/chatModel';
import { buildSlashSuggestions, type SlashSuggestion } from '../lib/slashCommands';
import {
  actorLabel,
  extractQuestionChoices,
  fmtRelTime,
  memberStatusText,
  renderPhrase,
  SPIN_FRAMES,
  type TouchedFileEntry,
} from '../lib/format';
import {
  DEMO_CHOICES,
  DEMO_CREW,
  DEMO_GOAL,
  DEMO_LONG_DELIVERY,
  DEMO_MAIN_TRACES,
  DEMO_MEMBER_LOGS,
  DEMO_STATES,
  getDemoLiveDockTraces,
  getDemoMessages,
  isDemoWorking,
  type DemoTraceItem,
} from '../lib/demoData';
import type {
  AppMode,
  LimitsConfig,
  ModelProfileInfo,
  PluginCommandInfo,
  RecentRunSummary,
  ResourceStatusSummary,
} from '../types/bridge';

export interface DemoFollowUp {
  t: string;
  text: string;
  room: string;
  toIdx?: number;
}

export interface ChatPaneProps {
  mode: AppMode;
  view: RunView;
  room: string;
  touchedFiles: TouchedFileEntry[];
  frame: number;
  nowMs: number;
  workspacePath: string;
  profiles: ModelProfileInfo[];
  recentRuns: RecentRunSummary[];
  limits: LimitsConfig;
  resources: ResourceStatusSummary | null;
  pluginCommands: PluginCommandInfo[];
  tauriAvailable: boolean;
  bridgeError?: string | null;
  onReconnectBridge?: () => void;
  // Demo state
  demoStep: number;
  demoOption: number;
  demoOpted: number;
  demoDraft: string;
  demoAnswerText: string;
  demoFollowUps: DemoFollowUp[];
  // Handlers
  onSelectRoom: (room: string) => void;
  onOpenLiveFile: (path: string) => void;
  onOpenDemoFile: (idx: number) => void;
  onOpenPreview: () => void;
  onSelectDemoOption: (idx: number) => void;
  onChangeDemoDraft: (v: string) => void;
  onSubmitDemoAnswer: () => void;
  onSubmitDemoFollowUp: (text: string, targetRoom: string, toIdx?: number) => void;
  // Live handlers
  onSubmitLiveInput: (text: string, targetId?: string) => Promise<void>;
  onRunSlashCommand: (cmdLine: string) => Promise<void>;
  onReplyLiveQuestion: (answer: string) => Promise<void>;
  onStopLiveRun: () => Promise<void>;
  onResumeRun: (runIdOrDir: string) => Promise<void>;
  onOpenModal: (modal: 'models' | 'runs' | 'resources' | 'budget') => void;
  onSwitchMode: (mode: AppMode) => void;
}

interface MentionOption {
  id: string;
  label: string;
  color: string;
  face: string;
  cls: string;
  desc: string;
  aliases: string[];
}

function isFileEditTool(item: ConvItem): boolean {
  const n = (item.toolName || '').replace(/^workspace\./, '');
  if (n === 'write' || n === 'edit') return true;
  return /^(?:workspace\.)?(?:write|edit)\b/.test(item.text);
}

function extractEditedFilePath(item: ConvItem): string | undefined {
  if (!isFileEditTool(item)) return undefined;
  if (item.toolTarget) {
    const clean = item.toolTarget.split(':')[0]?.trim();
    if (clean && !clean.includes(' ')) return clean;
  }
  const m = item.text.match(/^(?:workspace\.)?(?:write|edit)\s+([^\s:]+)/);
  return m?.[1];
}

function canGroupLiveBubbles(prev: FeedEntry | undefined, curr: ConvItem): boolean {
  if (!prev || prev.kind !== 'item') return false;
  const p = prev.item;
  if (p.kind !== curr.kind) return false;
  if (curr.kind !== 'msg' && curr.kind !== 'user' && curr.kind !== 'notify') return false;
  if (p.from !== curr.from || p.to !== curr.to) return false;
  return Math.abs(curr.at - p.at) <= 120_000;
}

export function ChatPane(props: ChatPaneProps) {
  const {
    mode,
    view,
    room,
    touchedFiles,
    frame,
    nowMs,
    workspacePath,
    profiles,
    recentRuns,
    limits,
    resources,
    pluginCommands,
    tauriAvailable,
    bridgeError,
    onReconnectBridge,
    demoStep,
    demoOption,
    demoOpted,
    demoDraft,
    demoAnswerText,
    demoFollowUps,
    onSelectRoom,
    onOpenLiveFile,
    onOpenDemoFile,
    onOpenPreview,
    onSelectDemoOption,
    onChangeDemoDraft,
    onSubmitDemoAnswer,
    onSubmitDemoFollowUp,
    onSubmitLiveInput,
    onRunSlashCommand,
    onReplyLiveQuestion,
    onStopLiveRun,
    onResumeRun,
    onOpenModal,
    onSwitchMode,
  } = props;

  const feedRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const cmdListRef = useRef<HTMLDivElement | null>(null);
  const replyAreaRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const prevFeedCountRef = useRef(0);

  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [unreadBelowCount, setUnreadBelowCount] = useState(0);

  // Per-view IM controls
  const [showTraces, setShowTraces] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [teamMemberFilter, setTeamMemberFilter] = useState<string>('');
  const [profileExpanded, setProfileExpanded] = useState(false);

  // Shared @mention target for `dm` & `team` composers
  const [replyTargetId, setReplyTargetId] = useState<string>('');
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [mentionHiIdx, setMentionHiIdx] = useState(0);
  const [mentionFlash, setMentionFlash] = useState(false);
  const mentionFlashTimerRef = useRef<number | null>(null);

  const triggerMentionFlash = () => {
    if (mentionFlashTimerRef.current !== null) {
      window.clearTimeout(mentionFlashTimerRef.current);
    }
    setMentionFlash(true);
    mentionFlashTimerRef.current = window.setTimeout(() => {
      setMentionFlash(false);
      mentionFlashTimerRef.current = null;
    }, 460);
  };

  // Close @mention dropdown on click outside
  useEffect(() => {
    if (!mentionPickerOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (replyAreaRef.current && !replyAreaRef.current.contains(e.target as Node)) {
        setMentionPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [mentionPickerOpen]);

  // Track baseline seq per (mode, room, runId) so historical items don't replay pop-in animation
  const animBaselineRef = useRef<{ key: string; seq: number }>({ key: '', seq: Number.MAX_SAFE_INTEGER });
  const baselineKey = `${mode}:${room}:${view.runId ?? 'live'}`;
  const currentMaxSeq = view.items.length > 0 ? view.items[view.items.length - 1]!.seq : -1;
  if (animBaselineRef.current.key !== baselineKey) {
    animBaselineRef.current = { key: baselineKey, seq: currentMaxSeq };
  } else if (view.items.length === 0) {
    animBaselineRef.current.seq = -1;
  }

  const [expandedTraces, setExpandedTraces] = useState<Record<string, boolean>>({});
  const [chatInput, setChatInput] = useState('');
  const [cmdDismissed, setCmdDismissed] = useState(false);
  const [cmdHiIdx, setCmdHiIdx] = useState(0);
  const [liveAnswerDraft, setLiveAnswerDraft] = useState('');
  const [liveSelectedChoice, setLiveSelectedChoice] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);

  const sp = SPIN_FRAMES[frame % SPIN_FRAMES.length]!;
  const rId = rootId(view);

  // Normalize rooms
  const safeDemoRoom =
    room === 'dm' ||
    room === 'root' ||
    (room === 'team' && demoStep >= 1) ||
    (demoStep >= 1 && ['1', '2', '3'].includes(room))
      ? room
      : 'dm';

  const activeMemberId = resolveRoomMemberId(room, rId);
  const activeMember: Member | undefined = activeMemberId ? view.members[activeMemberId] : undefined;
  const safeLiveRoom =
    room === 'dm' || room === 'team' || room === 'root' || (room.startsWith('member:') && activeMember)
      ? room
      : 'dm';

  const supportsMentionInCurrentRoom =
    mode === 'demo'
      ? safeDemoRoom === 'dm' || safeDemoRoom === 'team'
      : safeLiveRoom === 'dm' || safeLiveRoom === 'team';

  // Mention options for current mode
  const allMentionOptions: MentionOption[] = useMemo(() => {
    if (mode === 'demo') {
      const visible = demoStep >= 1 ? DEMO_CREW : [DEMO_CREW[0]!];
      return visible.map((m) => ({
        id: String(m.id),
        label: m.name,
        color: m.color,
        face: m.face,
        cls: m.cls,
        desc: m.role,
        aliases: m.id === 0 ? ['总包', 'orchestrator', 'root', '0'] : [m.name, String(m.id)],
      }));
    }
    const members = view.order
      .map((id) => view.members[id])
      .filter((m): m is Member => Boolean(m && m.status !== 'retired'));
    if (members.length === 0) {
      const rootVisFallback = resolveMemberVisual(view, undefined, true, frame);
      return [
        {
          id: '__root__',
          label: '总包',
          color: rootVisFallback.color,
          face: rootVisFallback.face,
          cls: rootVisFallback.cls,
          desc: '统筹协调与交付',
          aliases: ['总包', 'root', 'orchestrator'],
        },
      ];
    }
    return members.map((m) => {
      const isRoot = m.id === rId;
      const vis = resolveMemberVisual(view, m, isRoot, frame);
      const label = actorLabel(view, m.id);
      const aliases = isRoot ? ['总包', m.name, m.id, 'root', 'orchestrator'] : [m.name, m.id];
      return {
        id: m.id,
        label,
        color: vis.color,
        face: vis.face,
        cls: vis.cls,
        desc: isRoot ? '统筹协调与交付' : memberStatusText(view, m),
        aliases,
      };
    });
  }, [mode, demoStep, view, view.order.length, view.seq, rId, frame]);

  const mentionCandidates: MentionCandidate[] = useMemo(
    () => allMentionOptions.map((o) => ({ id: o.id, label: o.label, aliases: o.aliases })),
    [allMentionOptions],
  );

  // Detect live `@query` while typing in dm / team composer
  const trailingMention = useMemo(() => {
    if (!supportsMentionInCurrentRoom || mentionDismissed || chatInput.startsWith('/')) return null;
    if (allMentionOptions.length === 0) return null;
    return extractTrailingMentionQuery(chatInput);
  }, [supportsMentionInCurrentRoom, mentionDismissed, chatInput, allMentionOptions.length]);

  const filteredMentionOptions = useMemo(() => {
    if (mentionPickerOpen && !trailingMention) return allMentionOptions;
    if (!trailingMention) return [];
    const q = trailingMention.query.trim().toLowerCase();
    if (!q) return allMentionOptions;
    return allMentionOptions.filter((opt) =>
      opt.aliases.some((a) => a.toLowerCase().includes(q)),
    );
  }, [mentionPickerOpen, trailingMention, allMentionOptions]);

  const showMentionPopup =
    supportsMentionInCurrentRoom &&
    (mentionPickerOpen || Boolean(trailingMention)) &&
    filteredMentionOptions.length > 0;

  useEffect(() => {
    setMentionHiIdx(0);
  }, [trailingMention?.query, mentionPickerOpen]);

  const slashSuggestions = useMemo(() => {
    if (cmdDismissed || !chatInput.startsWith('/')) return [];
    return buildSlashSuggestions(chatInput, {
      profiles,
      recentRuns,
      limits,
      resources,
      pluginCommands,
    });
  }, [cmdDismissed, chatInput, profiles, recentRuns, limits, resources, pluginCommands]);

  const showSlashPopup = slashSuggestions.length > 0;

  useEffect(() => {
    const curIdx = slashSuggestions.findIndex((s) => s.current);
    setCmdHiIdx(curIdx >= 0 ? curIdx : 0);
  }, [slashSuggestions]);

  useEffect(() => {
    if (!showSlashPopup || !cmdListRef.current) return;
    const activeEl = cmdListRef.current.children[cmdHiIdx] as HTMLElement | undefined;
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [cmdHiIdx, showSlashPopup]);

  // Reset per-room transient states when switching rooms
  useEffect(() => {
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
    setUnreadBelowCount(0);
    setSearchOpen(false);
    setSearchQuery('');
    setTeamMemberFilter('');
    setProfileExpanded(false);
    setMentionPickerOpen(false);
    setMentionDismissed(false);
    prevFeedCountRef.current = 0;
  }, [room, mode]);

  // Ctrl+F / Cmd+F opens in-room message search
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        if (room === 'ledger') return;
        e.preventDefault();
        setSearchOpen(true);
        window.requestAnimationFrame(() => searchInputRef.current?.focus());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [room]);

  const handleFeedScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = gap < 96;
    isNearBottomRef.current = near;
    setShowScrollBottom(!near);
    if (near) setUnreadBelowCount(0);
  };

  const scrollToBottom = (smooth = false) => {
    const el = feedRef.current;
    if (!el) return;
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
    setUnreadBelowCount(0);
    if (smooth) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  };

  // Compute live feed entries cleanly using chatModel
  const liveFeedEntries = useMemo(() => {
    if (mode !== 'live' || room === 'ledger') return [];
    return buildRoomFeed(view, safeLiveRoom, {
      showTraces: safeLiveRoom === 'dm' ? false : showTraces,
      memberFilter: safeLiveRoom === 'team' ? teamMemberFilter : '',
      searchQuery,
    });
  }, [mode, room, view, view.items.length, view.seq, safeLiveRoom, showTraces, teamMemberFilter, searchQuery]);

  // Smart auto-scroll & unread-below badge tracking
  const lastLiveItem = view.items[view.items.length - 1];
  const scrollTrigger =
    mode === 'demo'
      ? `${demoStep}:${demoFollowUps.length}:${showTraces}:${teamMemberFilter}:${searchQuery}`
      : `${liveFeedEntries.length}:${lastLiveItem?.seq ?? -1}:${lastLiveItem?.text.length ?? 0}:${showTraces}:${teamMemberFilter}:${searchQuery}`;

  useEffect(() => {
    const currentCount = mode === 'demo' ? demoStep + demoFollowUps.length : liveFeedEntries.length;
    const delta = currentCount - prevFeedCountRef.current;
    prevFeedCountRef.current = currentCount;

    const el = feedRef.current;
    if (!el || room === 'ledger') return;
    if (isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    } else if (delta > 0) {
      setUnreadBelowCount((c) => c + delta);
    }
  }, [scrollTrigger, room, mode, demoStep, demoFollowUps.length, liveFeedEntries.length]);

  // Reset choice state when active question changes
  useEffect(() => {
    setLiveSelectedChoice('');
    setLiveAnswerDraft('');
  }, [view.question?.at, view.question?.text]);

  const toggleTrace = (key: string) => {
    setExpandedTraces((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const applyMentionSelection = (opt: MentionOption) => {
    setReplyTargetId(opt.id);
    setMentionPickerOpen(false);
    setMentionDismissed(false);
    triggerMentionFlash();
    if (trailingMention) {
      const before = chatInput.slice(0, trailingMention.startIdx).replace(/\s+$/, '');
      setChatInput(before ? `${before} ` : '');
    }
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleLiveSend = async (explicitTargetId?: string, allowInlineMention = false) => {
    const trimmed = chatInput.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      setChatInput('');
      setCmdDismissed(false);
      setMentionPickerOpen(false);
      setMentionDismissed(false);
      if (inputRef.current) inputRef.current.style.height = 'auto';
      scrollToBottom(true);
      if (trimmed.startsWith('/')) {
        await onRunSlashCommand(trimmed);
      } else {
        let finalTarget = explicitTargetId === '__root__' ? undefined : explicitTargetId;
        let finalText = trimmed;
        if (allowInlineMention) {
          const parsed = parseLeadingMention(trimmed, mentionCandidates);
          if (parsed.targetId) {
            finalTarget =
              parsed.targetId === rId || parsed.targetId === '__root__' ? undefined : parsed.targetId;
            finalText = parsed.cleanText;
            setReplyTargetId(parsed.targetId);
          }
        }
        await onSubmitLiveInput(finalText, finalTarget);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const applySlashSuggestion = async (item: SlashSuggestion, modeAction: 'tab' | 'enter') => {
    if (modeAction === 'tab' || item.insertOnly) {
      const nextVal = item.value.endsWith(' ') ? item.value : `${item.value} `;
      setChatInput(nextVal);
      setCmdDismissed(false);
      window.requestAnimationFrame(() => inputRef.current?.focus());
      return;
    }
    setChatInput('');
    setCmdDismissed(false);
    if (inputRef.current) inputRef.current.style.height = 'auto';
    setSubmitting(true);
    try {
      await onRunSlashCommand(item.value);
    } finally {
      setSubmitting(false);
    }
  };

  const handleChatKeyDown = (
    e: React.KeyboardEvent<HTMLTextAreaElement>,
    onSubmitNormal: () => void,
  ) => {
    if (e.nativeEvent.isComposing) return;

    if (showSlashPopup) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setCmdHiIdx((i) => (i + 1) % slashSuggestions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setCmdHiIdx((i) => (i - 1 + slashSuggestions.length) % slashSuggestions.length);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        const picked = slashSuggestions[cmdHiIdx] ?? slashSuggestions[0];
        if (picked) void applySlashSuggestion(picked, 'tab');
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setCmdDismissed(true);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const picked = slashSuggestions[cmdHiIdx] ?? slashSuggestions[0];
        if (picked) void applySlashSuggestion(picked, 'enter');
        return;
      }
    }

    if (showMentionPopup) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionHiIdx((i) => (i + 1) % filteredMentionOptions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionHiIdx((i) => (i - 1 + filteredMentionOptions.length) % filteredMentionOptions.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        const picked = filteredMentionOptions[mentionHiIdx] ?? filteredMentionOptions[0];
        if (picked) applyMentionSelection(picked);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMentionPickerOpen(false);
        setMentionDismissed(true);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      onSubmitNormal();
    }
  };

  const renderSlashPopup = () => {
    if (!showSlashPopup) return null;
    return (
      <div className="cmd-popup" role="listbox" aria-label="斜杠命令候选">
        <div className="cmd-popup-list" ref={cmdListRef}>
          {slashSuggestions.map((item, idx) => (
            <button
              key={`${item.value}-${idx}`}
              type="button"
              className={`cmd-item ${idx === cmdHiIdx ? 'hi' : ''}`}
              onMouseEnter={() => setCmdHiIdx(idx)}
              onMouseDown={(e) => {
                e.preventDefault();
                void applySlashSuggestion(item, 'enter');
              }}
            >
              <span className="cmd-name">{item.label}</span>
              {item.argHint && <span className="cmd-arg">{item.argHint}</span>}
              <span className="cmd-desc">{item.desc}</span>
              {item.badge && <span className="tagv">{item.badge}</span>}
              {item.current && <Icon name="check" className="ico y" />}
            </button>
          ))}
        </div>
        <div className="cmd-popup-foot">
          <span>↑↓ 选择 · Tab 补全参数 · Enter 执行 · Esc 关闭</span>
          <span>{slashSuggestions.length} 项</span>
        </div>
      </div>
    );
  };

  const renderMentionPopup = (selectedId: string) => {
    if (!showMentionPopup) return null;
    return (
      <div className="mention-popup" role="listbox" aria-label="选择发送对象">
        <div className="mention-popup-head">
          <span>选择发送对象</span>
          <span>点击切换</span>
        </div>
        {filteredMentionOptions.map((opt, idx) => {
          const isCurrent = opt.id === selectedId;
          return (
            <button
              key={opt.id}
              type="button"
              role="option"
              aria-selected={isCurrent}
              className={`mention-item ${idx === mentionHiIdx ? 'on' : ''} ${isCurrent ? 'cur' : ''}`}
              onMouseEnter={() => setMentionHiIdx(idx)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => applyMentionSelection(opt)}
            >
              <Avatar face={opt.face} cls={opt.cls} sm />
              <span style={{ color: opt.color, fontWeight: 600 }}>@{opt.label}</span>
              <span className="mention-role">{opt.desc}</span>
              {isCurrent && <Icon name="check" className="ico-xs y" />}
            </button>
          );
        })}
        <div className="mention-popup-foot">
          <span>↑↓ 选择 · 点击或回车确认 · Esc 关闭</span>
        </div>
      </div>
    );
  };

  const toggleSlashTrigger = () => {
    if (chatInput.startsWith('/') && !cmdDismissed) {
      setChatInput('');
      setCmdDismissed(false);
    } else {
      setChatInput('/');
      setCmdDismissed(false);
      setMentionPickerOpen(false);
    }
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };

  const autoResizeTextarea = (el: HTMLTextAreaElement) => {
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  };

  const handleLiveAnswer = async () => {
    const combined = [liveSelectedChoice, liveAnswerDraft.trim()].filter(Boolean).join('。');
    if (!combined || submitting) return;
    setSubmitting(true);
    try {
      setLiveAnswerDraft('');
      setLiveSelectedChoice('');
      scrollToBottom(true);
      await onReplyLiveQuestion(combined);
    } finally {
      setSubmitting(false);
    }
  };

  const handleDemoSend = (targetRoom: string, defaultToIdx: number, allowInlineMention = false) => {
    const trimmed = chatInput.trim();
    if (!trimmed) return;
    setChatInput('');
    setCmdDismissed(false);
    setMentionPickerOpen(false);
    setMentionDismissed(false);
    if (inputRef.current) inputRef.current.style.height = 'auto';
    scrollToBottom(true);
    if (trimmed.startsWith('/')) {
      void onRunSlashCommand(trimmed);
      return;
    }
    let toIdx = defaultToIdx;
    let finalText = trimmed;
    if (allowInlineMention) {
      const parsed = parseLeadingMention(trimmed, mentionCandidates);
      if (parsed.targetId !== undefined) {
        toIdx = Number(parsed.targetId);
        finalText = parsed.cleanText;
        setReplyTargetId(parsed.targetId);
      }
    }
    onSubmitDemoFollowUp(finalText, targetRoom, toIdx);
  };

  const renderSearchBar = (matchCount: number) => {
    if (!searchOpen) return null;
    return (
      <div className="chat-search-bar">
        <Icon name="search" className="ico-xs d" />
        <input
          ref={searchInputRef}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setSearchQuery('');
              setSearchOpen(false);
            }
          }}
          placeholder="搜索当前聊天记录（消息、成员或工具）…"
        />
        {searchQuery && (
          <span className="chat-search-count">
            {matchCount > 0 ? `${matchCount} 条` : '无匹配'}
          </span>
        )}
        <button
          type="button"
          className="chat-search-close"
          onClick={() => {
            setSearchQuery('');
            setSearchOpen(false);
          }}
          title="关闭搜索 (Esc)"
        >
          <Icon name="x" className="ico-xs" />
        </button>
      </div>
    );
  };

  /* ---------------- LEDGER ROOM ---------------- */
  if (room === 'ledger') {
    return (
      <section id="chat">
        <div className="pane-head">
          <button className="back-btn" onClick={() => onSelectRoom('dm')}>
            <Icon name="back" />
            <span>返回私聊</span>
          </button>
          <Avatar kind="ledger" />
          <span className="name">统计</span>
          <span className="meta">快 · 准 · 省 · 实时运行指标</span>
        </div>
        <div className="scroll" id="feed" ref={feedRef}>
          <div className="feed-col">
            <LedgerView
              mode={mode}
              view={view}
              touchedFiles={touchedFiles}
              demoStep={demoStep}
              frame={frame}
              nowMs={nowMs}
            />
          </div>
        </div>
        <div className="typing" />
      </section>
    );
  }

  /* ---------------- DEMO MODE ---------------- */
  if (mode === 'demo') {
    const ms = getDemoMessages(demoStep, demoAnswerText);
    const workers = [0, 1, 2, 3].filter((i) => isDemoWorking(demoStep, i));
    const demoDockTraces = getDemoLiveDockTraces(demoStep);
    const needle = searchQuery.trim().toLowerCase();

    const demoRoomForMemberIdx = (idx: number) => (idx === 0 ? 'root' : String(idx));
    const activeDemoTargetIdx =
      replyTargetId && ['0', '1', '2', '3'].includes(replyTargetId) && (demoStep >= 1 || replyTargetId === '0')
        ? Number(replyTargetId)
        : 0;

    const demoMemberObj =
      safeDemoRoom === 'root'
        ? DEMO_CREW[0]!
        : safeDemoRoom !== 'dm' && safeDemoRoom !== 'team'
          ? DEMO_CREW[Number(safeDemoRoom)]
          : undefined;

    const renderDemoMsg = (
      who: number,
      time: string,
      rawText: string,
      opts: {
        to?: number | null;
        toUser?: boolean;
        variant?: 'default' | 'ask' | 'deliver' | 'notify' | 'peer';
        badge?: string;
        key?: string | number;
        children?: React.ReactNode;
        compact?: boolean;
        animatePop?: boolean;
        clickable?: boolean;
        allowMention?: boolean;
      } = {},
    ) => {
      if (who === -1) {
        const rcpt = opts.to !== undefined && opts.to !== null ? DEMO_CREW[opts.to] : undefined;
        const rcptRoom = rcpt ? demoRoomForMemberIdx(rcpt.id) : undefined;
        return (
          <ChatBubble
            key={opts.key}
            role="user"
            senderName="你"
            senderColor="var(--y)"
            recipientName={rcpt?.name}
            recipientColor={rcpt?.color}
            onClickRecipient={
              rcpt && rcptRoom && opts.clickable && rcptRoom !== safeDemoRoom
                ? () => onSelectRoom(rcptRoom)
                : undefined
            }
            time={time}
            text={rawText}
            animatePop={opts.animatePop}
          >
            {opts.children}
          </ChatBubble>
        );
      }
      const m = DEMO_CREW[who]!;
      const rcpt = opts.to !== undefined && opts.to !== null ? DEMO_CREW[opts.to] : undefined;
      const recipientName = opts.toUser ? '你' : rcpt?.name;
      const recipientColor = opts.toUser ? 'var(--y)' : rcpt?.color;
      const senderTargetRoom = demoRoomForMemberIdx(who);
      const rcptTargetRoom = rcpt ? demoRoomForMemberIdx(rcpt.id) : undefined;
      return (
        <ChatBubble
          key={opts.key}
          role="agent"
          senderName={m.name}
          senderColor={m.color}
          avatarFace={m.face}
          avatarCls={m.cls}
          recipientName={recipientName}
          recipientColor={recipientColor}
          onClickSender={
            opts.clickable && senderTargetRoom !== safeDemoRoom
              ? () => onSelectRoom(senderTargetRoom)
              : undefined
          }
          onClickRecipient={
            opts.clickable && rcptTargetRoom && rcptTargetRoom !== safeDemoRoom
              ? () => onSelectRoom(rcptTargetRoom)
              : undefined
          }
          onMentionSender={
            opts.allowMention && !(demoStep === 3 && (safeDemoRoom === 'dm' || safeDemoRoom === 'team'))
              ? () => {
                  setReplyTargetId(String(who));
                  setMentionPickerOpen(false);
                  triggerMentionFlash();
                  window.requestAnimationFrame(() => inputRef.current?.focus());
                }
              : undefined
          }
          time={time}
          variant={opts.variant}
          badge={opts.badge}
          text={rawText}
          compact={opts.compact}
          animatePop={opts.animatePop}
        >
          {opts.children}
        </ChatBubble>
      );
    };

    const renderDemoTrace = (trace: DemoTraceItem, key: string, showAgent = false, indented = true) => {
      const m = DEMO_CREW[trace.from]!;
      const targetRoom = demoRoomForMemberIdx(trace.from);
      return (
        <CollapsibleTrace
          key={key}
          kind={trace.kind}
          status={trace.status}
          agentName={showAgent ? m.name : undefined}
          agentColor={showAgent ? m.color : undefined}
          toolName={trace.toolName}
          summary={trace.summary}
          detailText={trace.detailText}
          resultText={trace.resultText}
          exitCode={trace.exitCode}
          durationMs={trace.durationMs}
          diffFilePath={trace.fileIdx !== undefined ? trace.summary : undefined}
          onOpenDiff={trace.fileIdx !== undefined ? () => onOpenDemoFile(trace.fileIdx!) : undefined}
          onJumpAgent={
            showAgent && targetRoom !== safeDemoRoom ? () => onSelectRoom(targetRoom) : undefined
          }
          open={Boolean(expandedTraces[key])}
          onToggleOpen={() => toggleTrace(key)}
          indented={indented}
        />
      );
    };

    type DemoFeedNode = { t: string; key: string; searchText: string; actors?: number[]; node: React.ReactNode };

    const demoNodes: DemoFeedNode[] = (() => {
      const list: DemoFeedNode[] = [];

      if (safeDemoRoom === 'dm') {
        // Pure "Messages directly with User" inbox (zero peer chatter, zero traces)
        list.push({
          t: '00:00',
          key: 'dm-goal',
          searchText: `你 总包 ${DEMO_GOAL}`,
          node: renderDemoMsg(-1, '00:00', DEMO_GOAL, { to: 0, key: 'dm-goal', clickable: true }),
        });

        if (demoStep >= 1) {
          list.push({
            t: '00:14',
            key: 'dm-spawn',
            searchText: '总包 组建了团队 theme nav check',
            node: (
              <div className="sys-pill-row" key="dm-spawn">
                <span>
                  总包 组建了团队：theme、nav、check · 00:14
                  <button
                    type="button"
                    className="sys-pill-link"
                    onClick={() => onSelectRoom('team')}
                  >
                    进入群聊 →
                  </button>
                </span>
              </div>
            ),
          });
          const planText = '我让 theme 和 nav 并行实现，接好后由 check 验证窄屏布局与测试。';
          list.push({
            t: '00:14',
            key: 'dm-plan',
            searchText: `总包 ${planText}`,
            node: renderDemoMsg(0, '00:14', planText, {
              key: 'dm-plan',
              clickable: true,
              allowMention: true,
            }),
          });
        }

        if (demoStep >= 3) {
          const askText =
            '320px 下导航栏会溢出 12px，需要你定一下方案：收起品牌文字（切换只需点一次），或把开关移进菜单（保留全称）。';
          list.push({
            t: '01:28',
            key: 'dm-ask',
            searchText: `总包 请示 ${askText}`,
            node: renderDemoMsg(0, '01:28', askText, {
              variant: demoStep === 3 ? 'ask' : 'default',
              badge: '请示',
              key: 'dm-ask',
              clickable: true,
              allowMention: true,
              children: (
                <div className="chat-plain">
                  {askText}
                  {demoStep === 3 && (
                    <button className="inline-link" onClick={onOpenPreview}>
                      查看 320px 预览 →
                    </button>
                  )}
                </div>
              ),
            }),
          });
        }

        if (demoStep >= 4) {
          list.push({
            t: '01:29',
            key: 'dm-ans',
            searchText: `你 总包 ${demoAnswerText}`,
            node: renderDemoMsg(-1, '01:29', demoAnswerText, { to: 0, key: 'dm-ans', clickable: true }),
          });
          const navUpdate = demoOpted
            ? '品牌全称已保留，主题开关已移入抽屉菜单。'
            : '320px 下隐藏品牌文字，主题开关保留在右上角。';
          list.push({
            t: '01:43',
            key: 'dm-nav-fix',
            searchText: `nav ${navUpdate}`,
            node: renderDemoMsg(2, '01:43', navUpdate, {
              variant: 'notify',
              badge: '进展',
              key: 'dm-nav-fix',
              clickable: true,
              allowMention: true,
              children: (
                <div className="chat-plain">
                  {navUpdate}
                  <button className="inline-link" onClick={() => onOpenDemoFile(1)}>
                    查看 Nav.tsx 改动 →
                  </button>
                </div>
              ),
            }),
          });
        }

        if (demoStep >= 5) {
          list.push({
            t: '02:01',
            key: 'dm-pass',
            searchText: '12 项测试通过',
            node: (
              <div className="sys-pill-row" key="dm-pass">
                <span>✓ 12 项测试通过 · 02:01</span>
              </div>
            ),
          });
          list.push({
            t: '02:04',
            key: 'dm-del',
            searchText: `总包 交付 ${DEMO_LONG_DELIVERY}`,
            node: renderDemoMsg(0, '02:04', DEMO_LONG_DELIVERY, {
              variant: 'deliver',
              badge: '交付',
              key: 'dm-del',
              clickable: true,
              allowMention: true,
            }),
          });
        }

        demoFollowUps.forEach((fu, idx) => {
          const toIdx =
            fu.toIdx ??
            (fu.room === 'root' || fu.room === 'dm'
              ? 0
              : ['1', '2', '3'].includes(fu.room)
                ? Number(fu.room)
                : 0);
          list.push({
            t: fu.t,
            key: `dm-fu-${idx}`,
            searchText: `你 ${DEMO_CREW[toIdx]?.name ?? ''} ${fu.text}`,
            node: renderDemoMsg(-1, fu.t, fu.text, {
              to: toIdx,
              key: `dm-fu-${idx}`,
              clickable: true,
              animatePop: true,
            }),
          });
        });
      } else if (safeDemoRoom === 'team') {
        // Complete team feed: EVERYTHING chronologically!
        list.push({
          t: '00:00',
          key: 'tm-goal',
          searchText: `你 总包 ${DEMO_GOAL}`,
          actors: [0],
          node: renderDemoMsg(-1, '00:00', DEMO_GOAL, { to: 0, key: 'tm-goal', clickable: true }),
        });

        if (showTraces) {
          DEMO_MAIN_TRACES.filter((t) => t.step <= demoStep).forEach((t, i) => {
            list.push({
              t: t.time,
              key: `tm_tr_${t.step}_${i}`,
              searchText: `${DEMO_CREW[t.from]!.name} ${t.summary} ${t.detailText} ${t.resultText ?? ''}`,
              actors: [t.from],
              node: renderDemoTrace(t, `tm_tr_${t.step}_${i}`, true),
            });
          });
          [1, 2, 3].forEach((mIdx) => {
            (DEMO_MEMBER_LOGS[mIdx] ?? [])
              .filter((x) => x[0] <= demoStep && !(mIdx === 3 && demoStep >= 5 && x[2] === '运行 npm test'))
              .forEach(([_, t, s, fIdx], idx) => {
                const traceKey = `tm_log_${mIdx}_${idx}`;
                const toolName = s.startsWith('运行')
                  ? 'shell'
                  : s.startsWith('✎')
                    ? 'edit'
                    : s.startsWith('读取')
                      ? 'read'
                      : undefined;
                const m = DEMO_CREW[mIdx]!;
                list.push({
                  t,
                  key: traceKey,
                  searchText: `${m.name} ${s}`,
                  actors: [mIdx],
                  node: (
                    <CollapsibleTrace
                      key={traceKey}
                      kind="tool"
                      status="done"
                      agentName={m.name}
                      agentColor={m.color}
                      toolName={toolName}
                      summary={s.replace(/^(?:✎\s+[AM]\s+|运行\s+|读取\s+)/, '')}
                      detailText={s}
                      resultText={fIdx !== undefined ? '文件已更新，点击 Diff 可查看具体变更。' : '执行完成。'}
                      diffFilePath={fIdx !== undefined ? s.replace(/^✎\s+[AM]\s+/, '') : undefined}
                      onOpenDiff={fIdx !== undefined ? () => onOpenDemoFile(fIdx) : undefined}
                      onJumpAgent={() => onSelectRoom(String(mIdx))}
                      open={Boolean(expandedTraces[traceKey])}
                      onToggleOpen={() => toggleTrace(traceKey)}
                    />
                  ),
                });
              });
          });
        }

        if (demoStep >= 1) {
          list.push({
            t: '00:14',
            key: 'tm-join',
            searchText: '总包 邀请 theme nav check 加入群聊',
            actors: [0, 1, 2, 3],
            node: (
              <div className="sys-pill-row" key="tm-join">
                <span>总包 邀请 theme、nav、check 加入群聊 · 00:14</span>
              </div>
            ),
          });
        }

        ms.forEach(([_, a, b, t, s], idx) => {
          list.push({
            t,
            key: `tm-msg-${idx}`,
            searchText: `${DEMO_CREW[a]!.name} ${DEMO_CREW[b]!.name} ${s}`,
            actors: [a, b],
            node: renderDemoMsg(a, t, s, {
              to: b,
              key: `tm-msg-${idx}`,
              clickable: true,
              allowMention: true,
            }),
          });
        });

        if (demoStep >= 3) {
          const askText =
            '320px 下导航栏会溢出 12px，需要你定一下方案：收起品牌文字（切换只需点一次），或把开关移进菜单（保留全称）。';
          list.push({
            t: '01:28',
            key: 'tm-ask',
            searchText: `总包 请示 ${askText}`,
            actors: [0],
            node: renderDemoMsg(0, '01:28', askText, {
              toUser: true,
              variant: demoStep === 3 ? 'ask' : 'default',
              badge: '请示',
              key: 'tm-ask',
              clickable: true,
              allowMention: true,
            }),
          });
        }

        if (demoStep >= 4) {
          list.push({
            t: '01:29',
            key: 'tm-ans',
            searchText: `你 总包 ${demoAnswerText}`,
            actors: [0],
            node: renderDemoMsg(-1, '01:29', demoAnswerText, {
              to: 0,
              key: 'tm-ans',
              clickable: true,
            }),
          });
          const navUpdate = demoOpted
            ? '品牌全称已保留，主题开关已移入抽屉菜单。'
            : '320px 下隐藏品牌文字，主题开关保留在右上角。';
          list.push({
            t: '01:43',
            key: 'tm-nav-fix',
            searchText: `nav ${navUpdate}`,
            actors: [2],
            node: renderDemoMsg(2, '01:43', navUpdate, {
              toUser: true,
              variant: 'notify',
              badge: '进展',
              key: 'tm-nav-fix',
              clickable: true,
              allowMention: true,
              children: (
                <div className="chat-plain">
                  {navUpdate}
                  <button className="inline-link" onClick={() => onOpenDemoFile(1)}>
                    查看 Nav.tsx 改动 →
                  </button>
                </div>
              ),
            }),
          });
        }

        if (demoStep >= 5) {
          list.push({
            t: '02:01',
            key: 'tm-pass',
            searchText: '验收通过 12 项测试',
            actors: [3],
            node: (
              <div className="sys-pill-row" key="tm-pass">
                <span>✓ 验收通过 · 12 项测试全绿 · 02:01</span>
              </div>
            ),
          });
          list.push({
            t: '02:04',
            key: 'tm-del',
            searchText: `总包 交付 ${DEMO_LONG_DELIVERY}`,
            actors: [0],
            node: renderDemoMsg(0, '02:04', DEMO_LONG_DELIVERY, {
              toUser: true,
              variant: 'deliver',
              badge: '交付',
              key: 'tm-del',
              clickable: true,
              allowMention: true,
            }),
          });
        }

        demoFollowUps.forEach((fu, idx) => {
          const toIdx =
            fu.toIdx ??
            (fu.room === 'root' || fu.room === 'dm'
              ? 0
              : ['1', '2', '3'].includes(fu.room)
                ? Number(fu.room)
                : 0);
          list.push({
            t: fu.t,
            key: `tm-fu-${idx}`,
            searchText: `你 ${DEMO_CREW[toIdx]?.name ?? ''} ${fu.text}`,
            actors: [toIdx],
            node: renderDemoMsg(-1, fu.t, fu.text, {
              to: toIdx,
              key: `tm-fu-${idx}`,
              clickable: true,
              animatePop: true,
            }),
          });
        });

        list.sort((a, b) => a.t.localeCompare(b.t));
      } else {
        // Unified Member Room (BOTH 总包 `root` AND crew `1`/`2`/`3`!):
        // User <-> Member + Member <-> Peers (`协作`) + Member's own traces
        const id = safeDemoRoom === 'root' ? 0 : Number(safeDemoRoom);

        if (id === 0) {
          list.push({
            t: '00:00',
            key: 'r-goal',
            searchText: `你 ${DEMO_GOAL}`,
            node: renderDemoMsg(-1, '00:00', DEMO_GOAL, { key: 'r-goal' }),
          });
          if (demoStep >= 1) {
            const planText = '我让 theme 和 nav 并行实现，接好后由 check 验证窄屏布局与测试。';
            list.push({
              t: '00:14',
              key: 'r-plan',
              searchText: `总包 ${planText}`,
              node: renderDemoMsg(0, '00:14', planText, { key: 'r-plan' }),
            });
          }
          if (demoStep >= 3) {
            const askText =
              '320px 下导航栏会溢出 12px，需要你定一下方案：收起品牌文字（切换只需点一次），或把开关移进菜单（保留全称）。';
            list.push({
              t: '01:28',
              key: 'r-ask',
              searchText: `总包 请示 ${askText}`,
              node: renderDemoMsg(0, '01:28', askText, {
                variant: demoStep === 3 ? 'ask' : 'default',
                badge: '请示',
                key: 'r-ask',
                children: (
                  <div className="chat-plain">
                    {askText}
                    {demoStep === 3 && (
                      <button className="inline-link" onClick={onOpenPreview}>
                        查看 320px 预览 →
                      </button>
                    )}
                  </div>
                ),
              }),
            });
          }
          if (demoStep >= 4) {
            list.push({
              t: '01:29',
              key: 'r-ans',
              searchText: `你 ${demoAnswerText}`,
              node: renderDemoMsg(-1, '01:29', demoAnswerText, { key: 'r-ans' }),
            });
          }
          if (demoStep >= 5) {
            list.push({
              t: '02:04',
              key: 'r-del',
              searchText: `总包 交付 ${DEMO_LONG_DELIVERY}`,
              node: renderDemoMsg(0, '02:04', DEMO_LONG_DELIVERY, {
                variant: 'deliver',
                badge: '交付',
                key: 'r-del',
              }),
            });
          }
        }

        if (showTraces) {
          DEMO_MAIN_TRACES.filter((t) => t.from === id && t.step <= demoStep).forEach((t, i) => {
            list.push({
              t: t.time,
              key: `dm_tr_${id}_${i}`,
              searchText: `${t.summary} ${t.detailText} ${t.resultText ?? ''}`,
              node: renderDemoTrace(t, `dm_tr_${id}_${i}`),
            });
          });
          if (id !== 0) {
            (DEMO_MEMBER_LOGS[id] ?? [])
              .filter((x) => x[0] <= demoStep && !(id === 3 && demoStep >= 5 && x[2] === '运行 npm test'))
              .forEach(([_, t, s, fIdx], idx) => {
                const traceKey = `dlog_${id}_${idx}`;
                const toolName = s.startsWith('运行')
                  ? 'shell'
                  : s.startsWith('✎')
                    ? 'edit'
                    : s.startsWith('读取')
                      ? 'read'
                      : undefined;
                list.push({
                  t,
                  key: traceKey,
                  searchText: s,
                  node: (
                    <CollapsibleTrace
                      key={traceKey}
                      kind="tool"
                      status="done"
                      toolName={toolName}
                      summary={s.replace(/^(?:✎\s+[AM]\s+|运行\s+|读取\s+)/, '')}
                      detailText={s}
                      resultText={fIdx !== undefined ? '文件已更新，点击 Diff 可查看具体变更。' : '执行完成。'}
                      diffFilePath={fIdx !== undefined ? s.replace(/^✎\s+[AM]\s+/, '') : undefined}
                      onOpenDiff={fIdx !== undefined ? () => onOpenDemoFile(fIdx) : undefined}
                      open={Boolean(expandedTraces[traceKey])}
                      onToggleOpen={() => toggleTrace(traceKey)}
                    />
                  ),
                });
              });
          }
        }

        // Peer messages involving this member (including 总包!)
        ms.filter((a) => a[1] === id || a[2] === id).forEach(([_, a, b, t, s], idx) => {
          list.push({
            t,
            key: `m-${id}-${idx}`,
            searchText: `${DEMO_CREW[a]!.name} ${DEMO_CREW[b]!.name} ${s}`,
            node: renderDemoMsg(a, t, s, {
              to: b,
              key: `m-${id}-${idx}`,
              variant: 'peer',
              badge: '协作',
              clickable: true,
            }),
          });
        });

        // Nav's direct progress update to User at step 4
        if (id === 2 && demoStep >= 4) {
          const navUpdate = demoOpted
            ? '品牌全称已保留，主题开关已移入抽屉菜单。'
            : '320px 下隐藏品牌文字，主题开关保留在右上角。';
          list.push({
            t: '01:43',
            key: 'dm-nav-fix',
            searchText: `nav ${navUpdate}`,
            node: renderDemoMsg(2, '01:43', navUpdate, {
              variant: 'notify',
              badge: '进展',
              key: 'dm-nav-fix',
              children: (
                <div className="chat-plain">
                  {navUpdate}
                  <button className="inline-link" onClick={() => onOpenDemoFile(1)}>
                    查看 Nav.tsx 改动 →
                  </button>
                </div>
              ),
            }),
          });
        }

        // User follow-ups addressed to this member
        demoFollowUps
          .filter((fu) => fu.toIdx === id || fu.room === safeDemoRoom)
          .forEach((fu, idx) => {
            list.push({
              t: fu.t,
              key: `fu-m-${id}-${idx}`,
              searchText: `你 ${fu.text}`,
              node: renderDemoMsg(-1, fu.t, fu.text, { key: `fu-m-${id}-${idx}`, animatePop: true }),
            });
          });

        list.sort((a, b) => a.t.localeCompare(b.t));
      }

      return list.filter((entry) => {
        if (safeDemoRoom === 'team' && teamMemberFilter) {
          const idxFilter = Number(teamMemberFilter);
          if (!entry.actors?.includes(idxFilter)) return false;
        }
        if (needle && !entry.searchText.toLowerCase().includes(needle)) return false;
        return true;
      });
    })();

    const demoHeader = (() => {
      if (safeDemoRoom === 'dm') {
        return (
          <>
            <Avatar kind="dm" />
            <span className="name y">私聊</span>
            <span className="meta">· 只看给我的消息 · 输入 @成员 可指定回复</span>
          </>
        );
      }
      if (safeDemoRoom === 'team') {
        return (
          <>
            <button className="back-btn" onClick={() => onSelectRoom('dm')}>
              <Icon name="back" />
              <span>私聊</span>
            </button>
            <Avatar kind="group" />
            <span className="name">团队群聊</span>
            <span className="meta">· 全员对话与实时进展 · {DEMO_CREW.length} 人</span>
          </>
        );
      }
      const m = demoMemberObj ?? DEMO_CREW[0]!;
      return (
        <>
          <button className="back-btn" onClick={() => onSelectRoom('dm')}>
            <Icon name="back" />
            <span>私聊</span>
          </button>
          <Avatar face={m.face} cls={m.cls} />
          <span className="name" style={{ color: m.color }}>
            {m.name}
          </span>
          <span className="meta">
            · {m.model} · 个人对话、对外协作与执行过程
          </span>
        </>
      );
    })();

    const demoTyping = (() => {
      if (safeDemoRoom === 'dm') {
        if (demoStep === 3) return <span className="b2">◆ 总包正在等你回复</span>;
        return null;
      }
      if (safeDemoRoom === 'team') {
        return workers.length && demoDockTraces.length === 0 ? (
          <>
            <span className="y">{sp}</span> {workers.map((i) => DEMO_CREW[i]!.name).join('、')} 正在干活…
          </>
        ) : null;
      }
      const id = safeDemoRoom === 'root' ? 0 : Number(safeDemoRoom);
      return isDemoWorking(demoStep, id) ? (
        <>
          <span className="y">{sp}</span> {DEMO_STATES[id]?.[demoStep]}…
        </>
      ) : null;
    })();

    const demoShowAnswerCard =
      demoStep === 3 && (safeDemoRoom === 'dm' || safeDemoRoom === 'team' || safeDemoRoom === 'root');

    return (
      <section id="chat">
        <div className="pane-head">
          {demoHeader}
          <div className="pane-head-actions">
            {demoMemberObj && (
              <button
                type="button"
                className={`pane-tool-btn ${profileExpanded ? 'on' : ''}`}
                onClick={() => setProfileExpanded((v) => !v)}
                title="展开/收起成员职责与可写范围"
              >
                <span>名片</span>
              </button>
            )}
            {safeDemoRoom !== 'dm' && (
              <button
                type="button"
                className={`pane-tool-btn ${showTraces ? 'on' : ''}`}
                onClick={() => setShowTraces((v) => !v)}
                title={showTraces ? '当前显示思考与工具调用，点击切换为仅消息' : '当前仅显示聊天消息，点击展开过程'}
              >
                <span>{safeDemoRoom === 'team' ? (showTraces ? '全部内容' : '仅消息') : showTraces ? '含过程' : '仅消息'}</span>
              </button>
            )}
            <button
              type="button"
              className={`pane-tool-btn ${searchOpen ? 'on' : ''}`}
              onClick={() => {
                setSearchOpen((v) => {
                  const next = !v;
                  if (next) window.requestAnimationFrame(() => searchInputRef.current?.focus());
                  else setSearchQuery('');
                  return next;
                });
              }}
              title="搜索当前聊天记录 (Ctrl+F)"
            >
              <Icon name="search" className="ico-xs" />
            </button>
          </div>
        </div>

        {safeDemoRoom === 'team' && demoStep >= 1 && (
          <div className="team-members-strip">
            <button
              type="button"
              className={`team-chip ${teamMemberFilter === '' ? 'on' : ''}`}
              onClick={() => setTeamMemberFilter('')}
            >
              全部 ({DEMO_CREW.length})
            </button>
            {DEMO_CREW.map((m) => {
              const working = isDemoWorking(demoStep, m.id);
              const active = teamMemberFilter === String(m.id);
              return (
                <button
                  key={m.id}
                  type="button"
                  className={`team-chip ${active ? 'on' : ''}`}
                  onClick={() => setTeamMemberFilter(active ? '' : String(m.id))}
                  title={`筛选 ${m.name} 的群聊动态`}
                >
                  <span
                    className={`team-chip-dot ${working ? 'working' : ''}`}
                    style={{ background: m.color }}
                  />
                  <span style={active ? { color: m.color } : undefined}>{m.name}</span>
                </button>
              );
            })}
            {teamMemberFilter && (
              <button
                type="button"
                className="team-chip-dm"
                onClick={() => onSelectRoom(demoRoomForMemberIdx(Number(teamMemberFilter)))}
              >
                查看 {DEMO_CREW[Number(teamMemberFilter)]?.name} 详情 →
              </button>
            )}
          </div>
        )}

        {renderSearchBar(demoNodes.length)}

        {demoStep === 3 && !demoShowAnswerCard && (
          <div className="ask-banner">
            <span className="b2">◆</span>
            <span className="ask-banner-text">
              <b>总包</b> 正在向你请示：320px 下导航栏会溢出 12px，需要你定一下方案…
            </span>
            <button type="button" className="ask-banner-btn" onClick={() => onSelectRoom('dm')}>
              前往私聊回复 →
            </button>
          </div>
        )}

        <div className="scroll" id="feed" ref={feedRef} onScroll={handleFeedScroll}>
          <div className="feed-col">
            {demoMemberObj && (
              <div className={`profile-card ${profileExpanded ? 'is-open' : 'is-compact'}`}>
                <button
                  type="button"
                  className="profile-summary-row"
                  onClick={() => setProfileExpanded((v) => !v)}
                >
                  <Avatar face={demoMemberObj.face} cls={demoMemberObj.cls} sm />
                  <strong style={{ color: demoMemberObj.color }}>{demoMemberObj.name}</strong>
                  <span className="kv">
                    {demoMemberObj.model} · {DEMO_STATES[demoMemberObj.id]?.[demoStep]} · 可写 {demoMemberObj.paths}
                  </span>
                  <Icon name={profileExpanded ? 'up' : 'down'} className="ico-xs d" />
                </button>
                {profileExpanded && (
                  <div className="profile-detail">
                    <div className="desc">{demoMemberObj.role}</div>
                    <div className="kv">可写范围：{demoMemberObj.paths}</div>
                  </div>
                )}
              </div>
            )}

            {demoNodes.length === 0 ? (
              <div className="sys-pill-row">
                <span>{searchQuery ? '没有匹配的聊天记录' : '暂无消息'}</span>
              </div>
            ) : (
              demoNodes.map((n) => n.node)
            )}
          </div>
        </div>

        {showScrollBottom && (
          <button
            type="button"
            className="scroll-bottom-pill"
            onClick={() => scrollToBottom(true)}
          >
            {unreadBelowCount > 0 ? `↓ ${unreadBelowCount} 条新消息` : '↓ 回到底部'}
          </button>
        )}

        {safeDemoRoom === 'dm' && workers.length > 0 && (
          <button
            type="button"
            className="team-activity-bar"
            onClick={() => onSelectRoom(demoStep >= 1 ? 'team' : 'root')}
          >
            <span className="y">{sp}</span>
            <span className="team-activity-text">
              {workers.map((i) => DEMO_CREW[i]!.name).join('、')} 正在后台干活中
            </span>
            <span className="team-activity-link">
              {demoStep >= 1 ? '去团队群聊围观 →' : '查看总包过程 →'}
            </span>
          </button>
        )}

        {safeDemoRoom === 'team' && demoDockTraces.length > 0 && (
          <div className="live-dock">
            <div className="live-dock-inner">
              <div className="live-dock-head">
                <span className="typing-dots">
                  <span />
                  <span />
                  <span />
                </span>
                <span>成员实时反馈 · 点击单行展开详情</span>
              </div>
              {demoDockTraces.map((tr, i) =>
                renderDemoTrace(tr, `demo_dock_${demoStep}_${i}`, true, false),
              )}
            </div>
          </div>
        )}

        {demoTyping && <div className="typing">{demoTyping}</div>}

        <div id="reply" ref={replyAreaRef}>
          <div>
            {demoShowAnswerCard ? (
              <div className="answer-card">
                <div className="answer-lead">
                  <span className="qmark">?</span>
                  <span>320px 窄屏导航，选哪种方案？</span>
                  <button className="preview-btn" onClick={onOpenPreview}>
                    <Icon name="eye" />
                    <span>试用方案预览</span>
                  </button>
                </div>
                <div className="choices">
                  {DEMO_CHOICES.map((label, i) => (
                    <button
                      key={label}
                      className={`choice ${demoOption === i ? 'on' : ''}`}
                      onClick={() => onSelectDemoOption(i)}
                    >
                      <div className="choice-top">
                        <kbd>{i ? 'B' : 'A'}</kbd>
                        <span>{label}</span>
                        <span className="radio" />
                      </div>
                      <div className="sketch">
                        <svg className="peak" viewBox="0 0 40 28">
                          <path d="M0 26L16 1L20 8L9 26ZM13 26L26 5L40 26H31L26 18L21 26Z" />
                        </svg>
                        {i ? <strong>RIDGELINE</strong> : null}
                        <span style={{ flex: 1 }} />
                        {!i && <Icon name="sun" />}
                        <Icon name="menu" />
                      </div>
                    </button>
                  ))}
                </div>
                <div className="answer-foot">
                  <input
                    id="demo-note"
                    value={demoDraft}
                    onChange={(e) => onChangeDemoDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) onSubmitDemoAnswer();
                    }}
                    placeholder="补充说明（可选），Enter 发送给总包"
                  />
                  <button className="answer-send" onClick={onSubmitDemoAnswer}>
                    答复总包 <Icon name="send" />
                  </button>
                </div>
              </div>
            ) : (
              <>
                {renderSlashPopup()}
                {renderMentionPopup(String(activeDemoTargetIdx))}
                <div className="inbar">
                  <button
                    type="button"
                    className={`slash-btn ${showSlashPopup ? 'on' : ''}`}
                    onClick={toggleSlashTrigger}
                    title="打开斜杠命令菜单 (/)"
                  >
                    /
                  </button>
                  {supportsMentionInCurrentRoom && (
                    <button
                      type="button"
                      className={`mention-pill ${mentionPickerOpen ? 'on' : ''} ${mentionFlash ? 'is-flash' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setCmdDismissed(true);
                        setMentionDismissed(false);
                        setMentionPickerOpen((v) => !v);
                      }}
                      aria-haspopup="listbox"
                      aria-expanded={showMentionPopup}
                      title="点击选择发送对象"
                    >
                      <span
                        className="mention-pill-dot"
                        style={{ background: DEMO_CREW[activeDemoTargetIdx]?.color }}
                      />
                      <span
                        className="mention-pill-name"
                        style={{ color: DEMO_CREW[activeDemoTargetIdx]?.color }}
                      >
                        @{DEMO_CREW[activeDemoTargetIdx]?.name ?? '总包'}
                      </span>
                      <Icon name={showMentionPopup ? 'up' : 'down'} className="ico-xs mention-pill-chev" />
                    </button>
                  )}
                  <textarea
                    ref={inputRef}
                    rows={1}
                    value={chatInput}
                    onChange={(e) => {
                      setChatInput(e.target.value);
                      setCmdDismissed(false);
                      setMentionDismissed(false);
                      autoResizeTextarea(e.currentTarget);
                    }}
                    onKeyDown={(e) =>
                      handleChatKeyDown(e, () =>
                        handleDemoSend(
                          safeDemoRoom,
                          supportsMentionInCurrentRoom
                            ? activeDemoTargetIdx
                            : demoMemberObj
                              ? demoMemberObj.id
                              : 0,
                          supportsMentionInCurrentRoom,
                        ),
                      )
                    }
                    placeholder={
                      safeDemoRoom === 'dm'
                        ? `回复 @${DEMO_CREW[activeDemoTargetIdx]?.name ?? '总包'}（输入 @ 可切换对象，/ 调用命令）`
                        : safeDemoRoom === 'team'
                          ? `在群聊中 @${DEMO_CREW[activeDemoTargetIdx]?.name ?? '总包'} 发言（输入 @ 切换成员）`
                          : `直接给 ${demoMemberObj?.name ?? '成员'} 发消息（Enter 发送）`
                    }
                  />
                  <button
                    className="send-pill"
                    disabled={!chatInput.trim()}
                    onClick={() =>
                      handleDemoSend(
                        safeDemoRoom,
                        supportsMentionInCurrentRoom
                          ? activeDemoTargetIdx
                          : demoMemberObj
                            ? demoMemberObj.id
                            : 0,
                        supportsMentionInCurrentRoom,
                      )
                    }
                  >
                    发送
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </section>
    );
  }

  /* ---------------- LIVE MODE ---------------- */
  const rootMember = rId ? view.members[rId] : undefined;
  const rootVis = resolveMemberVisual(view, rootMember, true, frame);
  const activeProfile = profiles.find((p) => p.active) ?? profiles[0];
  const allMembers = view.order
    .map((id) => view.members[id])
    .filter((m): m is Member => Boolean(m));

  const resolvedReplyTargetId =
    replyTargetId && view.members[replyTargetId] && view.members[replyTargetId]?.status !== 'retired'
      ? replyTargetId
      : rId ?? '';
  const resolvedReplyTargetMember = resolvedReplyTargetId ? view.members[resolvedReplyTargetId] : undefined;
  const resolvedReplyTargetVis = resolveMemberVisual(
    view,
    resolvedReplyTargetMember,
    !resolvedReplyTargetId || resolvedReplyTargetId === rId,
    frame,
  );

  const memberRoomOf = (id: string | undefined): string | undefined => {
    const rid = memberToRoomId(id, rId);
    if (!rid) return undefined;
    if (rid === 'root') return 'root';
    return id && view.members[id] ? rid : undefined;
  };

  const resolveRecipient = (toId: string | undefined): { name?: string; color?: string; roomId?: string } => {
    if (!toId) return {};
    if (toId === 'user' || toId === 'you') {
      return { name: '你', color: 'var(--y)' };
    }
    const targetMember = view.members[toId];
    const vis = resolveMemberVisual(view, targetMember, toId === rId, frame);
    return {
      name: actorLabel(view, toId),
      color: vis.color,
      roomId: memberRoomOf(toId),
    };
  };

  const renderLiveTrace = (
    item: ConvItem,
    keyStr: string,
    opts: { showAgent?: boolean; indented?: boolean } = {},
  ) => {
    const senderId = item.from;
    const sender = senderId ? view.members[senderId] : undefined;
    const isSenderRoot = Boolean(senderId && senderId === rId);
    const senderVis = resolveMemberVisual(view, sender, isSenderRoot, frame);
    const shouldPop = item.seq > animBaselineRef.current.seq;
    const jumpRoom = memberRoomOf(senderId);

    if (item.kind === 'think') {
      const status = item.status ?? 'done';
      const summary =
        status === 'running'
          ? extractLatestLine(item.text) || '正在思考…'
          : extractFirstLine(item.text) || '思考过程';
      return (
        <CollapsibleTrace
          key={keyStr}
          kind="think"
          status={status}
          agentName={opts.showAgent ? actorLabel(view, senderId) : undefined}
          agentColor={opts.showAgent ? senderVis.color : undefined}
          summary={summary}
          detailText={item.text}
          durationMs={item.durationMs}
          startedAt={item.startedAt ?? item.at}
          nowMs={nowMs}
          onJumpAgent={
            opts.showAgent && jumpRoom && jumpRoom !== safeLiveRoom
              ? () => onSelectRoom(jumpRoom)
              : undefined
          }
          open={Boolean(expandedTraces[keyStr])}
          onToggleOpen={() => toggleTrace(keyStr)}
          animatePop={shouldPop}
          indented={opts.indented ?? true}
        />
      );
    }

    const rawTool = item.toolName ?? item.text.split(/\s+/)[0] ?? '';
    const summary =
      item.toolTarget ??
      (rawTool && item.text.startsWith(rawTool)
        ? item.text.slice(rawTool.length).trim()
        : item.text);
    const diffPath = extractEditedFilePath(item);

    return (
      <CollapsibleTrace
        key={keyStr}
        kind="tool"
        status={item.status ?? 'done'}
        agentName={opts.showAgent ? actorLabel(view, senderId) : undefined}
        agentColor={opts.showAgent ? senderVis.color : undefined}
        toolName={rawTool}
        summary={summary || rawTool}
        detailText={item.toolArgs ?? item.detail}
        resultText={item.toolResult}
        exitCode={item.exitCode}
        durationMs={item.durationMs}
        startedAt={item.startedAt ?? item.at}
        nowMs={nowMs}
        diffFilePath={diffPath}
        onOpenDiff={diffPath ? onOpenLiveFile : undefined}
        onJumpAgent={
          opts.showAgent && jumpRoom && jumpRoom !== safeLiveRoom
            ? () => onSelectRoom(jumpRoom)
            : undefined
        }
        open={Boolean(expandedTraces[keyStr])}
        onToggleOpen={() => toggleTrace(keyStr)}
        animatePop={shouldPop}
        indented={opts.indented ?? true}
      />
    );
  };

  const isMemberRoom = safeLiveRoom === 'root' || safeLiveRoom.startsWith('member:');
  const currentMemberObj: Member | undefined =
    safeLiveRoom === 'root' ? rootMember : activeMember;

  const renderLiveEntry = (entry: FeedEntry, idx: number) => {
    if (entry.kind === 'team_join') {
      const time = fmtRelTime(entry.at, view.startedAt);
      const inviter = actorLabel(view, entry.byId ?? rId);
      const names = entry.memberIds.map((id) => actorLabel(view, id)).join('、');
      const label =
        safeLiveRoom === 'team'
          ? `${inviter} 邀请 ${names} 加入群聊 · ${time}`
          : `${inviter} 组建了团队：${names} · ${time}`;
      return (
        <div className="sys-pill-row" key={entry.key}>
          <span>
            {label}
            {safeLiveRoom === 'dm' && (
              <button
                type="button"
                className="sys-pill-link"
                onClick={() => onSelectRoom('team')}
              >
                进入群聊 →
              </button>
            )}
          </span>
        </div>
      );
    }

    const item = entry.item;
    const prevEntry = idx > 0 ? liveFeedEntries[idx - 1] : undefined;
    const grouped = canGroupLiveBubbles(prevEntry, item);
    const keyStr = `it_${item.seq}`;
    const time = fmtRelTime(item.at, view.startedAt);
    const bodyText = item.text || renderPhrase(view, item.phrase);
    const shouldPop = item.seq > animBaselineRef.current.seq;

    if (item.kind === 'user') {
      // In `dm` and `team`, show who you addressed (`→ 总包` / `→ 成员`); in specific member room hide redundant recipient
      const showUserRcpt = (safeLiveRoom === 'dm' || safeLiveRoom === 'team') && Boolean(item.to || rId);
      const rcpt = showUserRcpt ? resolveRecipient(item.to ?? rId) : {};
      return (
        <ChatBubble
          key={keyStr}
          role="user"
          senderName="你"
          senderColor="var(--y)"
          recipientName={rcpt.name}
          recipientColor={rcpt.color}
          onClickRecipient={
            rcpt.roomId && rcpt.roomId !== safeLiveRoom
              ? () => onSelectRoom(rcpt.roomId!)
              : undefined
          }
          time={time}
          text={bodyText}
          grouped={grouped}
          animatePop={shouldPop}
        />
      );
    }

    if (item.kind === 'sys') {
      return (
        <div className="sys-pill-row" key={keyStr}>
          <span>
            {bodyText} · {time}
          </span>
        </div>
      );
    }

    if (item.kind === 'think' || item.kind === 'act') {
      const showAgent = safeLiveRoom === 'team';
      return renderLiveTrace(item, keyStr, { showAgent, indented: true });
    }

    const fromId = item.from;
    const sender = fromId ? view.members[fromId] : undefined;
    const isSenderRoot = Boolean(fromId && fromId === rId);
    const vis = resolveMemberVisual(view, sender, isSenderRoot, frame);
    const senderRoom = memberRoomOf(fromId);

    const isPeerInMemberRoom = Boolean(
      isMemberRoom && currentMemberObj && isPeerMessageInMemberRoom(item, currentMemberObj.id),
    );

    // Recipient display rules:
    // - In `team`: ALWAYS show recipient (`→ 你` for ask/deliver/notify/to=user, or `→ 成员` for peer msgs)
    // - In `root` / `member:<id>`: show recipient for peer-to-peer messages (`msg` where `to !== 'user'`), hide `→ 你` for direct messages
    // - In `dm`: hide `→ 你` (every message in `dm` is already directly to/from you)
    let rcpt: { name?: string; color?: string; roomId?: string } = {};
    if (safeLiveRoom === 'team') {
      if (item.to) {
        rcpt = resolveRecipient(item.to);
      } else if (item.kind === 'ask' || item.kind === 'deliver' || item.kind === 'notify') {
        rcpt = { name: '你', color: 'var(--y)' };
      }
    } else if (isPeerInMemberRoom && item.to) {
      rcpt = resolveRecipient(item.to);
    }

    const variant: 'default' | 'ask' | 'deliver' | 'notify' | 'warn' | 'err' | 'peer' =
      item.kind === 'ask'
        ? view.status === 'waiting' && (!view.question?.actorId || view.question.actorId === fromId)
          ? 'ask'
          : 'default'
        : item.kind === 'deliver'
          ? 'deliver'
          : item.kind === 'notify'
            ? 'notify'
            : item.kind === 'err'
              ? 'err'
              : item.kind === 'warn'
                ? 'warn'
                : isPeerInMemberRoom
                  ? 'peer'
                  : 'default';

    const badge =
      item.kind === 'ask'
        ? '请示'
        : item.kind === 'deliver'
          ? '交付'
          : item.kind === 'notify'
            ? '进展'
            : item.kind === 'err'
              ? '异常'
              : item.kind === 'warn'
                ? '提醒'
                : isPeerInMemberRoom
                  ? '协作'
                  : undefined;

    const canClickSender = Boolean(senderRoom && senderRoom !== safeLiveRoom);
    const canClickRcpt = Boolean(rcpt.roomId && rcpt.roomId !== safeLiveRoom);
    const canMention = Boolean(
      (safeLiveRoom === 'dm' || safeLiveRoom === 'team') &&
        view.status !== 'waiting' &&
        fromId &&
        view.members[fromId]?.status !== 'retired',
    );

    return (
      <ChatBubble
        key={keyStr}
        role="agent"
        senderName={actorLabel(view, fromId)}
        senderColor={vis.color}
        avatarFace={vis.face}
        avatarCls={vis.cls}
        avatarDim={vis.dimmed}
        recipientName={rcpt.name}
        recipientColor={rcpt.color}
        onClickSender={canClickSender ? () => onSelectRoom(senderRoom!) : undefined}
        onClickRecipient={canClickRcpt ? () => onSelectRoom(rcpt.roomId!) : undefined}
        onMentionSender={
          canMention
            ? () => {
                setReplyTargetId(fromId!);
                setMentionPickerOpen(false);
                triggerMentionFlash();
                window.requestAnimationFrame(() => inputRef.current?.focus());
              }
            : undefined
        }
        time={time}
        variant={variant}
        badge={badge}
        text={bodyText}
        grouped={grouped}
        animatePop={shouldPop}
      />
    );
  };

  const liveHeader = (() => {
    if (safeLiveRoom === 'dm') {
      return (
        <>
          <Avatar kind="dm" />
          <span className="name y">私聊</span>
          <span className="meta">
            · 只看给我的消息 · 输入 @成员 可指定回复
          </span>
        </>
      );
    }
    if (safeLiveRoom === 'team') {
      return (
        <>
          <button className="back-btn" onClick={() => onSelectRoom('dm')}>
            <Icon name="back" />
            <span>私聊</span>
          </button>
          <Avatar kind="group" />
          <span className="name">团队群聊</span>
          <span className="meta">
            · 全员对话与动态 · {allMembers.length} 人
          </span>
        </>
      );
    }
    if (safeLiveRoom === 'root') {
      return (
        <>
          <button className="back-btn" onClick={() => onSelectRoom('dm')}>
            <Icon name="back" />
            <span>私聊</span>
          </button>
          <Avatar face={rootVis.face} cls="aroot" />
          <span className="name y">总包</span>
          <span className="meta">
            · {rootMember?.model || activeProfile?.defaultModel || 'default'} · 个人对话、对外协作与执行过程
          </span>
        </>
      );
    }
    if (activeMember) {
      const vis = resolveMemberVisual(view, activeMember, false, frame);
      return (
        <>
          <button className="back-btn" onClick={() => onSelectRoom('dm')}>
            <Icon name="back" />
            <span>私聊</span>
          </button>
          <Avatar face={vis.face} cls={vis.cls} />
          <span className="name" style={{ color: vis.color }}>
            {activeMember.name}
          </span>
          <span className="meta">
            · {activeMember.model || '-'} · 个人对话、对外协作与执行过程
          </span>
        </>
      );
    }
    return null;
  })();

  const activeWorkers = view.order
    .map((id) => view.members[id])
    .filter((m): m is Member => Boolean(m && (m.status === 'running' || m.status === 'retry')));

  // Live dock ONLY in `team` room
  const liveTeamDockTraces: Array<{ key: string; member: Member; item?: ConvItem }> =
    safeLiveRoom === 'team'
      ? activeWorkers.map((m) => {
          let latest: ConvItem | undefined;
          for (let i = view.items.length - 1; i >= 0; i--) {
            const it = view.items[i]!;
            if (it.from === m.id && (it.kind === 'think' || it.kind === 'act')) {
              latest = it;
              break;
            }
          }
          return { key: `dock_${m.id}_${latest?.seq ?? 'live'}`, member: m, item: latest };
        })
      : [];

  const askerMemberRoom = view.status === 'waiting' && view.question ? getAskerMemberRoomId(view) : undefined;
  const askerName = view.question ? actorLabel(view, view.question.actorId ?? rId) : '总包';
  const showAnswerCardHere =
    view.status === 'waiting' &&
    Boolean(view.question) &&
    (safeLiveRoom === 'dm' || safeLiveRoom === 'team' || safeLiveRoom === askerMemberRoom);
  const showCrossRoomAskBanner =
    view.status === 'waiting' && Boolean(view.question) && !showAnswerCardHere;

  const liveTyping = (() => {
    if (safeLiveRoom === 'dm') {
      if (view.status === 'waiting') {
        return <span className="b2">◆ {askerName} 正在等你回复</span>;
      }
      return null;
    }
    if (safeLiveRoom === 'team') {
      if (view.status === 'waiting') {
        return <span className="b2">◆ {askerName} 正在等你回复</span>;
      }
      return activeWorkers.length > 0 && liveTeamDockTraces.length === 0 ? (
        <>
          <span className="y">{sp}</span> {activeWorkers.map((m) => actorLabel(view, m.id)).join('、')} 正在干活…
        </>
      ) : null;
    }
    if (currentMemberObj) {
      if (view.status === 'waiting' && askerMemberRoom === safeLiveRoom) {
        return <span className="b2">◆ {actorLabel(view, currentMemberObj.id)} 正在等你回复</span>;
      }
      if (currentMemberObj.status === 'running' || currentMemberObj.status === 'retry') {
        return (
          <>
            <span className="y">{sp}</span> {memberStatusText(view, currentMemberObj)}
          </>
        );
      }
    }
    return null;
  })();

  const parsedChoices =
    view.status === 'waiting' && view.question ? extractQuestionChoices(view.question.text) : [];

  const showStandbyCard = (safeLiveRoom === 'dm' || safeLiveRoom === 'root') && view.items.length === 0;

  return (
    <section id="chat">
      <div className="pane-head">
        {liveHeader}
        <div className="pane-head-actions">
          {isMemberRoom && currentMemberObj && (
            <button
              type="button"
              className={`pane-tool-btn ${profileExpanded ? 'on' : ''}`}
              onClick={() => setProfileExpanded((v) => !v)}
              title="展开/收起成员职责与改动文件"
            >
              <span>名片</span>
            </button>
          )}
          {safeLiveRoom !== 'dm' && (
            <button
              type="button"
              className={`pane-tool-btn ${showTraces ? 'on' : ''}`}
              onClick={() => setShowTraces((v) => !v)}
              title={
                showTraces
                  ? '当前显示思考与工具调用，点击切换为仅消息'
                  : '当前仅显示聊天消息，点击展开过程'
              }
            >
              <span>
                {safeLiveRoom === 'team' ? (showTraces ? '全部内容' : '仅消息') : showTraces ? '含过程' : '仅消息'}
              </span>
            </button>
          )}
          <button
            type="button"
            className={`pane-tool-btn ${searchOpen ? 'on' : ''}`}
            onClick={() => {
              setSearchOpen((v) => {
                const next = !v;
                if (next) window.requestAnimationFrame(() => searchInputRef.current?.focus());
                else setSearchQuery('');
                return next;
              });
            }}
            title="搜索当前聊天记录 (Ctrl+F)"
          >
            <Icon name="search" className="ico-xs" />
          </button>
        </div>
      </div>

      {safeLiveRoom === 'team' && allMembers.length > 1 && (
        <div className="team-members-strip">
          <button
            type="button"
            className={`team-chip ${teamMemberFilter === '' ? 'on' : ''}`}
            onClick={() => setTeamMemberFilter('')}
          >
            全部 ({allMembers.length})
          </button>
          {allMembers.map((m) => {
            const vis = resolveMemberVisual(view, m, m.id === rId, frame);
            const working = m.status === 'running' || m.status === 'retry';
            const active = teamMemberFilter === m.id;
            return (
              <button
                key={m.id}
                type="button"
                className={`team-chip ${active ? 'on' : ''} ${m.status === 'retired' ? 'gone' : ''}`}
                onClick={() => setTeamMemberFilter(active ? '' : m.id)}
                title={`筛选 ${actorLabel(view, m.id)} 的群聊动态`}
              >
                <span
                  className={`team-chip-dot ${working ? 'working' : ''}`}
                  style={{ background: vis.color }}
                />
                <span style={active ? { color: vis.color } : undefined}>{actorLabel(view, m.id)}</span>
              </button>
            );
          })}
          {teamMemberFilter && memberRoomOf(teamMemberFilter) && (
            <button
              type="button"
              className="team-chip-dm"
              onClick={() => onSelectRoom(memberRoomOf(teamMemberFilter)!)}
            >
              查看 {actorLabel(view, teamMemberFilter)} 详情 →
            </button>
          )}
        </div>
      )}

      {renderSearchBar(liveFeedEntries.length)}

      {showCrossRoomAskBanner && view.question && (
        <div className="ask-banner">
          <span className="b2">◆</span>
          <span className="ask-banner-text">
            <b>{askerName}</b> 正在向你请示：{view.question.text.replace(/\s+/g, ' ').slice(0, 90)}
          </span>
          <button type="button" className="ask-banner-btn" onClick={() => onSelectRoom('dm')}>
            前往私聊回复 →
          </button>
        </div>
      )}

      <div className="scroll" id="feed" ref={feedRef} onScroll={handleFeedScroll}>
        <div className="feed-col">
          {showStandbyCard && (
            <div className="standby-card">
              <div className="standby-head">
                <Avatar face={rootVis.face} cls="aroot" />
                <div>
                  <h2>ClawMinions 已就绪</h2>
                  <p>
                    {tauriAvailable
                      ? `当前工作区：${workspacePath || '(加载中...)'}`
                      : '当前在浏览器中运行，可切换至内置交互演示，或使用 `npm run tauri:dev` 启动完整桌面版。'}
                  </p>
                </div>
              </div>

              {bridgeError && (
                <div className="form-err" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ flex: 1 }}>桥接连接异常：{bridgeError}</span>
                  {onReconnectBridge && (
                    <button type="button" className="play-btn" onClick={onReconnectBridge}>
                      重新连接
                    </button>
                  )}
                </div>
              )}

              <div className="standby-grid">
                <button className="standby-tile" onClick={() => onOpenModal('models')}>
                  <strong>模型配置</strong>
                  <span>
                    {activeProfile
                      ? `${activeProfile.name} (${activeProfile.defaultModel})${activeProfile.ready ? '' : ' · 缺 Key'}`
                      : '点击检查模型方案'}
                  </span>
                </button>
                <button className="standby-tile" onClick={() => onOpenModal('runs')}>
                  <strong>历史运行 · {recentRuns.length}</strong>
                  <span>{recentRuns[0] ? `最近：${recentRuns[0].goal || recentRuns[0].runId}` : '暂无历史记录'}</span>
                </button>
                <button className="standby-tile" onClick={() => onSwitchMode('demo')}>
                  <strong>交互式原型演示</strong>
                  <span>体验私聊收件箱、@成员回复、成员协作与群聊全景</span>
                </button>
              </div>

              {recentRuns.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div className="d mono" style={{ fontSize: 11.5 }}>最近运行（点击水合恢复）</div>
                  {recentRuns.slice(0, 3).map((r) => (
                    <button
                      key={r.runId}
                      className="modal-row"
                      onClick={() => void onResumeRun(r.directory || r.runId)}
                    >
                      <div className="grow">
                        <div style={{ fontSize: 13 }}>{r.goal || r.runId}</div>
                        <div className="sub">
                          {r.runId} · {r.status}
                          {r.minions ? ` · ${r.minions} 人` : ''}
                        </div>
                      </div>
                      <span className="b2 mono" style={{ fontSize: 12 }}>恢复 →</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {isMemberRoom && currentMemberObj && (() => {
            const isRoot = currentMemberObj.id === rId;
            const vis = resolveMemberVisual(view, currentMemberObj, isRoot, frame);
            const scope = currentMemberObj.writablePaths.length
              ? currentMemberObj.writablePaths.join(' · ')
              : '整个工作区';
            return (
              <div className={`profile-card ${profileExpanded ? 'is-open' : 'is-compact'}`}>
                <button
                  type="button"
                  className="profile-summary-row"
                  onClick={() => setProfileExpanded((v) => !v)}
                >
                  <Avatar face={vis.face} cls={vis.cls} sm />
                  <strong style={{ color: vis.color }}>{actorLabel(view, currentMemberObj.id)}</strong>
                  <span className="kv">
                    {currentMemberObj.model || '-'} · {memberStatusText(view, currentMemberObj)} · 可写 {scope}
                    {currentMemberObj.touchedFiles.length > 0
                      ? ` · ${currentMemberObj.touchedFiles.length} 个改动文件`
                      : ''}
                  </span>
                  <Icon name={profileExpanded ? 'up' : 'down'} className="ico-xs d" />
                </button>
                {profileExpanded && (
                  <div className="profile-detail">
                    {currentMemberObj.instructions && <div className="desc">{currentMemberObj.instructions}</div>}
                    <div className="kv">
                      可写范围：{scope}
                      {currentMemberObj.waitState?.waitingFor.length
                        ? ` · 等待：${currentMemberObj.waitState.waitingFor.map((w) => actorLabel(view, w)).join(', ')}`
                        : ''}
                    </div>
                    {currentMemberObj.touchedFiles.length > 0 && (
                      <div className="profile-files">
                        {currentMemberObj.touchedFiles.map((f) => (
                          <button
                            key={f}
                            className="pill-btn mono"
                            onClick={() => onOpenLiveFile(f)}
                            title={`查看 ${f} 差异`}
                          >
                            ✎ {f}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })()}

          {!showStandbyCard && (
            liveFeedEntries.length === 0 ? (
              <div className="sys-pill-row">
                <span>
                  {searchQuery
                    ? '没有匹配的聊天记录'
                    : safeLiveRoom === 'team'
                      ? '暂无群聊动态'
                      : '暂无对话记录'}
                </span>
              </div>
            ) : (
              liveFeedEntries.map((entry, idx) => renderLiveEntry(entry, idx))
            )
          )}
        </div>
      </div>

      {showScrollBottom && (
        <button
          type="button"
          className="scroll-bottom-pill"
          onClick={() => scrollToBottom(true)}
        >
          {unreadBelowCount > 0 ? `↓ ${unreadBelowCount} 条新消息` : '↓ 回到底部'}
        </button>
      )}

      {safeLiveRoom === 'dm' && activeWorkers.length > 0 && (
        <button
          type="button"
          className="team-activity-bar"
          onClick={() => onSelectRoom(allMembers.length > 1 ? 'team' : 'root')}
        >
          <span className="y">{sp}</span>
          <span className="team-activity-text">
            {activeWorkers.map((m) => actorLabel(view, m.id)).join('、')} 正在后台工作中
          </span>
          <span className="team-activity-link">
            {allMembers.length > 1 ? '去团队群聊围观 →' : '查看总包过程 →'}
          </span>
        </button>
      )}

      {liveTeamDockTraces.length > 0 && (
        <div className="live-dock">
          <div className="live-dock-inner">
            <div className="live-dock-head">
              <span className="typing-dots">
                <span />
                <span />
                <span />
              </span>
              <span>成员实时反馈 · 点击单行展开思考与命令</span>
            </div>
            {liveTeamDockTraces.map(({ key, member, item }) => {
              if (item) {
                return renderLiveTrace(item, key, { showAgent: true, indented: false });
              }
              const vis = resolveMemberVisual(view, member, member.id === rId, frame);
              const jumpRoom = memberRoomOf(member.id);
              return (
                <CollapsibleTrace
                  key={key}
                  kind="think"
                  status="running"
                  agentName={actorLabel(view, member.id)}
                  agentColor={vis.color}
                  summary={memberStatusText(view, member)}
                  detailText={member.liveThink || memberStatusText(view, member)}
                  startedAt={member.lastAt}
                  nowMs={nowMs}
                  onJumpAgent={jumpRoom ? () => onSelectRoom(jumpRoom) : undefined}
                  open={Boolean(expandedTraces[key])}
                  onToggleOpen={() => toggleTrace(key)}
                  indented={false}
                />
              );
            })}
          </div>
        </div>
      )}

      {liveTyping && <div className="typing">{liveTyping}</div>}

      <div id="reply" ref={replyAreaRef}>
        <div>
          {showAnswerCardHere ? (
            <div className="answer-card">
              <div className="answer-lead">
                <span className="qmark">?</span>
                <span>{askerName} 请你确认</span>
              </div>
              {parsedChoices.length > 0 && (
                <div className="choices">
                  {parsedChoices.map((ch) => {
                    const selected = liveSelectedChoice === `${ch.key}: ${ch.label}`;
                    return (
                      <button
                        key={ch.key}
                        className={`choice ${selected ? 'on' : ''}`}
                        onClick={() =>
                          setLiveSelectedChoice(selected ? '' : `${ch.key}: ${ch.label}`)
                        }
                      >
                        <div className="choice-top">
                          <kbd>{ch.key}</kbd>
                          <span>{ch.label}</span>
                          <span className="radio" />
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="answer-foot">
                <textarea
                  rows={1}
                  value={liveAnswerDraft}
                  onChange={(e) => {
                    setLiveAnswerDraft(e.target.value);
                    autoResizeTextarea(e.currentTarget);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleLiveAnswer();
                    }
                  }}
                  placeholder={
                    parsedChoices.length
                      ? `补充说明（可选），Enter 发送给 ${askerName}，Shift+Enter 换行`
                      : `输入你的答复，按 Enter 发送给 ${askerName}（Shift+Enter 换行）`
                  }
                />
                <button
                  className="answer-send"
                  disabled={submitting || (!liveSelectedChoice && !liveAnswerDraft.trim())}
                  onClick={() => void handleLiveAnswer()}
                >
                  答复{askerName} <Icon name="send" />
                </button>
              </div>
            </div>
          ) : safeLiveRoom === 'dm' || safeLiveRoom === 'team' ? (
            <>
              {renderSlashPopup()}
              {renderMentionPopup(resolvedReplyTargetId || '__root__')}
              <div className="inbar">
                <button
                  type="button"
                  className={`slash-btn ${showSlashPopup ? 'on' : ''}`}
                  onClick={toggleSlashTrigger}
                  title="打开斜杠命令菜单 (/)"
                >
                  /
                </button>
                <button
                  type="button"
                  className={`mention-pill ${mentionPickerOpen ? 'on' : ''} ${mentionFlash ? 'is-flash' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setCmdDismissed(true);
                    setMentionDismissed(false);
                    setMentionPickerOpen((v) => !v);
                  }}
                  aria-haspopup="listbox"
                  aria-expanded={showMentionPopup}
                  title="点击选择发送对象"
                >
                  <span
                    className="mention-pill-dot"
                    style={{ background: resolvedReplyTargetVis.color }}
                  />
                  <span
                    className="mention-pill-name"
                    style={{ color: resolvedReplyTargetVis.color }}
                  >
                    @{resolvedReplyTargetId ? actorLabel(view, resolvedReplyTargetId) : '总包'}
                  </span>
                  <Icon name={showMentionPopup ? 'up' : 'down'} className="ico-xs mention-pill-chev" />
                </button>
                <textarea
                  ref={inputRef}
                  rows={1}
                  value={chatInput}
                  onChange={(e) => {
                    setChatInput(e.target.value);
                    setCmdDismissed(false);
                    setMentionDismissed(false);
                    autoResizeTextarea(e.currentTarget);
                  }}
                  onKeyDown={(e) =>
                    handleChatKeyDown(e, () =>
                      void handleLiveSend(
                        resolvedReplyTargetId && resolvedReplyTargetId !== rId
                          ? resolvedReplyTargetId
                          : undefined,
                        true,
                      ),
                    )
                  }
                  placeholder={
                    !tauriAvailable
                      ? '输入 / 可调用界面命令（完整任务运行需在 Tauri 桌面环境中启动）'
                      : view.status === 'idle'
                        ? '输入任务目标，或输入 / 弹出命令菜单（Enter 发送，Shift+Enter 换行）'
                        : `发给 @${resolvedReplyTargetId ? actorLabel(view, resolvedReplyTargetId) : '总包'}（点击左侧可切换对象，Enter 发送）`
                  }
                />
                {view.status === 'running' && (
                  <button className="stop-pill" onClick={() => void onStopLiveRun()}>
                    停止
                  </button>
                )}
                <button
                  className="send-pill"
                  disabled={submitting || !chatInput.trim() || (!tauriAvailable && !chatInput.trim().startsWith('/'))}
                  onClick={() =>
                    void handleLiveSend(
                      resolvedReplyTargetId && resolvedReplyTargetId !== rId
                        ? resolvedReplyTargetId
                        : undefined,
                      true,
                    )
                  }
                >
                  发送
                </button>
              </div>
            </>
          ) : safeLiveRoom === 'root' ? (
            <>
              {renderSlashPopup()}
              <div className="inbar">
                <button
                  type="button"
                  className={`slash-btn ${showSlashPopup ? 'on' : ''}`}
                  onClick={toggleSlashTrigger}
                  title="打开斜杠命令菜单 (/)"
                >
                  /
                </button>
                <textarea
                  ref={inputRef}
                  rows={1}
                  value={chatInput}
                  onChange={(e) => {
                    setChatInput(e.target.value);
                    setCmdDismissed(false);
                    autoResizeTextarea(e.currentTarget);
                  }}
                  onKeyDown={(e) => handleChatKeyDown(e, () => void handleLiveSend())}
                  placeholder={
                    !tauriAvailable
                      ? '输入 / 可调用界面命令'
                      : view.status === 'idle'
                        ? '给总包发送任务目标（Enter 发送，Shift+Enter 换行）'
                        : view.status === 'running'
                          ? '直接给总包发消息（不打断当前步骤，Enter 发送）'
                          : '给总包追加新需求（Enter 发送）'
                  }
                />
                {view.status === 'running' && (
                  <button className="stop-pill" onClick={() => void onStopLiveRun()}>
                    停止
                  </button>
                )}
                <button
                  className="send-pill"
                  disabled={submitting || !chatInput.trim() || (!tauriAvailable && !chatInput.trim().startsWith('/'))}
                  onClick={() => void handleLiveSend()}
                >
                  发送
                </button>
              </div>
            </>
          ) : activeMember && view.status === 'running' && activeMember.status !== 'retired' && tauriAvailable ? (
            <>
              {renderSlashPopup()}
              <div className="inbar">
                <button
                  type="button"
                  className={`slash-btn ${showSlashPopup ? 'on' : ''}`}
                  onClick={toggleSlashTrigger}
                  title="打开斜杠命令菜单 (/)"
                >
                  /
                </button>
                <textarea
                  ref={inputRef}
                  rows={1}
                  value={chatInput}
                  onChange={(e) => {
                    setChatInput(e.target.value);
                    setCmdDismissed(false);
                    autoResizeTextarea(e.currentTarget);
                  }}
                  onKeyDown={(e) => handleChatKeyDown(e, () => void handleLiveSend(activeMember.id))}
                  placeholder={`直接给 ${activeMember.name} 发消息（不打断当前步骤，Enter 发送）`}
                />
                <button
                  className="send-pill"
                  disabled={submitting || !chatInput.trim()}
                  onClick={() => void handleLiveSend(activeMember.id)}
                >
                  发送
                </button>
              </div>
            </>
          ) : (
            <div className="inbar inbar-ro">
              <span className="ro">
                ◌ {activeMember?.status === 'retired'
                  ? `${activeMember.name} 已离开团队，仅可浏览历史记录`
                  : '任务未运行，可切换到私聊或总包继续发起需求'}
              </span>
              <button
                type="button"
                className="pill-btn on"
                onClick={() => onSelectRoom('dm')}
              >
                去私聊 →
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
