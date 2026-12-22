import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AttachmentRef } from '../../core/types/index.js';
import type { RecentRunSummary } from '../../config/index.js';
import type { PluginSlashCommand } from '../../host/index.js';
import { rootId, type RunView, type Store } from '../../shared/view/index.js';
import type { RunSource } from '../source/types.js';
import type { UiSkin } from '../skin/types.js';
import { listThemeNames, lookupTheme } from '../skin/presets.js';
import { saveUserPreference, withWords } from '../skin/loader.js';
import { createStyler, type Styler } from '../term/ansi.js';
import { InlineScreen } from '../term/inline-screen.js';
import { KeyParser, LineEditor, type KeyEvent } from '../term/keys.js';
import { parseLanguage, parseStyle, type WordKey } from '../i18n/words.js';
import { actorName, t } from './format.js';
import type { PanelId } from './top-bar.js';
import { nextThemeName, runTuiApp, windowTitle } from './controller.js';
import { renderExitReceipt } from './receipt.js';
import { shouldAutoCheckUpdates } from '../../shared/update.js';

import { findCommand, buildSuggestions, defaultSelection, type SuggestionContext } from './inline-suggestions.js';
import { runSlashCommand, type InlineCommandHost } from './inline-commands.js';
import {
  inlineVisible, isBlock, renderInlineItem, renderInlineHeader, renderHelp, renderLiveRegion,
  scanWorkspacePaths, shouldShowStyleTip,
} from './inline-render.js';
import {
  detectDroppedImagePath,
  formatAttachmentChip,
  formatAttachmentChipsLine,
  stageClipboardAttachment,
  type ClipboardImageResult,
} from './attachments.js';

export * from './inline-suggestions.js';
export {
  detectDroppedImagePath,
  formatAttachmentBytes,
  formatAttachmentChip,
  formatAttachmentChipsLine,
  normalizeDroppedImagePath,
  readClipboardImage,
  stageClipboardAttachment,
} from './attachments.js';
export {
  inlineVisible, renderInlineHeader, renderHelp, renderInlineItem, renderInlineTranscript, renderLiveRegion,
} from './inline-render.js';

export interface InlineAppOptions {
  store: Store;
  source: RunSource;
  initialSkin: UiSkin;
  /** Persist `/style`, `/language`, `/theme` to ~/.clawminions/ui.json (default true). */
  persist?: boolean;
  /** Terminal streams (tests inject fakes). */
  io?: TerminalIo;
  /** Optional custom clipboard image reader (tests inject fakes). */
  clipboardReader?: () => Promise<ClipboardImageResult | undefined>;
}

export interface TerminalIo {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
}

