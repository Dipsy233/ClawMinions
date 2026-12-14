import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ConvItem, Member, RunView } from '@claw-tui/model/view-model';
import { rootId } from '@claw-tui/adapter/reduce';
import { Avatar } from './Avatar';
import { Icon } from './Icons';
import { LedgerView } from './LedgerView';
import { MarkdownText } from './MarkdownText';
import { resolveMemberVisual } from '../lib/avatars';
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
  DEMO_MEMBER_LOGS,
  DEMO_STATES,
  DEMO_TIMES,
  getDemoMessages,
  isDemoWorking,
} from '../lib/demoData';
import type {
  AppMode,
  LimitsConfig,
  ModelProfileInfo,
  PluginCommandInfo,
  RecentRunSummary,
  ResourceStatusSummary,
} from '../types/bridge';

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
  demoFollowUps: Array<{ t: string; text: string }>;
  // Handlers
  onSelectRoom: (room: string) => void;
  onOpenLiveFile: (path: string) => void;
  onOpenDemoFile: (idx: number) => void;
  onOpenPreview: () => void;
  onSelectDemoOption: (idx: number) => void;
  onChangeDemoDraft: (v: string) => void;
  onSubmitDemoAnswer: () => void;
  onSubmitDemoFollowUp: (text: string) => void;
  // Live handlers
  onSubmitLiveInput: (text: string, targetId?: string) => Promise<void>;
  onRunSlashCommand: (cmdLine: string) => Promise<void>;
  onReplyLiveQuestion: (answer: string) => Promise<void>;
  onStopLiveRun: () => Promise<void>;
  onResumeRun: (runIdOrDir: string) => Promise<void>;
  onOpenModal: (modal: 'models' | 'runs' | 'resources' | 'budget') => void;
  onSwitchMode: (mode: AppMode) => void;
}

type MainFeedSegment =
  | { kind: 'item'; item: ConvItem }
  | { kind: 'thread'; key: string; items: ConvItem[] };

