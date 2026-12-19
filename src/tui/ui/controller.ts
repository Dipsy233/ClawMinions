import type { AttachmentRef } from '../../core/types/index.js';
import type { Store } from '../../shared/view/store.js';
import type { RunSource } from '../source/types.js';
import type { UiSkin } from '../skin/types.js';
import {
  createClawAvatarProvider, createKaomojiAvatarProvider, createMinimalAvatarProvider,
  listThemeNames, lookupTheme, NONE_AVATAR_PROVIDER,
} from '../skin/presets.js';
import { createStyler, type Styler } from '../term/ansi.js';
import { KeyParser, LineEditor, type KeyEvent } from '../term/keys.js';
import { DifferentialScreen } from '../term/screen.js';
import { truncateAnsi } from '../term/width.js';
import { buildForest, flattenForest, type TreeFilter } from '../model/tree.js';
import { rootId } from '../../shared/view/reduce.js';
import { actorName, renderSquadStrip, t } from './format.js';
import { PANELS, renderTopBar, type PanelId } from './top-bar.js';
import { buildConvListIds, renderChatPanel, SIDEBAR_MIN_WIDTH, type MemberSortMode } from './chat-panel.js';
import { renderTreePanel } from './tree-panel.js';
import { renderStatsPanel } from './stats-panel.js';
import { DiffCache, renderDiffPanel } from './diff-panel.js';
import { renderExitReceipt } from './receipt.js';
import { shouldAutoCheckUpdates } from '../../shared/update.js';
import type { RunView } from '../../shared/view/view-model.js';
import {
  detectDroppedImagePath,
  formatAttachmentChip,
  formatAttachmentChipsLine,
  normalizeDroppedImagePath,
  stageClipboardAttachment,
  type ClipboardImageResult,
} from './attachments.js';

const FILTERS: readonly TreeFilter[] = ['all', 'active', 'attention', 'retired'];
const AVATAR_CYCLE = ['kaomoji', 'claw', 'minimal', 'none'] as const;
/** Single-key shortcuts; any other printable key starts typing a message when input is possible. */
const SHORTCUT_KEYS = new Set(['i', 'q', 'a', 'T', 'o', 'f', 'g', 'G', 't']);

export function windowTitle(v: RunView, skin: UiSkin): string {
  const prefix = v.status === 'waiting'
    ? t(skin, 'title.waiting')
    : v.status === 'completed'
      ? t(skin, 'title.done')
      : v.status === 'running'
        ? t(skin, 'title.running')
        : '';
  return `${prefix}ClawMinions${v.goal ? ' · ' + v.goal.slice(0, 32) : ''}`;
}

export function nextThemeName(current: string): string {
  const names = listThemeNames();
  return names[(names.indexOf(current) + 1) % names.length]!;
}

export interface TuiAppOptions {
  store: Store;
  source: RunSource;
  initialSkin: UiSkin;
  initialPanel?: PanelId;
  initialConv?: string;
  /**
   * Opened from the inline chat (`/crew`, `/stats`, …): input stays owned by the caller, the source is
   * neither started nor stopped, Esc / Ctrl+C / q return to the conversation and no receipt is printed.
   */
  embedded?: boolean;
  /** Terminal streams (tests inject fakes). */
  io?: { stdin: NodeJS.ReadStream; stdout: NodeJS.WriteStream };
  /** Optional custom clipboard image reader (tests inject fakes). */
  clipboardReader?: () => Promise<ClipboardImageResult | undefined>;
}