/** Default layout: one conversation in the normal scrollback, a small live region, everything else behind `/` commands. */
export async function runInlineApp(options: InlineAppOptions): Promise<void> {
  const { store, source } = options;
  const persist = options.persist ?? true;
  let skin = options.initialSkin;
  let st = createStyler(skin);
  const io = options.io;
  const out = io?.stdout ?? process.stdout;
  const screen = new InlineScreen(out, io?.stdin ?? process.stdin);
  const keys = new KeyParser();
  const editor = new LineEditor();

  let lastSeq = -1;
  let prevBlock = true;
  let pending: string[] = [];
  let overlay = false;
  let frame = 0;
  let toast = '';
  let ctrlCArmed = false;
  let exitArmed = false;
  let selected = 0;
  let selectedFor = '';
  let prevStatus = store.getSnapshot().view.status;
  let spinTimer: NodeJS.Timeout | undefined;
  let toastTimer: NodeJS.Timeout | undefined;
  let ctrlCTimer: NodeJS.Timeout | undefined;
  let exitTimer: NodeJS.Timeout | undefined;
  let recentRuns: RecentRunSummary[] = [];
  let recentRunsFetched = false;
  let recentRunsPending = false;
  let workspaceFiles: string[] = [];
  let filesScannedAt = 0;
  let pendingAttachments: AttachmentRef[] = [];

  pending.push(...renderInlineHeader(skin, st, source.workspace, screen.columns, source));
  if (await shouldShowStyleTip(source.workspace)) {
    pending.push(st.dim(t(skin, 'inl.tip', { style: t(skin, skin.words.style === 'ship' ? 'style.ship' : 'style.plain') })), '');
  }

  const refreshRecentRuns = (force = false) => {
    if (!source.listRecentRuns || recentRunsPending || (recentRunsFetched && !force)) return;
    recentRunsPending = true;
    void source.listRecentRuns().then(r => {
      recentRuns = r;
      recentRunsFetched = true;
      recentRunsPending = false;
      paint();
    }).catch(() => { recentRunsPending = false; });
  };
  const refreshWorkspaceFiles = () => {
    const now = Date.now();
    if (now - filesScannedAt < 6000) return;
    filesScannedAt = now;
    void scanWorkspacePaths(source.workspace).then(f => { workspaceFiles = f; paint(); }).catch(() => {});
  };
  refreshRecentRuns();

  const canStart = () => store.getSnapshot().view.status === 'idle' && Boolean(source.startGoal);
  const canReply = () => store.getSnapshot().view.status === 'waiting' && Boolean(source.reply);
  const canNote = () => store.getSnapshot().view.status === 'running' && Boolean(source.sendNote);
  const canFollowUp = () => {
    const s = store.getSnapshot().view.status;
    return (s === 'completed' || s === 'stopped') && Boolean(source.followUp);
  };

  const showToast = (msg: string) => {
    toast = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast = ''; paint(); }, 2800);
  };

  const suggestContext = (): SuggestionContext => ({
    source,
    recentRuns,
    workspaceFiles,
    pendingAttachmentCount: pendingAttachments.length,
    beforeCursor: editor.beforeCursor,
  });

  const collectHistory = (v: RunView): string[] => {
    const outLines = pending;
    pending = [];
    let start = v.items.length;
    while (start > 0 && v.items[start - 1]!.seq > lastSeq) start--;
    const width = screen.columns;
    for (let i = start; i < v.items.length; i++) {
      const it = v.items[i]!;
      lastSeq = it.seq;
      if (!inlineVisible(it)) continue;
      if (isBlock(it.kind) && !prevBlock) outLines.push('');
      outLines.push(...renderInlineItem(it, v, skin, st, width));
      if (isBlock(it.kind)) outLines.push('');
      prevBlock = isBlock(it.kind);
    }
    return outLines;
  };

  const syncSignals = (v: RunView) => {
    if (v.status !== prevStatus) {
      if (v.status === 'waiting' && skin.behavior.bellOnQuestion) screen.bell();
      if (v.status === 'completed' || v.status === 'stopped') refreshRecentRuns();
      prevStatus = v.status;
    }
    if (skin.behavior.osc7501Status) {
      if (v.status === 'running') screen.setProgramStatus('working', v.goal);
      else if (v.status === 'waiting') screen.setProgramStatus('blocked', v.question?.text);
      else if (v.status === 'completed') screen.setProgramStatus('done', v.goal);
      else if (v.status === 'stopped') screen.setProgramStatus('error', v.stopReason);
    }
    if (skin.behavior.windowTitle) screen.setWindowTitle(windowTitle(v, skin));
    const spin = v.status === 'running';
    if (spin && !spinTimer) spinTimer = setInterval(() => { frame++; paint(); }, 180);
    else if (!spin && spinTimer) { clearInterval(spinTimer); spinTimer = undefined; }
  };

  /** Keep the highlight while the input stays the same; reset it whenever the typed text changes. */
  function currentSelection(): number {
    const value = editor.value;
    if (value.includes('@') || value.startsWith('/attach') || value.startsWith('/img') || value.startsWith('/image')) {
      refreshWorkspaceFiles();
    }
    if (value !== selectedFor) {
      if (value.startsWith('/resume')) refreshRecentRuns(true);
      selectedFor = value;
      selected = defaultSelection(buildSuggestions(value, skin, suggestContext()));
    }
    return selected;
  }

  function paint(): void {
    if (overlay) return;
    const v = store.getSnapshot().view;
    syncSignals(v);
    const history = collectHistory(v);
    const live = renderLiveRegion(v, skin, st, screen.columns, {
      editor,
      frame,
      toast,
      ctrlCArmed,
      canStart: canStart(),
      canReply: canReply(),
      canNote: canNote(),
      canFollowUp: canFollowUp(),
      pendingAttachments,
      selected: currentSelection(),
      suggestCtx: suggestContext(),
    });
    screen.update(history, live.lines, live.cursor);
  }

  const save = (patch: Parameters<typeof saveUserPreference>[0]) => {
    if (persist) void saveUserPreference(patch).catch(() => undefined);
  };

  const note = (what: WordKey, value: string) => {
    pending.push(`  ${st.dim('· ' + t(skin, 'inl.set', { what: t(skin, what), v: value }))}`);
  };

  const pushInfoLines = (lines: string[]) => {
    pending.push(...lines);
    paint();
  };

  const openOverlay = async (panel: PanelId, conv?: string) => {
    overlay = true;
    skin = await runTuiApp({ store, source, initialSkin: skin, initialPanel: panel, initialConv: conv, embedded: true, io });
    st = createStyler(skin);
    overlay = false;
    paint();
  };

  const addPendingAttachment = (att: AttachmentRef) => {
    if (!pendingAttachments.some(existing => existing.id === att.id && existing.uri === att.uri)) {
      pendingAttachments = [...pendingAttachments, att];
    }
  };

  const clearPendingAttachments = () => {
    pendingAttachments = [];
  };

  const pasteClipboardAttachment = async (): Promise<void> => {
    if (!source.stageAttachment) {
      showToast(t(skin, 'inl.cannotSend'));
      return;
    }
    try {
      const staged = await stageClipboardAttachment(input => source.stageAttachment!(input), options.clipboardReader);
      if (!staged) {
        pushInfoLines([`  ${st.dim('· ' + t(skin, 'inl.clipEmpty'))}`]);
        return;
      }
      addPendingAttachment(staged);
      const chip = formatAttachmentChip(staged, pendingAttachments.length - 1);
      showToast(t(skin, 'inl.attached', { chip }));
      paint();
    } catch (err) {
      pushInfoLines([`  ${st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
    }
  };

  const dispatchUserPrompt = (promptText: string, explicitAttachments?: AttachmentRef[]) => {
    const v = store.getSnapshot().view;
    const attachments = explicitAttachments ?? (pendingAttachments.length ? [...pendingAttachments] : undefined);
    const effectiveText = promptText || (attachments?.length ? '[Attached image]' : '');
    if (canReply()) {
      pendingAttachments = [];
      void source.reply?.(effectiveText, attachments);
      return;
    }
    if (canStart()) {
      pendingAttachments = [];
      void source.startGoal?.(effectiveText, attachments);
      return;
    }
    if (canNote()) {
      try {
        source.sendNote?.(effectiveText, undefined, attachments);
        pendingAttachments = [];
        showToast(t(skin, 'inl.noted', { who: actorName(v, rootId(v), skin) }));
      } catch (err) {
        showToast(t(skin, 'toast.noteFail', { e: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }
    if (canFollowUp()) {
      pendingAttachments = [];
      void source.followUp?.(effectiveText, attachments);
      return;
    }
    showToast(t(skin, 'inl.cannotSend'));
  };

  let finish: () => void = () => {};
  const commandHost: InlineCommandHost = {
    source,
    store,
    get skin() { return skin; },
    get st() { return st; },
    get recentRuns() { return recentRuns; },
    get pendingAttachments() { return pendingAttachments; },
    addPendingAttachment,
    clearPendingAttachments,
    pasteClipboardAttachment,
    setSkin: next => { skin = next; st = createStyler(skin); },
    note,
    save,
    pushInfoLines,
    showToast,
    paint,
    dispatchUserPrompt,
    openOverlay,
    resetTranscript: () => { lastSeq = -1; prevBlock = true; store.reset(); },
    invalidateWorkspaceFiles: () => { filesScannedAt = 0; },
    refreshWorkspaceFiles,
    refreshRecentRuns,
    requestExit: () => {
      const s = store.getSnapshot().view.status;
      if (s === 'completed' || s === 'stopped' || s === 'idle' || exitArmed) { finish(); return; }
      exitArmed = true;
      showToast(t(skin, 'inl.exitRunning'));
      clearTimeout(exitTimer);
      exitTimer = setTimeout(() => { exitArmed = false; }, 5000);
    },
    finish: () => finish(),
  };

  const runBangCommand = async (bangLine: string): Promise<void> => {
    const shellCmd = bangLine.replace(/^!+/, '').trim();
    if (!shellCmd) return;
    pushInfoLines([`${st.bold('$ ' + shellCmd, 'brand')}`]);
    try {
      const ac = new AbortController();
      const res = await source.runCommand?.(shellCmd, { signal: ac.signal, timeoutMs: 30_000, outputLimit: 6_000 });
      if (!res) throw new Error('Shell commands are unavailable in this TUI host');
      const combined = [res.stdout.trimEnd(), res.stderr.trimEnd()].filter(Boolean).join('\n');
      const lines = (combined || `(exit ${String(res.exitCode ?? 0)})`).split('\n').map(l => `  ${st.muted(l)}`);
      if (res.exitCode && res.exitCode !== 0) lines.push(`  ${st.fg('error', `(exit ${res.exitCode})`)}`);
      lines.push('');
      pushInfoLines(lines);
    } catch (err) {
      pushInfoLines([`  ${st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`, '']);
    }
  };

  const submit = () => {
    const text = editor.submitValue().trim();
    if (!text && !pendingAttachments.length) return;
    if (text) editor.recordHistory(text);
    editor.clear();
    if (text.startsWith('!')) { void runBangCommand(text); return; }
    if (text.startsWith('/')) { void runSlashCommand(text, commandHost); return; }
    dispatchUserPrompt(text);
  };

  const handleKey = (ev: KeyEvent): boolean => {
    if (ev.kind === 'ctrl' && ev.key === 'c') {
      const s = store.getSnapshot().view.status;
      if (ctrlCArmed || s === 'completed' || s === 'stopped' || s === 'idle') return true;
      ctrlCArmed = true;
      clearTimeout(ctrlCTimer);
      ctrlCTimer = setTimeout(() => { ctrlCArmed = false; paint(); }, 2000);
      return false;
    }
    if ((ev.kind === 'alt' && ev.key === 'v') || (ev.kind === 'ctrl' && ev.key === 'v')) {
      void pasteClipboardAttachment();
      return false;
    }
    if (ev.kind === 'text' && ev.pasted && source.stageAttachment) {
      const dropped = detectDroppedImagePath(ev.text, source.workspace);
      if (dropped) {
        void source.stageAttachment({ path: dropped }).then(staged => {
          addPendingAttachment(staged);
          const chip = formatAttachmentChip(staged, pendingAttachments.length - 1);
          showToast(t(skin, 'inl.attached', { chip }));
          paint();
        }).catch(err => {
          pushInfoLines([`  ${st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
        });
        return false;
      }
    }
    const list = buildSuggestions(editor.value, skin, suggestContext());
    if (list.length) {
      const sel = Math.min(currentSelection(), list.length - 1);
      const pick = list[sel]!;
      if (ev.kind === 'up' || ev.kind === 'down') {
        selected = (sel + (ev.kind === 'up' ? -1 : 1) + list.length) % list.length;
        return false;
      }
      if (ev.kind === 'tab') {
        if (pick.atCompletion) editor.completeAtToken(pick.run);
        else editor.set(pick.run);
        return false;
      }
      if (ev.kind === 'enter') {
        if (pick.atCompletion) {
          editor.completeAtToken(pick.run);
          return false;
        }
        if (pick.menu) editor.set(pick.run);
        else {
          editor.recordHistory(pick.run);
          editor.clear();
          void runSlashCommand(pick.run, commandHost);
        }
        return false;
      }
    }
    if (ev.kind === 'up') { editor.historyPrev(); return false; }
    if (ev.kind === 'down') { editor.historyNext(); return false; }
    if (ev.kind === 'enter') { submit(); return false; }
    if (ev.kind === 'escape') {
      if (!editor.isEmpty) {
        editor.clear();
      } else if (store.getSnapshot().view.status === 'running' && source.cancelRun) {
        source.cancelRun('Stopped by user');
        pending.push(`  ${st.dim('· ' + t(skin, 'inl.stopped'))}`);
      }
      return false;
    }
    editor.handle(ev);
    return false;
  };

  await new Promise<void>(resolveExit => {
    let done = false;
    finish = () => {
      if (done) return;
      done = true;
      keys.dispose();
      clearInterval(spinTimer);
      clearTimeout(toastTimer);
      clearTimeout(ctrlCTimer);
      clearTimeout(exitTimer);
      unsub();
      paint();
      source.stop();
      screen.stop();
      resolveExit();
    };
    const onKeys = (events: KeyEvent[]) => {
      for (const ev of events) {
        if (overlay || done) return;
        if (handleKey(ev)) return finish();
      }
      paint();
    };
    screen.start(chunk => {
      if (!overlay) keys.dispatch(chunk, onKeys);
    }, () => paint());
    const unsub = store.subscribe(() => paint());
    paint();
    void source.start(store.apply, store.hydrate);

    if (source.checkForUpdates && shouldAutoCheckUpdates()) {
      void source.checkForUpdates().then(res => {
        if (done || !res.updateAvailable || !res.latestVersion) return;
        const zh = skin.words.lang === 'zh';
        const notice = zh
          ? `↑ 发现新版本 v${res.latestVersion}（当前 v${res.currentVersion}），退出后运行 clawminions update 即可更新`
          : `↑ Update available: v${res.latestVersion} (current v${res.currentVersion}) — run "clawminions update" to update`;
        pending.push(`  ${st.fg('done', notice)}`, '');
        showToast(zh ? `发现新版本 v${res.latestVersion} · clawminions update` : `Update v${res.latestVersion} available`);
        paint();
      }).catch(() => {});
    }
  });

  store.flush();
  const exitView = store.getSnapshot().view;
  if (skin.behavior.receiptOnExit && exitView.status !== 'idle') {
    out.write(renderExitReceipt(exitView, skin, st, {
      sourceLabel: source.label,
      hosted: source.hosted,
      compact: true,
    }));
  }
}