function groupMainFeed(items: ConvItem[], rId: string | undefined): MainFeedSegment[] {
  const segments: MainFeedSegment[] = [];
  let pendingPeer: ConvItem[] = [];

  const flushPeer = () => {
    if (pendingPeer.length > 0) {
      segments.push({ kind: 'thread', key: `th_${pendingPeer[0]!.seq}`, items: pendingPeer });
      pendingPeer = [];
    }
  };

  for (const item of items) {
    // Group peer-to-peer messages (and non-root messages) into collapsible collaboration threads
    if (item.kind === 'msg') {
      pendingPeer.push(item);
      continue;
    }
    // Keep noisy read/list tool actions out of main conversation (visible in member rooms),
    // while surfacing write/edit file actions as compact .act rows.
    if (item.kind === 'act') {
      const isEdit = item.text.startsWith('workspace.write') || item.text.startsWith('workspace.edit');
      const isRootRead = item.from === rId && items.length <= 6;
      if (!isEdit && !isRootRead) continue;
    }
    flushPeer();
    segments.push({ kind: 'item', item });
  }
  flushPeer();
  return segments;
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
  const cmdListRef = useRef<HTMLDivElement | null>(null);
  const [expandedThreads, setExpandedThreads] = useState<Record<string, boolean>>({});
  const [demoExpanded, setDemoExpanded] = useState(false);
  const [chatInput, setChatInput] = useState('');
  const [cmdDismissed, setCmdDismissed] = useState(false);
  const [cmdHiIdx, setCmdHiIdx] = useState(0);
  const [liveAnswerDraft, setLiveAnswerDraft] = useState('');
  const [liveSelectedChoice, setLiveSelectedChoice] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);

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

  const sp = SPIN_FRAMES[frame % SPIN_FRAMES.length]!;
  const rId = rootId(view);

  useEffect(() => {
    setDemoExpanded(false);
  }, [room]);

  // Auto-scroll to bottom when new items arrive in main/team room
  const itemCount = mode === 'demo' ? demoStep + demoFollowUps.length : view.items.length;
  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    if (room === 'main' || room === 'team') {
      el.scrollTop = el.scrollHeight;
    }
  }, [itemCount, room, mode]);

  // Reset choice state when active question changes
  useEffect(() => {
    setLiveSelectedChoice('');
    setLiveAnswerDraft('');
  }, [view.question?.at, view.question?.text]);

  const toggleThread = (key: string) => {
    setExpandedThreads((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleLiveSend = async (targetId?: string) => {
    const trimmed = chatInput.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      setChatInput('');
      setCmdDismissed(false);
      if (inputRef.current) inputRef.current.style.height = 'auto';
      if (trimmed.startsWith('/')) {
        await onRunSlashCommand(trimmed);
      } else {
        await onSubmitLiveInput(trimmed, targetId);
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

  const toggleSlashTrigger = () => {
    if (chatInput.startsWith('/') && !cmdDismissed) {
      setChatInput('');
      setCmdDismissed(false);
    } else {
      setChatInput('/');
      setCmdDismissed(false);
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
      await onReplyLiveQuestion(combined);
    } finally {
      setSubmitting(false);
    }
  };

  const handleDemoFollow = () => {
    const trimmed = chatInput.trim();
    if (!trimmed) return;
    setChatInput('');
    setCmdDismissed(false);
    if (inputRef.current) inputRef.current.style.height = 'auto';
    if (trimmed.startsWith('/')) {
      void onRunSlashCommand(trimmed);
      return;
    }
    onSubmitDemoFollowUp(trimmed);
  };

  /* ---------------- LEDGER ROOM ---------------- */
  if (room === 'ledger') {
    return (
      <section id="chat">
        <div className="pane-head">
          <button className="back-btn" onClick={() => onSelectRoom('main')}>
            <Icon name="back" />
            <span>返回总包</span>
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

    const renderDemoMsg = (
      who: number,
      time: string,
      content: React.ReactNode,
      opts: { to?: number | null; cls?: string; tag?: string; key?: string | number } = {},
    ) => {
      if (who === -1) {
        return (
          <div className="me" key={opts.key}>
            <div className="h">
              <span>{time}</span>
              <span className="y w">你</span>
            </div>
            <div className="tx">{content}</div>
          </div>
        );
      }
      const m = DEMO_CREW[who]!;
      return (
        <div className={`m ${opts.cls ?? ''}`} key={opts.key}>
          <Avatar face={m.face} cls={m.cls} sm />
          <div>
            <div className="h">
              <span className="w" style={{ color: m.color }}>
                {m.name}
              </span>
              {opts.to !== undefined && opts.to !== null && (
                <span className="d">→ {DEMO_CREW[opts.to]!.name}</span>
              )}
              <time>{time}</time>
              {opts.tag && <span className="tagv">{opts.tag}</span>}
            </div>
            <div className="bubble">{content}</div>
          </div>
        </div>
      );
    };

    const safeDemoRoom =
      room === 'main' ||
      (room === 'team' && demoStep >= 1) ||
      (demoStep >= 1 && ['1', '2', '3'].includes(room))
        ? room
        : 'main';

    const demoHeader = (() => {
      if (safeDemoRoom === 'main') {
        return (
          <>
            <Avatar face={DEMO_CREW[0]!.face} cls="aroot" />
            <span className="name y">总包</span>
            <span className="meta">· {DEMO_CREW[0]!.model} · 你只需要和他对话</span>
          </>
        );
      }
      if (safeDemoRoom === 'team') {
        return (
          <>
            <button className="back-btn" onClick={() => onSelectRoom('main')}>
              <Icon name="back" />
              <span>返回总包</span>
            </button>
            <Avatar kind="group" />
            <span className="name">团队群聊</span>
            <span className="meta">· 成员间消息原文 · {ms.length} 条</span>
          </>
        );
      }
      const m = DEMO_CREW[Number(safeDemoRoom)] ?? DEMO_CREW[0]!;
      return (
        <>
          <button className="back-btn" onClick={() => onSelectRoom('main')}>
            <Icon name="back" />
            <span>返回总包</span>
          </button>
          <Avatar face={m.face} cls={m.cls} />
          <span className="name">{m.name}</span>
          <span className="meta">
            · {m.model} · 可写 {m.paths}
          </span>
        </>
      );
    })();

    const demoTyping = (() => {
      if (safeDemoRoom === 'main') {
        if (demoStep === 3) return <span className="b2">◆ 总包正在等你回复</span>;
        if (workers.length) {
          return (
            <>
              <span className="y">{sp}</span> {workers.map((i) => DEMO_CREW[i]!.name).join('、')} 正在干活…
            </>
          );
        }
        return null;
      }
      if (safeDemoRoom === 'team') {
        return workers.length ? (
          <>
            <span className="y">{sp}</span> {workers.map((i) => DEMO_CREW[i]!.name).join('、')} 正在干活…
          </>
        ) : null;
      }
      const id = Number(safeDemoRoom);
      return isDemoWorking(demoStep, id) ? (
        <>
          <span className="y">{sp}</span> {DEMO_STATES[id]?.[demoStep]}…
        </>
      ) : null;
    })();

    return (
      <section id="chat">
        <div className="pane-head">{demoHeader}</div>
        <div className="scroll" id="feed" ref={feedRef}>
          <div className="feed-col">
            {safeDemoRoom === 'main' && (
              <>
                {renderDemoMsg(-1, '00:00', DEMO_GOAL, { key: 'goal' })}
                {demoStep === 0 && (
                  <div className="act">
                    › 读取 README.md, package.json <span className="d">00:04</span>
                  </div>
                )}
                {demoStep >= 1 && (
                  <>
                    <div className="sys">── 总包 组建了团队：theme、nav、check · 00:14 ──</div>
                    {renderDemoMsg(0, '00:14', '我让 theme 和 nav 并行实现，接好后由 check 验证窄屏布局与测试。', {
                      key: 'plan',
                    })}
                  </>
                )}
                {demoStep >= 2 && (() => {
                  const peer = ms.filter((a) => a[0] <= 3 && a[1] !== 0);
                  const featured = peer[peer.length - 1];
                  const list = demoExpanded ? peer : featured ? [featured] : [];
                  return (
                    <div className="thread">
                      <button className="thread-toggle" onClick={() => setDemoExpanded((v) => !v)}>
                        <Icon name={demoExpanded ? 'up' : 'down'} />
                        <span>
                          {demoExpanded ? '收起成员协作' : '成员协作'} · {peer.length} 条
                        </span>
                      </button>
                      {list.map(([_, a, b, t, s], idx) =>
                        renderDemoMsg(a, t, s, { to: b, key: `p-${idx}-${t}` }),
                      )}
                    </div>
                  );
                })()}
                {demoStep >= 3 &&
                  renderDemoMsg(
                    0,
                    '01:28',
                    <>
                      320px 下导航栏会溢出 12px，需要你定一下方案：收起品牌文字（切换只需点一次），或把开关移进菜单（保留全称）。
                      {demoStep === 3 && (
                        <button className="inline-link" onClick={onOpenPreview}>
                          查看 320px 预览 →
                        </button>
                      )}
                    </>,
                    { cls: demoStep === 3 ? 'ask' : '', tag: '原文 · org.ask_user', key: 'ask' },
                  )}
                {demoStep >= 4 && (
                  <>
                    {renderDemoMsg(-1, '01:29', demoAnswerText, { key: 'ans' })}
                    {renderDemoMsg(
                      2,
                      '01:43',
                      <>
                        {demoOpted
                          ? '品牌全称已保留，主题开关已移入抽屉菜单。'
                          : '320px 下隐藏品牌文字，主题开关保留在右上角。'}
                        <button className="inline-link" onClick={() => onOpenDemoFile(1)}>
                          查看 Nav.tsx 改动 →
                        </button>
                      </>,
                      { key: 'nav-fix' },
                    )}
                  </>
                )}
                {demoStep >= 5 && (
                  <>
                    <div className="sys">── ✓ 12 项测试通过 · 02:01 ──</div>
                    {renderDemoMsg(
                      0,
                      '02:04',
                      '暗色模式与移动端导航已完成：默认跟随系统，手动选择写入 localStorage；320 / 375 / 768px 均无溢出，12 项测试全部通过。',
                      { cls: 'del', tag: '原文 · org.complete', key: 'del' },
                    )}
                  </>
                )}
                {demoFollowUps.map((fu, idx) => renderDemoMsg(-1, fu.t, fu.text, { key: `fu-${idx}` }))}
              </>
            )}

            {safeDemoRoom === 'team' && (
              <>
                <div className="sys">── 总包 邀请 theme、nav、check 加入群聊 · 00:14 ──</div>
                {ms.map(([_, a, b, t, s], idx) => renderDemoMsg(a, t, s, { to: b, key: `tm-${idx}` }))}
                {demoStep === 5 && <div className="sys">── ✓ 验收通过 · 02:01 ──</div>}
              </>
            )}

            {safeDemoRoom !== 'main' && safeDemoRoom !== 'team' && (() => {
              const id = Number(safeDemoRoom);
              const m = DEMO_CREW[id] ?? DEMO_CREW[0]!;
              const logs = (DEMO_MEMBER_LOGS[id] ?? []).filter((x) => x[0] <= demoStep);
              const timeline: Array<{ t: string; key: string; node: React.ReactNode }> = [];
              logs.forEach(([_, t, s, fIdx], idx) => {
                timeline.push({
                  t,
                  key: `log-${idx}`,
                  node: (
                    <div className="act" key={`log-${idx}`}>
                      <span>›</span>
                      {fIdx !== undefined ? (
                        <button className="file-link" onClick={() => onOpenDemoFile(fIdx)}>
                          {s}
                        </button>
                      ) : (
                        <span>{s}</span>
                      )}
                      <span className="d">{t}</span>
                    </div>
                  ),
                });
              });
              ms.filter((a) => a[1] === id || a[2] === id).forEach(([_, a, b, t, s], idx) => {
                timeline.push({
                  t,
                  key: `m-${idx}`,
                  node: renderDemoMsg(a, t, s, { to: b, key: `m-${idx}` }),
                });
              });
              timeline.sort((a, b) => a.t.localeCompare(b.t));

              return (
                <>
                  <div className="profile-card">
                    <div className="row">
                      <Avatar face={m.face} cls={m.cls} />
                      <strong style={{ color: m.color }}>{m.name}</strong>
                      <span className="kv">
                        · {m.model} · {DEMO_STATES[id]?.[demoStep]}
                      </span>
                    </div>
                    <div className="desc">{m.role}</div>
                    <div className="kv">可写范围：{m.paths}</div>
                  </div>
                  {timeline.map((item) => item.node)}
                </>
              );
            })()}
          </div>
        </div>

        <div className="typing">{demoTyping}</div>

        <div id="reply">
          <div>
            {demoStep === 3 && safeDemoRoom === 'main' ? (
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
            ) : safeDemoRoom === 'main' ? (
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
                    onKeyDown={(e) => handleChatKeyDown(e, handleDemoFollow)}
                    placeholder={
                      demoStep === 5
                        ? '追加需求或输入 / 打开命令菜单（Enter 发送，Shift+Enter 换行）'
                        : '给总包发消息或输入 / 调用命令'
                    }
                  />
                  <button className="send-pill" onClick={handleDemoFollow}>
                    发送
                  </button>
                </div>
              </>
            ) : (
              <div className="inbar">
                <span className="ro">
                  ◌ 当前为观察模式，{safeDemoRoom === 'team' ? '群聊只读' : '暂不能直接给成员发消息'}
                </span>
              </div>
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
  const allPeerMsgs = view.items.filter((it) => it.kind === 'msg');
  const activeMemberId = room.startsWith('member:') ? room.slice('member:'.length) : undefined;
  const activeMember: Member | undefined = activeMemberId ? view.members[activeMemberId] : undefined;
  const safeLiveRoom =
    room === 'team' || (activeMemberId && activeMember) ? room : 'main';

  const renderLiveMsg = (item: ConvItem, keyOverride?: string) => {
    const time = fmtRelTime(item.at, view.startedAt);
    const bodyText = item.text || renderPhrase(view, item.phrase);

    if (item.kind === 'user') {
      return (
        <div className="me" key={keyOverride ?? item.seq}>
          <div className="h">
            <span>{time}</span>
            <span className="y w">你</span>
          </div>
          <div className="tx">{bodyText}</div>
        </div>
      );
    }

    if (item.kind === 'sys') {
      return (
        <div className="sys" key={keyOverride ?? item.seq}>
          ── {bodyText} · {time} ──
        </div>
      );
    }

    if (item.kind === 'act') {
      const m = item.text.match(/^workspace\.(?:write|edit)\s+([^\s:]+)/);
      const filePath = m?.[1];
      return (
        <div className="act" key={keyOverride ?? item.seq}>
          <span>›</span>
          {filePath ? (
            <button className="file-link" onClick={() => onOpenLiveFile(filePath)}>
              ✎ {item.text.replace(/^workspace\.(?:write|edit)\s+/, '')}
            </button>
          ) : (
            <span>{bodyText}</span>
          )}
          <span className="d">{time}</span>
        </div>
      );
    }

    const fromId = item.from;
    const sender = fromId ? view.members[fromId] : undefined;
    const isSenderRoot = Boolean(fromId && fromId === rId);
    const vis = resolveMemberVisual(view, sender, isSenderRoot, frame);
    const cls =
      item.kind === 'ask'
        ? view.status === 'waiting'
          ? 'ask'
          : ''
        : item.kind === 'deliver'
          ? 'del'
          : item.kind === 'err'
            ? 'err'
            : item.kind === 'warn'
              ? 'warn'
              : '';
    const tag =
      item.kind === 'ask'
        ? '原文 · org.ask_user'
        : item.kind === 'deliver'
          ? '原文 · org.complete'
          : item.kind === 'notify'
            ? '进展'
            : '';

    return (
      <div className={`m ${cls}`} key={keyOverride ?? item.seq}>
        <Avatar face={vis.face} cls={vis.cls} sm />
        <div>
          <div className="h">
            <span className="w" style={{ color: vis.color }}>
              {actorLabel(view, fromId)}
            </span>
            {item.to && item.to !== 'user' && (
              <span className="d">→ {actorLabel(view, item.to)}</span>
            )}
            <time>{time}</time>
            {tag && <span className="tagv">{tag}</span>}
          </div>
          <div className="bubble">
            <MarkdownText text={bodyText} />
          </div>
        </div>
      </div>
    );
  };

  const liveHeader = (() => {
    if (safeLiveRoom === 'main') {
      return (
        <>
          <Avatar face={rootVis.face} cls="aroot" />
          <span className="name y">总包</span>
          <span className="meta">
            · {rootMember?.model || activeProfile?.defaultModel || 'default'} · 你只需要和他对话
          </span>
        </>
      );
    }
    if (safeLiveRoom === 'team') {
      return (
        <>
          <button className="back-btn" onClick={() => onSelectRoom('main')}>
            <Icon name="back" />
            <span>返回总包</span>
          </button>
          <Avatar kind="group" />
          <span className="name">团队群聊</span>
          <span className="meta">· 成员间消息原文 · {allPeerMsgs.length} 条</span>
        </>
      );
    }
    if (activeMember) {
      const vis = resolveMemberVisual(view, activeMember, activeMember.id === rId, frame);
      const scope = activeMember.writablePaths.length
        ? activeMember.writablePaths.join(' · ')
        : '整个工作区';
      return (
        <>
          <button className="back-btn" onClick={() => onSelectRoom('main')}>
            <Icon name="back" />
            <span>返回总包</span>
          </button>
          <Avatar face={vis.face} cls={vis.cls} />
          <span className="name">{activeMember.name}</span>
          <span className="meta">
            · {activeMember.model || '-'} · 可写 {scope}
          </span>
        </>
      );
    }
    return null;
  })();

  const activeWorkers = view.order
    .map((id) => view.members[id])
    .filter((m): m is Member => Boolean(m && (m.status === 'running' || m.status === 'retry')));

  const liveTyping = (() => {
    if (safeLiveRoom === 'main') {
      if (view.status === 'waiting') {
        return <span className="b2">◆ {actorLabel(view, view.question?.actorId ?? rId)} 正在等你回复</span>;
      }
      if (activeWorkers.length > 0) {
        return (
          <>
            <span className="y">{sp}</span>{' '}
            {activeWorkers.map((m) => actorLabel(view, m.id)).join('、')} 正在干活…
          </>
        );
      }
      return null;
    }
    if (safeLiveRoom === 'team') {
      return activeWorkers.length > 0 ? (
        <>
          <span className="y">{sp}</span> {activeWorkers.map((m) => actorLabel(view, m.id)).join('、')} 正在干活…
        </>
      ) : null;
    }
    if (activeMember && (activeMember.status === 'running' || activeMember.status === 'retry')) {
      return (
        <>
          <span className="y">{sp}</span> {memberStatusText(view, activeMember)}
        </>
      );
    }
    return null;
  })();

  const parsedChoices = view.status === 'waiting' && view.question ? extractQuestionChoices(view.question.text) : [];
  const mainSegments = groupMainFeed(view.items, rId);

  return (
    <section id="chat">
      <div className="pane-head">{liveHeader}</div>

      <div className="scroll" id="feed" ref={feedRef}>
        <div className="feed-col">
          {safeLiveRoom === 'main' && view.items.length === 0 && (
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
                  <span>体验 v6.2 六阶段多成员协作与预览</span>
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

          {safeLiveRoom === 'main' &&
            mainSegments.map((seg) => {
              if (seg.kind === 'item') return renderLiveMsg(seg.item);
              const isOpen = Boolean(expandedThreads[seg.key]);
              const visible = isOpen ? seg.items : [seg.items[seg.items.length - 1]!];
              return (
                <div className="thread" key={seg.key}>
                  <button className="thread-toggle" onClick={() => toggleThread(seg.key)}>
                    <Icon name={isOpen ? 'up' : 'down'} />
                    <span>
                      {isOpen ? '收起成员协作' : '成员协作'} · {seg.items.length} 条
                    </span>
                  </button>
                  {visible.map((it) => renderLiveMsg(it, `${seg.key}_${it.seq}`))}
                </div>
              );
            })}

          {safeLiveRoom === 'team' && (
            <>
              {allPeerMsgs.length === 0 ? (
                <div className="sys">── 暂无成员间消息 ──</div>
              ) : (
                allPeerMsgs.map((it) => renderLiveMsg(it))
              )}
              {view.gate?.status === 'passed' && <div className="sys">── ✓ 验收通过 ──</div>}
            </>
          )}

          {safeLiveRoom !== 'main' && safeLiveRoom !== 'team' && activeMember && (() => {
            const vis = resolveMemberVisual(view, activeMember, activeMember.id === rId, frame);
            const scope = activeMember.writablePaths.length
              ? activeMember.writablePaths.join(' · ')
              : '整个工作区';
            const memberItems = view.items.filter(
              (it) =>
                it.from === activeMember.id ||
                it.to === activeMember.id ||
                it.subjectId === activeMember.id,
            );
            return (
              <>
                <div className="profile-card">
                  <div className="row">
                    <Avatar face={vis.face} cls={vis.cls} />
                    <strong style={{ color: vis.color }}>{activeMember.name}</strong>
                    <span className="kv">
                      · {activeMember.model || '-'} · {memberStatusText(view, activeMember)}
                    </span>
                  </div>
                  {activeMember.instructions && <div className="desc">{activeMember.instructions}</div>}
                  <div className="kv">
                    可写范围：{scope}
                    {activeMember.waitState?.waitingFor.length
                      ? ` · 等待：${activeMember.waitState.waitingFor.map((w) => actorLabel(view, w)).join(', ')}`
                      : ''}
                  </div>
                  {activeMember.touchedFiles.length > 0 && (
                    <div className="profile-files">
                      {activeMember.touchedFiles.map((f) => (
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
                {memberItems.length === 0 ? (
                  <div className="sys">── 暂无活动记录 ──</div>
                ) : (
                  memberItems.map((it) => renderLiveMsg(it))
                )}
              </>
            );
          })()}
        </div>
      </div>

      <div className="typing">{liveTyping}</div>

      <div id="reply">
        <div>
          {view.status === 'waiting' && safeLiveRoom === 'main' ? (
            <div className="answer-card">
              <div className="answer-lead">
                <span className="qmark">?</span>
                <span>{actorLabel(view, view.question?.actorId ?? rId)} 请你确认</span>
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
                      ? '补充说明（可选），Enter 发送给总包，Shift+Enter 换行'
                      : '输入你的答复，按 Enter 发送给总包（Shift+Enter 换行）'
                  }
                />
                <button
                  className="answer-send"
                  disabled={submitting || (!liveSelectedChoice && !liveAnswerDraft.trim())}
                  onClick={() => void handleLiveAnswer()}
                >
                  答复总包 <Icon name="send" />
                </button>
              </div>
            </div>
          ) : safeLiveRoom === 'main' ? (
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
                      ? '输入 / 可调用界面命令（完整任务运行需在 Tauri 桌面环境中启动）'
                      : view.status === 'idle'
                        ? '输入任务目标，或输入 / 弹出命令菜单（Enter 发送，Shift+Enter 换行）'
                        : view.status === 'running'
                          ? '给总包发消息或输入 / 调用命令（不会打断成员干活）'
                          : '追加需求或输入 / 调用命令，团队还在待命（Enter 发送）'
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
            <div className="inbar">
              <span className="y prompt-chevron">›</span>
              <textarea
                rows={1}
                value={chatInput}
                onChange={(e) => {
                  setChatInput(e.target.value);
                  autoResizeTextarea(e.currentTarget);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleLiveSend(activeMember.id);
                  }
                }}
                placeholder={`给 ${activeMember.name} 发补充说明（不打断当前步骤，Enter 发送）`}
              />
              <button
                className="send-pill"
                disabled={submitting || !chatInput.trim()}
                onClick={() => void handleLiveSend(activeMember.id)}
              >
                发送
              </button>
            </div>
          ) : (
            <div className="inbar">
              <span className="ro">
                ◌ 当前为观察模式，{safeLiveRoom === 'team' ? '群聊只读' : '仅运行中的成员可接收补充消息'}
              </span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