/** Full-screen dashboard. Resolves with the (possibly re-themed) skin when the user leaves. */
export async function runTuiApp(options: TuiAppOptions): Promise<UiSkin> {
  const { store, source } = options;
  const embedded = Boolean(options.embedded);
  let skin: UiSkin = options.initialSkin;
  let styler: Styler = createStyler(skin);

  const screen = new DifferentialScreen(options.io?.stdout, options.io?.stdin);
  const keyParser = new KeyParser();
  const editor = new LineEditor();
  const diffCache = new DiffCache();

  let panel: PanelId = options.initialPanel ?? 'chat';
  let conv = options.initialConv ?? 'root';
  let sortMode: MemberSortMode = skin.behavior.defaultSort;
  let foldActions = true;
  let chatScroll = 0;
  let lastMaxChatScroll = 0;

  let treeSel = 0;
  const collapsed = new Set<string>();
  let subtreeMode = false;
  let treeFilter: TreeFilter = 'all';

  let diffFileIdx = 0;
  let diffScroll = 0;
  let lastMaxDiffScroll = 0;
  let composerFocused = false;

  let ctrlCArmed = false;
  let ctrlCTimer: NodeJS.Timeout | undefined;
  let spinTimer: NodeJS.Timeout | undefined;
  let frame = 0;
  let prevStatus = store.getSnapshot().view.status;
  let toast = '';
  let toastTimer: NodeJS.Timeout | undefined;
  let pendingAttachments: AttachmentRef[] = [];

  const addPendingAttachment = (att: AttachmentRef) => {
    if (!pendingAttachments.some(existing => existing.id === att.id && existing.uri === att.uri)) {
      pendingAttachments = [...pendingAttachments, att];
    }
  };

  const pasteClipboardIntoDraft = async () => {
    if (!source.stageAttachment) {
      showToast(t(skin, 'inl.cannotSend'));
      return;
    }
    try {
      const staged = await stageClipboardAttachment(input => source.stageAttachment!(input), options.clipboardReader);
      if (!staged) {
        showToast(t(skin, 'inl.clipEmpty'));
        return;
      }
      addPendingAttachment(staged);
      const chip = formatAttachmentChip(staged, pendingAttachments.length - 1);
      showToast(t(skin, 'inl.attached', { chip }));
      paint();
    } catch (err) {
      showToast(`✗ ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const showToast = (msg: string) => {
    toast = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast = '';
      paint();
    }, 2200);
  };

  const syncSpinTimer = () => {
    const shouldSpin = store.getSnapshot().view.status === 'running';
    if (shouldSpin && !spinTimer) {
      spinTimer = setInterval(() => {
        frame++;
        paint();
      }, 180);
    } else if (!shouldSpin && spinTimer) {
      clearInterval(spinTimer);
      spinTimer = undefined;
    }
  };

  const syncTerminalSignals = () => {
    const v = store.getSnapshot().view;
    if (v.status !== prevStatus) {
      if (v.status === 'waiting' && skin.behavior.bellOnQuestion) screen.bell();
      prevStatus = v.status;
    }
    if (skin.behavior.osc7501Status) {
      if (v.status === 'running') screen.setProgramStatus('working', v.goal);
      else if (v.status === 'waiting') screen.setProgramStatus('blocked', v.question?.text);
      else if (v.status === 'completed') screen.setProgramStatus('done', v.goal);
      else if (v.status === 'stopped') screen.setProgramStatus('error', v.stopReason);
    }
    if (skin.behavior.windowTitle) screen.setWindowTitle(windowTitle(v, skin));
  };

  const canAnswerQuestion = (): boolean => {
    const v = store.getSnapshot().view;
    return v.status === 'waiting' && Boolean(source.reply);
  };

  const canStartInitial = (): boolean => {
    const v = store.getSnapshot().view;
    return v.status === 'idle' && Boolean(source.startGoal) && panel === 'chat' && conv === 'root';
  };

  const canSendFollowUp = (): boolean => {
    const v = store.getSnapshot().view;
    return (v.status === 'completed' || v.status === 'stopped') && Boolean(source.followUp) && panel === 'chat' && conv === 'root';
  };

  const noteRecipientId = (): string | undefined => {
    const v = store.getSnapshot().view;
    if (v.status !== 'running' || !source.sendNote || panel !== 'chat' || conv === 'group') return undefined;
    const target = conv === 'root' ? rootId(v) : conv;
    if (!target || v.members[target]?.status === 'retired') return undefined;
    return target;
  };

  const paint = () => {
    const v = store.getSnapshot().view;
    const cols = screen.columns;
    const rows = screen.rows;
    const sidebarOnScreen = panel === 'chat' && cols >= SIDEBAR_MIN_WIDTH;
    const showSquad = skin.behavior.showSquadStrip && rows >= 18 && !sidebarOnScreen;
    const showHints = rows >= 16;
    const headerRows = 1 + (showSquad ? 1 : 0) + 1;
    const hasPendingAtt = pendingAttachments.length > 0;
    const footerRows = 2 + (hasPendingAtt ? 1 : 0) + (showHints ? 1 : 0);
    const bodyH = Math.max(4, rows - headerRows - footerRows);

    const outLines: string[] = [];
    outLines.push(renderTopBar(v, panel, skin, styler, frame, cols, source.workspace));
    if (showSquad) outLines.push(renderSquadStrip(v, skin, styler, frame, cols));
    outLines.push(styler.fg('border', '─'.repeat(cols)));

    if (panel === 'chat') {
      const res = renderChatPanel(v, conv, chatScroll, sortMode, foldActions, skin, styler, frame, cols, bodyH);
      lastMaxChatScroll = res.maxScroll;
      if (chatScroll > res.maxScroll) chatScroll = res.maxScroll;
      outLines.push(...res.lines);
    } else if (panel === 'tree') {
      const treeRows = flattenForest(buildForest(v), collapsed, skin.glyphs, treeFilter, v.question?.actorId);
      if (treeSel >= treeRows.length) treeSel = Math.max(0, treeRows.length - 1);
      outLines.push(...renderTreePanel(v, treeRows, treeSel, collapsed, subtreeMode, treeFilter, skin, styler, frame, cols, bodyH));
    } else if (panel === 'stats') {
      outLines.push(...renderStatsPanel(v, skin, styler, cols, bodyH));
    } else {
      const res = renderDiffPanel(v, source.workspace, diffCache, diffFileIdx, diffScroll, paint, skin, styler, cols, bodyH);
      lastMaxDiffScroll = res.maxDiffScroll;
      outLines.push(...res.lines);
    }

    while (outLines.length < headerRows + bodyH) outLines.push('');

    outLines.push(styler.fg('border', '─'.repeat(cols)));
    if (hasPendingAtt) {
      const chipsText = formatAttachmentChipsLine(pendingAttachments);
      outLines.push(truncateAnsi(` ${styler.fg('brand', chipsText)} ${styler.dim('(/attach clear)')}`, cols));
    }
    const liveNoteTarget = noteRecipientId();
    const cursor = (c: string) => styler.inverse(c);
    let inputLine: string;
    if (canAnswerQuestion()) {
      const who = actorName(v, v.question?.actorId, skin);
      inputLine = `${styler.bold(` ${t(skin, 'in.reply', { who })} ${skin.glyphs.prompt} `, 'waiting')}${editor.renderWithCursor(cursor)}`;
    } else if (v.status === 'waiting' && !source.reply) {
      inputLine = styler.fg('waiting', ` ${t(skin, 'in.readonlyWait', { dir: source.runDir ?? 'latest', ph: t(skin, 'rc.answerPh') })}`);
    } else if (canStartInitial()) {
      inputLine = !composerFocused && editor.isEmpty
        ? ` ${styler.bold(skin.glyphs.prompt, 'brand')} ${styler.muted(t(skin, 'inl.phReady'))}`
        : ` ${styler.bold(skin.glyphs.prompt, 'brand')} ${editor.renderWithCursor(cursor)} ${styler.dim(t(skin, 'in.cancel'))}`;
    } else if (canSendFollowUp()) {
      inputLine = !composerFocused && editor.isEmpty
        ? ` ${styler.bold(skin.glyphs.prompt, 'brand')} ${styler.muted(t(skin, 'in.followIdle'))}`
        : ` ${styler.bold(`${t(skin, 'in.follow', { n: v.round + 1 })} ${skin.glyphs.prompt}`, 'brand')} ${editor.renderWithCursor(cursor)} ${styler.dim(t(skin, 'in.cancel'))}`;
    } else if (liveNoteTarget) {
      const who = actorName(v, liveNoteTarget, skin);
      inputLine = !composerFocused && editor.isEmpty
        ? ` ${styler.dim(t(skin, 'in.noteIdle', { who }))}`
        : ` ${styler.bold(`${t(skin, 'in.note', { who })} ${skin.glyphs.prompt}`, 'brand')} ${editor.renderWithCursor(cursor)} ${styler.dim(t(skin, 'in.noteKeys'))}`;
    } else if (v.status === 'completed' || v.status === 'stopped') {
      inputLine = styler.muted(` ${t(skin, 'in.ended')}`);
    } else if (panel === 'chat' && conv === 'group') {
      inputLine = styler.dim(` ${t(skin, 'in.groupRO')}`);
    } else {
      inputLine = styler.dim(` ${t(skin, 'in.readonly')}`);
    }
    outLines.push(truncateAnsi(inputLine, cols));

    if (showHints) {
      const done = v.status === 'completed' || v.status === 'stopped';
      const tail = embedded ? t(skin, 'hint.back') : done ? t(skin, 'hint.quit') : '';
      const hintKey = panel === 'chat' ? 'hint.chat' : panel === 'tree' ? 'hint.tree' : panel === 'diff' ? 'hint.diff' : 'hint.stats';
      const hintLine = ctrlCArmed
        ? styler.bold(` ${t(skin, 'hint.ctrlc')} `, 'error')
        : toast
          ? styler.fg('brand', ` ✦ ${toast}`)
          : ` ${t(skin, hintKey)}${tail}`;
      outLines.push(styler.dim(truncateAnsi(hintLine, cols)));
    }

    screen.render(outLines);
  };

  const cycleAvatarPreset = () => {
    const idx = AVATAR_CYCLE.indexOf(skin.avatar.id as (typeof AVATAR_CYCLE)[number]);
    const next = AVATAR_CYCLE[(idx + 1) % AVATAR_CYCLE.length]!;
    const avatar = next === 'kaomoji'
      ? createKaomojiAvatarProvider()
      : next === 'claw'
        ? createClawAvatarProvider(true)
        : next === 'minimal'
          ? createMinimalAvatarProvider(false)
          : NONE_AVATAR_PROVIDER;
    skin = { ...skin, avatar };
    showToast(t(skin, 'toast.avatar', { v: next }));
  };

  const cycleThemePreset = () => {
    const nextName = nextThemeName(skin.theme.name);
    skin = { ...skin, theme: lookupTheme(nextName) };
    styler = createStyler(skin);
    showToast(t(skin, 'toast.theme', { v: nextName }));
  };

  await new Promise<void>(resolveExit => {
    const cleanupScreen = screen.enter(
      chunk => {
        for (const ev of keyParser.feed(chunk)) {
          if (handleKey(ev)) {
            resolveExit();
            return;
          }
        }
        paint();
      },
      () => paint(),
      { keepInput: embedded },
    );

    const unsubStore = store.subscribe(() => {
      syncSpinTimer();
      syncTerminalSignals();
      paint();
    });

    let exited = false;
    function finishExit(): true {
      exited = true;
      clearTimeout(ctrlCTimer);
      clearTimeout(toastTimer);
      clearInterval(spinTimer);
      unsubStore();
      if (!embedded) source.stop();
      cleanupScreen();
      return true;
    }

    function handleKey(ev: KeyEvent): boolean {
      const v = store.getSnapshot().view;
      const done = v.status === 'completed' || v.status === 'stopped' || (v.status === 'idle' && Boolean(source.startGoal));
      const answering = canAnswerQuestion();
      const initialReady = canStartInitial();
      const followUpReady = canSendFollowUp();
      const noteTarget = noteRecipientId();
      const canCompose = initialReady || followUpReady || Boolean(noteTarget);
      const typingActive = answering || (canCompose && (composerFocused || !editor.isEmpty || pendingAttachments.length > 0));

      const tryHandleAttachmentCommand = (rawText: string): boolean => {
        const trimmed = rawText.trim();
        if (!trimmed.startsWith('/')) return false;
        const [head = '', ...rest] = trimmed.slice(1).split(/\s+/);
        const arg = rest.join(' ').trim();
        const lower = head.toLowerCase();
        if (lower === 'paste') {
          void pasteClipboardIntoDraft();
          return true;
        }
        if (lower === 'attach' || lower === 'img' || lower === 'image') {
          if (!source.stageAttachment) {
            showToast(t(skin, 'inl.cannotSend'));
            return true;
          }
          if (!arg) {
            showToast(pendingAttachments.length ? formatAttachmentChipsLine(pendingAttachments) : t(skin, 'inl.attachEmpty'));
            return true;
          }
          if (arg.toLowerCase() === 'clear') {
            pendingAttachments = [];
            showToast(t(skin, 'inl.attachCleared'));
            return true;
          }
          const cleanPath = normalizeDroppedImagePath(arg);
          void source.stageAttachment({ path: cleanPath }).then(staged => {
            addPendingAttachment(staged);
            const chip = formatAttachmentChip(staged, pendingAttachments.length - 1);
            showToast(t(skin, 'inl.attached', { chip }));
            paint();
          }).catch(err => {
            showToast(`✗ ${err instanceof Error ? err.message : String(err)}`);
          });
          return true;
        }
        return false;
      };

      if ((ev.kind === 'alt' && ev.key === 'v') || (ev.kind === 'ctrl' && ev.key === 'v')) {
        if (answering || canCompose) {
          composerFocused = true;
          void pasteClipboardIntoDraft();
        }
        return false;
      }

      if (ev.kind === 'text' && ev.pasted && (answering || canCompose) && source.stageAttachment) {
        const dropped = detectDroppedImagePath(ev.text, source.workspace);
        if (dropped) {
          composerFocused = true;
          void source.stageAttachment({ path: dropped }).then(staged => {
            addPendingAttachment(staged);
            const chip = formatAttachmentChip(staged, pendingAttachments.length - 1);
            showToast(t(skin, 'inl.attached', { chip }));
            paint();
          }).catch(err => {
            showToast(`✗ ${err instanceof Error ? err.message : String(err)}`);
          });
          return false;
        }
      }

      if (ev.kind === 'ctrl' && ev.key === 'c') {
        if (embedded || ctrlCArmed || done) return finishExit();
        ctrlCArmed = true;
        clearTimeout(ctrlCTimer);
        ctrlCTimer = setTimeout(() => {
          ctrlCArmed = false;
          paint();
        }, 2000);
        return false;
      }

      if (ev.kind === 'tab' || ev.kind === 'shiftTab') {
        composerFocused = false;
        const delta = ev.kind === 'tab' ? 1 : -1;
        panel = PANELS[(PANELS.indexOf(panel) + delta + PANELS.length) % PANELS.length]!;
        return false;
      }

      if (answering) {
        if (ev.kind === 'escape' && embedded && editor.isEmpty && pendingAttachments.length === 0) return finishExit();
        if (ev.kind === 'enter') {
          const text = editor.submitValue().trim();
          if (text && tryHandleAttachmentCommand(text)) {
            editor.recordHistory(text);
            editor.clear();
            return false;
          }
          if (text || pendingAttachments.length > 0) {
            if (text) editor.recordHistory(text);
            editor.clear();
            const attachments = pendingAttachments.length ? [...pendingAttachments] : undefined;
            pendingAttachments = [];
            void source.reply?.(text || '[Attached image]', attachments);
          }
          return false;
        }
        if (ev.kind === 'pageUp') { chatScroll = Math.min(lastMaxChatScroll, chatScroll + 8); return false; }
        if (ev.kind === 'pageDown') { chatScroll = Math.max(0, chatScroll - 8); return false; }
        editor.handle(ev);
        return false;
      }

      if (typingActive) {
        if (ev.kind === 'escape') {
          editor.clear();
          composerFocused = false;
          return false;
        }
        if (ev.kind === 'enter') {
          const content = editor.submitValue().trim();
          if (content && tryHandleAttachmentCommand(content)) {
            editor.recordHistory(content);
            editor.clear();
            return false;
          }
          if (content || pendingAttachments.length > 0) {
            if (content) editor.recordHistory(content);
            editor.clear();
            composerFocused = false;
            chatScroll = 0;
            const attachments = pendingAttachments.length ? [...pendingAttachments] : undefined;
            const effectiveText = content || '[Attached image]';
            if (initialReady) {
              pendingAttachments = [];
              void source.startGoal?.(effectiveText, attachments);
            } else if (followUpReady) {
              pendingAttachments = [];
              void source.followUp?.(effectiveText, attachments);
            } else if (noteTarget) {
              try {
                source.sendNote?.(effectiveText, noteTarget === rootId(v) ? undefined : noteTarget, attachments);
                pendingAttachments = [];
                showToast(t(skin, 'toast.noted', { who: actorName(v, noteTarget, skin) }));
              } catch (err) {
                showToast(t(skin, 'toast.noteFail', { e: err instanceof Error ? err.message : String(err) }));
              }
            }
          }
          return false;
        }
        editor.handle(ev);
        return false;
      }

      if (embedded && ev.kind === 'escape') return finishExit();

      if (canCompose && ev.kind === 'enter') {
        composerFocused = true;
        return false;
      }

      if (ev.kind === 'text' && !ev.pasted && ev.text.length === 1 && SHORTCUT_KEYS.has(ev.text)) {
        const ch = ev.text;
        if (ch === 'i' && canCompose) { composerFocused = true; return false; }
        if (ch === 'q' && (done || embedded)) return finishExit();
        if (ch === 'a') { cycleAvatarPreset(); return false; }
        if (ch === 'T') { cycleThemePreset(); return false; }

        if (panel === 'chat') {
          if (ch === 'o') {
            sortMode = sortMode === 'tree' ? 'activity' : 'tree';
            showToast(t(skin, 'toast.sort', { v: t(skin, sortMode === 'tree' ? 'sort.tree' : 'sort.activity') }));
            return false;
          }
          if (ch === 'f') {
            foldActions = !foldActions;
            chatScroll = 0;
            return false;
          }
          if (ch === 'g') { chatScroll = lastMaxChatScroll; return false; }
          if (ch === 'G') { chatScroll = 0; return false; }
        } else if (panel === 'tree') {
          if (ch === 't') { subtreeMode = !subtreeMode; return false; }
          if (ch === 'f') {
            treeFilter = FILTERS[(FILTERS.indexOf(treeFilter) + 1) % FILTERS.length]!;
            treeSel = 0;
            return false;
          }
        }
      }

      if (canCompose && ev.kind === 'text' && !(ev.text.length === 1 && SHORTCUT_KEYS.has(ev.text))) {
        composerFocused = true;
        editor.handle(ev);
        return false;
      }

      if (panel === 'chat') {
        const ids = buildConvListIds(v, sortMode, skin.glyphs);
        const cur = Math.max(0, ids.indexOf(conv));
        if (ev.kind === 'up') { conv = ids[Math.max(0, cur - 1)]!; chatScroll = 0; }
        else if (ev.kind === 'down') { conv = ids[Math.min(ids.length - 1, cur + 1)]!; chatScroll = 0; }
        else if (ev.kind === 'pageUp') chatScroll = Math.min(lastMaxChatScroll, chatScroll + 10);
        else if (ev.kind === 'pageDown') chatScroll = Math.max(0, chatScroll - 10);
        else if (ev.kind === 'escape') { conv = 'root'; chatScroll = 0; }
      } else if (panel === 'tree') {
        const treeRows = flattenForest(buildForest(v), collapsed, skin.glyphs, treeFilter, v.question?.actorId);
        const curRow = treeRows[Math.min(treeSel, Math.max(0, treeRows.length - 1))];
        if (ev.kind === 'up') treeSel = Math.max(0, treeSel - 1);
        else if (ev.kind === 'down') treeSel = Math.min(Math.max(0, treeRows.length - 1), treeSel + 1);
        else if (ev.kind === 'left' && curRow) collapsed.add(curRow.node.m.id);
        else if (ev.kind === 'right' && curRow) collapsed.delete(curRow.node.m.id);
        else if (ev.kind === 'enter' && curRow) {
          conv = curRow.node.m.id === rootId(v) ? 'root' : curRow.node.m.id;
          chatScroll = 0;
          panel = 'chat';
        } else if (ev.kind === 'escape') {
          panel = 'chat';
        }
      } else if (panel === 'diff') {
        if (ev.kind === 'up') { diffFileIdx = Math.max(0, diffFileIdx - 1); diffScroll = 0; }
        else if (ev.kind === 'down') { diffFileIdx++; diffScroll = 0; }
        else if (ev.kind === 'pageUp') diffScroll = Math.max(0, diffScroll - 12);
        else if (ev.kind === 'pageDown') diffScroll = Math.min(lastMaxDiffScroll, diffScroll + 12);
        else if (ev.kind === 'escape') panel = 'chat';
      }

      return false;
    }

    syncSpinTimer();
    syncTerminalSignals();
    paint();
    if (!embedded) {
      void source.start(store.apply, store.hydrate);
      if (source.checkForUpdates && shouldAutoCheckUpdates()) {
        void source.checkForUpdates().then(res => {
          if (exited || !res.updateAvailable || !res.latestVersion) return;
          const zh = skin.words.lang === 'zh';
          showToast(
            zh
              ? `发现新版本 v${res.latestVersion} · 退出后运行 clawminions update 更新`
              : `Update v${res.latestVersion} available — run "clawminions update"`,
          );
          paint();
        }).catch(() => {});
      }
    }
  });

  store.flush();
  if (!embedded && skin.behavior.receiptOnExit) {
    process.stdout.write(
      renderExitReceipt(store.getSnapshot().view, skin, styler, {
        sourceLabel: source.label,
        hosted: source.hosted,
      }),
    );
  }
  return skin;
}
