import type { Store } from '../state/store.js';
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
import { rootId } from '../adapter/reduce.js';
import { actorName, renderSquadStrip } from './format.js';
import { renderTopBar, type PanelId } from './top-bar.js';
import { buildConvListIds, renderChatPanel, type MemberSortMode } from './chat-panel.js';
import { renderTreePanel } from './tree-panel.js';
import { renderStatsPanel } from './stats-panel.js';
import { DiffCache, renderDiffPanel } from './diff-panel.js';
import { renderExitReceipt } from './receipt.js';

const PANELS: readonly PanelId[] = ['chat', 'tree', 'stats', 'diff'];
const FILTERS: readonly TreeFilter[] = ['all', 'active', 'attention', 'retired'];
const AVATAR_CYCLE = ['kaomoji', 'claw', 'minimal', 'none'] as const;

const THEME_NOTES: Record<string, string> = {
  pink: 'GTA 罪恶都市 · 霓虹晚霞粉',
  yellow: 'GTA 洛圣都 · 落日流金黄',
  green: 'GTA 格罗夫街 · 翡翠绿',
};

export async function runTuiApp(options: {
  store: Store;
  source: RunSource;
  initialSkin: UiSkin;
}): Promise<void> {
  const { store, source } = options;
  let skin: UiSkin = options.initialSkin;
  let styler: Styler = createStyler(skin);

  const screen = new DifferentialScreen();
  const keyParser = new KeyParser();
  const editor = new LineEditor();
  const diffCache = new DiffCache();

  let panel: PanelId = 'chat';
  let conv = 'root';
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
  let prevStatus = '';
  let toast = '';
  let toastTimer: NodeJS.Timeout | undefined;

  const showToast = (msg: string) => {
    toast = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast = '';
      paint();
    }, 2200);
  };

  const syncSpinTimer = () => {
    const v = store.getSnapshot().view;
    const shouldSpin = v.status === 'running';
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
      if (v.status === 'waiting' && skin.behavior.bellOnQuestion) {
        screen.bell();
      }
      prevStatus = v.status;
    }
    if (skin.behavior.osc7501Status) {
      if (v.status === 'running') screen.setProgramStatus('working', v.goal);
      else if (v.status === 'waiting') screen.setProgramStatus('blocked', v.question?.text);
      else if (v.status === 'completed') screen.setProgramStatus('done', v.goal);
      else if (v.status === 'stopped') screen.setProgramStatus('error', v.stopReason);
    }
    if (skin.behavior.windowTitle) {
      const prefix = v.status === 'waiting'
        ? '[? 等你拍板] '
        : v.status === 'completed'
          ? '[✓ 已交付] '
          : v.status === 'running'
            ? '[进行中] '
            : '';
      screen.setWindowTitle(`${prefix}ClawMinions${v.goal ? ' · ' + v.goal.slice(0, 32) : ''}`);
    }
  };

  const canAnswerQuestion = (): boolean => {
    const v = store.getSnapshot().view;
    return v.status === 'waiting' && Boolean(source.reply);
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
    const showSquad = skin.behavior.showSquadStrip && rows >= 18;
    const showHints = rows >= 16;
    const headerRows = 1 + (showSquad ? 1 : 0) + 1;
    const footerRows = 2 + (showHints ? 1 : 0);
    const bodyH = Math.max(4, rows - headerRows - footerRows);

    const outLines: string[] = [];
    outLines.push(renderTopBar(v, panel, skin, styler, frame, cols));
    if (showSquad) {
      outLines.push(renderSquadStrip(v, skin, styler, frame, cols));
    }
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
    const liveNoteTarget = noteRecipientId();
    let inputLine: string;
    if (canAnswerQuestion()) {
      const who = actorName(v, v.question?.actorId, skin);
      const prompt = styler.bold(` 💬 回复 ${who} ${skin.glyphs.prompt} `, 'waiting');
      inputLine = `${prompt}${editor.renderWithCursor(c => styler.inverse(c))}`;
    } else if (v.status === 'waiting' && !source.reply) {
      inputLine = styler.fg('waiting', ` ◌ 只读观察模式 · 请执行: clawminions resume "${source.runDir ?? 'latest'}" "你的答复"`);
    } else if (canSendFollowUp()) {
      if (!composerFocused && editor.isEmpty) {
        inputLine = ` ${styler.bold(skin.glyphs.prompt, 'brand')} ${styler.muted('验收满意按 q 结单退出；按 i / Enter 或直接输入中文可唤醒原班热缓存团队追单…')}`;
      } else {
        inputLine = ` ${styler.bold(`追单 (R${v.round + 1}) ${skin.glyphs.prompt}`, 'brand')} ${editor.renderWithCursor(c => styler.inverse(c))} ${styler.dim('(Esc 取消)')}`;
      }
    } else if (liveNoteTarget) {
      const targetLabel = actorName(v, liveNoteTarget, skin);
      if (!composerFocused && editor.isEmpty) {
        inputLine = ` ${styler.dim('◌ 自治运转中 · 按 i / Enter 可随时向')} ${styler.muted(targetLabel)} ${styler.dim('递补充锦囊（不打断当前步骤）')}`;
      } else {
        inputLine = ` ${styler.bold(`递锦囊 → ${targetLabel} ${skin.glyphs.prompt}`, 'brand')} ${editor.renderWithCursor(c => styler.inverse(c))} ${styler.dim('(回车入箱·不打断, Esc 取消)')}`;
      }
    } else if (v.status === 'completed' || v.status === 'stopped') {
      inputLine = styler.muted(' ✓ 运行已结束 · 按 q 退出并打印完整交付单，或切 [3效能] / [4验货] 复盘');
    } else if (panel === 'chat' && conv === 'group') {
      inputLine = styler.dim(' ◌ 协作群聊只读 · 按 Esc 回到总包窗口');
    } else {
      inputLine = styler.dim(' ◌ 只读观察模式 · 仅当需要拍板时自动提醒');
    }
    outLines.push(truncateAnsi(inputLine, cols));

    if (showHints) {
      const done = v.status === 'completed' || v.status === 'stopped';
      const hintLine = ctrlCArmed
        ? styler.bold(' ! 再按一次 Ctrl+C 立即停止运行 ', 'error')
        : toast
          ? styler.fg('brand', ` ✦ ${toast}`)
          : panel === 'chat'
            ? ` Tab/1-4 切视图 · ↑↓ 切会话 · PgUp/PgDn/g/G 滚阅 · i 插话/追单 · o 排序 · f 折叠 · d 验货 · T 主题(${skin.theme.name})${done ? ' · q 退出' : ''}`
            : panel === 'tree'
              ? ` Tab/1-4 切视图 · ↑↓ 选成员 · ←→ 折叠 · Enter 打开对话 · t 自身/子树 · f 筛选 · a 头像 · T 主题(${skin.theme.name})${done ? ' · q 退出' : ''}`
              : panel === 'diff'
                ? ` Tab/1-4 切视图 · ↑↓ 选改动文件 · PgUp/PgDn 滚阅 Diff · a 头像 · T 主题(${skin.theme.name})${done ? ' · q 退出' : ''}`
                : ` Tab/1-4 切视图 · 实时并发泳道与缓存监控 · a 头像(${skin.avatar.id}) · T 主题(${skin.theme.name})${done ? ' · q 退出' : ''}`;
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
    showToast(`已切换头像预设: ${next}`);
  };

  const cycleThemePreset = () => {
    const names = listThemeNames();
    const idx = names.indexOf(skin.theme.name);
    const nextName = names[(idx + 1) % names.length]!;
    skin = { ...skin, theme: lookupTheme(nextName) };
    styler = createStyler(skin);
    const desc = THEME_NOTES[nextName] ? ` (${THEME_NOTES[nextName]})` : '';
    showToast(`已切换主题: ${nextName}${desc}`);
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
    );

    const unsubStore = store.subscribe(() => {
      syncSpinTimer();
      syncTerminalSignals();
      paint();
    });

    function finishExit(): true {
      clearTimeout(ctrlCTimer);
      clearTimeout(toastTimer);
      clearInterval(spinTimer);
      unsubStore();
      source.stop();
      cleanupScreen();
      return true;
    }

    function handleKey(ev: KeyEvent): boolean {
      const v = store.getSnapshot().view;
      const done = v.status === 'completed' || v.status === 'stopped';
      const answering = canAnswerQuestion();
      const followUpReady = canSendFollowUp();
      const noteTarget = noteRecipientId();
      const canCompose = followUpReady || Boolean(noteTarget);
      const typingActive = answering || (canCompose && (composerFocused || !editor.isEmpty));

      if (ev.kind === 'ctrl' && ev.key === 'c') {
        if (ctrlCArmed || done) return finishExit();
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
        if (ev.kind === 'enter') {
          const text = editor.value.trim();
          if (text) {
            editor.clear();
            void source.reply?.(text);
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
          const content = editor.value.trim();
          if (content) {
            editor.clear();
            composerFocused = false;
            chatScroll = 0;
            if (followUpReady) {
              void source.followUp?.(content);
            } else if (noteTarget) {
              try {
                source.sendNote?.(content, noteTarget === rootId(v) ? undefined : noteTarget);
                showToast(`已投递锦囊至 ${actorName(v, noteTarget, skin)}`);
              } catch (err) {
                showToast(`投递失败: ${err instanceof Error ? err.message : String(err)}`);
              }
            }
          }
          return false;
        }
        editor.handle(ev);
        return false;
      }

      if (canCompose && ev.kind === 'enter') {
        composerFocused = true;
        return false;
      }

      if (ev.kind === 'text' && !ev.pasted && ev.text.length === 1 && ev.text.charCodeAt(0) < 0x80) {
        const ch = ev.text;
        if (ch === 'i' && canCompose) { composerFocused = true; return false; }
        if (ch === 'q' && done) return finishExit();
        if (ch === '1') { panel = 'chat'; return false; }
        if (ch === '2') { panel = 'tree'; return false; }
        if (ch === '3') { panel = 'stats'; return false; }
        if (ch === '4' || ch === 'd') { panel = 'diff'; return false; }
        if (ch === 'a') { cycleAvatarPreset(); return false; }
        if (ch === 'T') { cycleThemePreset(); return false; }

        if (panel === 'chat') {
          if (ch === 'o') {
            sortMode = sortMode === 'tree' ? 'activity' : 'tree';
            showToast(`成员列表排序: ${sortMode === 'tree' ? '组织树固定序' : '最近活动序'}`);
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

      if (canCompose && ev.kind === 'text' && (ev.pasted || ev.text.charCodeAt(0) >= 0x80 || ev.text.length > 1)) {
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
    void source.start(store.apply, store.hydrate);
  });

  store.flush();
  if (skin.behavior.receiptOnExit) {
    process.stdout.write(
      renderExitReceipt(store.getSnapshot().view, skin, styler, {
        sourceLabel: source.label,
        hosted: source.hosted,
      }),
    );
  }
}
