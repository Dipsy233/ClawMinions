import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from '../state/store.js';
import type { RunSource } from '../source/types.js';
import type { ConvItem, RunView } from '../model/view-model.js';
import type { UiSkin } from '../skin/types.js';
import { listThemeNames, lookupTheme } from '../skin/presets.js';
import { saveUserPreference, withWords } from '../skin/loader.js';
import { createStyler, type Styler } from '../term/ansi.js';
import { InlineScreen } from '../term/inline-screen.js';
import { KeyParser, LineEditor, type KeyEvent } from '../term/keys.js';
import { truncateAnsi, visWidth, wrapAnsi } from '../term/width.js';
import { rootId } from '../adapter/reduce.js';
import { parseLanguage, parseStyle, type WordKey } from '../i18n/words.js';
import { actorName, itemText, renderAvatar, t } from './format.js';
import { brandGlyph, runMeters, runStatusText, shortenPath, type PanelId } from './top-bar.js';
import { nextThemeName, runTuiApp, windowTitle } from './controller.js';
import { renderExitReceipt } from './receipt.js';

export interface SlashCommand {
  name: string;
  aliases?: string[];
  desc: WordKey;
  arg?: string;
}

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { name: 'crew', desc: 'cmd.crew' },
  { name: 'stats', desc: 'cmd.stats' },
  { name: 'files', desc: 'cmd.files' },
  { name: 'group', desc: 'cmd.group' },
  { name: 'dashboard', desc: 'cmd.dashboard' },
  { name: 'style', desc: 'cmd.style', arg: 'ship|plain' },
  { name: 'language', aliases: ['lang'], desc: 'cmd.language', arg: 'zh|en' },
  { name: 'theme', desc: 'cmd.theme', arg: listThemeNames().join('|') },
  { name: 'help', desc: 'cmd.help' },
  { name: 'exit', aliases: ['quit'], desc: 'cmd.exit' },
];

export function findCommand(name: string): SlashCommand | undefined {
  const n = name.toLowerCase();
  return SLASH_COMMANDS.find(c => c.name === n || c.aliases?.includes(n));
}

/** Commands matching what was typed after `/`: prefix matches first, then names that merely contain it. */
export function suggestCommands(input: string): SlashCommand[] {
  if (!input.startsWith('/') || input.includes(' ')) return [];
  const q = input.slice(1).toLowerCase();
  const names = (c: SlashCommand) => [c.name, ...(c.aliases ?? [])];
  const prefix = SLASH_COMMANDS.filter(c => names(c).some(n => n.startsWith(q)));
  const contains = SLASH_COMMANDS.filter(c => !prefix.includes(c) && names(c).some(n => n.includes(q)));
  return [...prefix, ...contains];
}

interface CommandOption { value: string; label: string }

/** Commands that take one of a fixed set of values open a picker instead of expecting typed arguments. */
const COMMAND_OPTIONS: Record<string, { list: (skin: UiSkin) => CommandOption[]; current: (skin: UiSkin) => string }> = {
  style: {
    list: skin => [{ value: 'ship', label: t(skin, 'style.ship') }, { value: 'plain', label: t(skin, 'style.plain') }],
    current: skin => skin.words.style,
  },
  language: {
    list: skin => [{ value: 'zh', label: t(skin, 'lang.zh') }, { value: 'en', label: t(skin, 'lang.en') }],
    current: skin => skin.words.lang,
  },
  theme: {
    list: () => listThemeNames().map(n => ({ value: n, label: n })),
    current: skin => skin.theme.name,
  },
};

export interface Suggestion {
  /** Command line to run (or, with `menu`, to put in the input to open the option picker). */
  run: string;
  label: string;
  desc: string;
  current?: boolean;
  menu?: boolean;
}

/** The selectable list under the input: matching commands, or the options of `/style ` / `/language ` / `/theme `. */
export function buildSuggestions(input: string, skin: UiSkin): Suggestion[] {
  if (!input.startsWith('/')) return [];
  const space = input.indexOf(' ');
  if (space < 0) {
    return suggestCommands(input).map(c => ({
      run: COMMAND_OPTIONS[c.name] ? `/${c.name} ` : `/${c.name}`,
      label: `/${c.name}`,
      desc: t(skin, c.desc),
      menu: Boolean(COMMAND_OPTIONS[c.name]),
    }));
  }
  const cmd = findCommand(input.slice(1, space));
  const opts = cmd ? COMMAND_OPTIONS[cmd.name] : undefined;
  if (!cmd || !opts) return [];
  const q = input.slice(space + 1).trim().toLowerCase();
  const current = opts.current(skin);
  return opts.list(skin)
    .filter(o => !q || o.value.startsWith(q) || o.label.toLowerCase().startsWith(q))
    .map(o => ({ run: `/${cmd.name} ${o.value}`, label: o.value, desc: o.label === o.value ? '' : o.label, current: o.value === current }));
}

/** Initial highlight: the current value in an option picker, otherwise the best match. */
export const defaultSelection = (list: readonly Suggestion[]): number => Math.max(0, list.findIndex(s => s.current));

/** Acts are noisy in a scrollback; the live status line shows what everyone is doing instead. */
export const inlineVisible = (it: ConvItem): boolean => it.kind !== 'act';

const isBlock = (kind: ConvItem['kind']) => kind === 'user' || kind === 'ask' || kind === 'deliver' || kind === 'notify';

/** Scrollback lines for one conversation item (pure; used by the live app, `--dump inline` and tests). */
export function renderInlineItem(it: ConvItem, v: RunView, skin: UiSkin, st: Styler, width: number): string[] {
  const w = Math.max(20, width - 1);
  const who = actorName(v, it.from, skin);
  const sender = it.from ? v.members[it.from] : undefined;
  const av = renderAvatar(sender, v, skin, st);
  const text = itemText(v, skin, it);
  const body = (role: 'waiting' | 'done' | 'brand' | 'text') => {
    const bar = role === 'text' ? st.dim('┃ ') : st.fg(role, '┃ ');
    return wrapAnsi(text, w - 4).map(l => `  ${bar}${role === 'text' || role === 'brand' ? l : st.fg(role, l)}`);
  };

  switch (it.kind) {
    case 'user': {
      const rId = rootId(v);
      const to = it.to && it.to !== rId ? ` ${skin.glyphs.arrowRight} ${actorName(v, it.to, skin)}` : '';
      const label = `${t(skin, 'role.you')}${to} ${skin.glyphs.prompt} `;
      const lines = wrapAnsi(text, w - visWidth(label));
      return lines.map((l, i) => (i === 0 ? `${st.bold(label, 'userText')}${st.fg('userText', l)}` : `${' '.repeat(visWidth(label))}${st.fg('userText', l)}`));
    }
    case 'ask':
      return [`${av}${st.bold(who, 'waiting')} ${st.dim(t(skin, 'chat.ask'))}`, ...body('waiting')];
    case 'deliver':
      return [`${av}${st.bold(who, 'done')} ${st.dim(t(skin, 'chat.deliver'))}`, ...body('done')];
    case 'notify':
      return [`${av}${st.bold(who, 'brand')} ${st.dim(t(skin, 'chat.progress'))}`, ...body('brand')];
    case 'msg': {
      const target = actorName(v, it.to, skin);
      const first = text.split('\n')[0] ?? '';
      const more = text.includes('\n') ? ' …' : '';
      return [truncateAnsi(`  ${av}${st.muted(who)} ${st.dim(`${skin.glyphs.arrowRight} ${target}`)}  ${st.dim(first + more)}`, w)];
    }
    case 'sys':
      return wrapAnsi(`· ${text}`, w - 2, '  ').map(l => `  ${st.dim(l)}`);
    case 'warn':
      return wrapAnsi(`! ${who !== '?' ? who + ': ' : ''}${text}`, w - 2, '  ').map(l => `  ${st.fg('retry', l)}`);
    case 'err':
      return wrapAnsi(`✗ ${who !== '?' ? who + ': ' : ''}${text}`, w - 2, '  ').map(l => `  ${st.fg('error', l)}`);
    case 'act':
      return [];
  }
}

export interface LiveContext {
  editor: LineEditor;
  frame: number;
  toast: string;
  ctrlCArmed: boolean;
  /** Highlighted row in the suggestion list. */
  selected?: number;
  canReply: boolean;
  canNote: boolean;
  canFollowUp: boolean;
}

/** The redrawn bottom region: command suggestions, input line, status line, hint line. */
export function renderLiveRegion(
  v: RunView,
  skin: UiSkin,
  st: Styler,
  width: number,
  ctx: LiveContext,
): { lines: string[]; cursor: { row: number; col: number } } {
  const lines: string[] = [];
  const g = skin.glyphs;
  const value = ctx.editor.value;

  const list = buildSuggestions(value, skin);
  if (list.length) {
    const sel = Math.min(Math.max(0, ctx.selected ?? defaultSelection(list)), list.length - 1);
    const rows = 6;
    const start = Math.max(0, Math.min(sel - rows + 1, list.length - rows));
    const labelW = Math.max(...list.map(s => visWidth(s.label))) + 2;
    list.slice(start, start + rows).forEach((s, i) => {
      const on = start + i === sel;
      const mark = s.current ? st.fg('done', ' ✓') : '';
      const row = `${on ? st.fg('brand', g.prompt) : ' '} ${st.fg('brand', s.label)}${' '.repeat(labelW - visWidth(s.label))}${st.muted(s.desc)}${mark}`;
      lines.push(on ? st.selected(` ${row} `) : ` ${row}`);
    });
  }
  lines.push(st.fg('border', '─'.repeat(Math.max(1, width - 1))));

  // Just the prompt glyph; its colour and the placeholder say what Enter will do.
  let role: 'waiting' | 'brand' | 'dim' = 'brand';
  let placeholder = t(skin, 'inl.phIdle');
  if (ctx.canReply) {
    role = 'waiting';
    placeholder = t(skin, 'inl.phWait', { who: actorName(v, v.question?.actorId, skin) });
  } else if (ctx.canNote) {
    placeholder = t(skin, 'inl.phRun', { who: t(skin, 'role.root') });
  } else if (ctx.canFollowUp) {
    placeholder = t(skin, 'inl.phDone');
  } else {
    role = 'dim';
  }
  if (value.startsWith('/')) role = 'dim';
  const promptText = `${g.prompt} `;
  const prompt = ` ${role === 'dim' ? st.dim(promptText) : st.bold(promptText, role)}`;
  const promptW = visWidth(prompt);
  const avail = Math.max(4, width - 2 - promptW);

  let before = ctx.editor.beforeCursor;
  while (visWidth(before) > avail - 1 && before.length > 0) before = before.slice(1);
  const trimmedLeft = before.length < ctx.editor.beforeCursor.length;
  if (trimmedLeft && before.length > 0) before = '…' + before.slice(1);
  const after = truncateAnsi(ctx.editor.afterCursor, Math.max(0, avail - visWidth(before)));
  const inputText = ctx.editor.isEmpty ? st.dim(truncateAnsi(placeholder, avail)) : `${before}${after}`;
  const cursorRow = lines.length;
  lines.push(`${prompt}${inputText}`);

  // One status line: boat · run status · time · cost · budget · cache hit, then hint / toast.
  const done = v.status === 'completed' || v.status === 'stopped';
  const boat = st.bold(brandGlyph(v, skin, ctx.frame), 'brand');
  const members = Object.values(v.members);
  const input = members.reduce((s, m) => s + m.usage.input, 0);
  const cached = members.reduce((s, m) => s + m.usage.cached, 0);
  const cache = input > 0 ? `  ${st.dim(t(skin, 'm.hit'))} ${st.fg('done', Math.round((cached / input) * 100) + '%')}` : '';
  const tail = ctx.ctrlCArmed
    ? st.bold(t(skin, 'inl.ctrlc'), 'error')
    : ctx.toast
      ? st.fg('brand', `✦ ${ctx.toast}`)
      : st.dim(t(skin, done ? 'inl.hintDone' : 'inl.hint'));
  lines.push(` ${boat} ${runStatusText(v, skin, st)}  ${runMeters(v, skin, st)}${cache}  ${st.dim('·')} ${tail}`);

  return { lines, cursor: { row: cursorRow, col: promptW + visWidth(before) } };
}

export function renderInlineHeader(skin: UiSkin, st: Styler, workspace: string, width: number): string[] {
  return [`${st.bold(skin.glyphs.brandIcon, 'brand')} ${st.bold('ClawMinions', 'brand')}  ${st.muted(shortenPath(workspace, Math.max(10, width - 24)))}`, ''];
}

export function renderHelp(skin: UiSkin, st: Styler): string[] {
  const nameW = Math.max(...SLASH_COMMANDS.map(c => c.name.length + (c.arg ? c.arg.length + 1 : 0))) + 3;
  return [
    st.bold(t(skin, 'inl.helpTitle')),
    ...SLASH_COMMANDS.map(c => {
      const usage = `/${c.name}${c.arg ? ' ' + c.arg : ''}`;
      return `  ${st.fg('brand', usage)}${' '.repeat(Math.max(1, nameW - usage.length))}${st.muted(t(skin, c.desc))}`;
    }),
    '',
  ];
}

/** Whole transcript as plain lines (for `--dump inline` and tests). */
export function renderInlineTranscript(v: RunView, skin: UiSkin, st: Styler, width: number, workspace: string): string[] {
  const out = renderInlineHeader(skin, st, workspace, width);
  let prevBlock = true;
  for (const it of v.items) {
    if (!inlineVisible(it)) continue;
    if (isBlock(it.kind) && !prevBlock) out.push('');
    out.push(...renderInlineItem(it, v, skin, st, width));
    if (isBlock(it.kind)) out.push('');
    prevBlock = isBlock(it.kind);
  }
  const live = renderLiveRegion(v, skin, st, width, {
    editor: new LineEditor(), frame: 0, toast: '', ctrlCArmed: false,
    canReply: v.status === 'waiting', canNote: v.status === 'running', canFollowUp: v.status === 'completed',
  });
  return [...out, ...live.lines];
}

async function shouldShowStyleTip(workspace: string): Promise<boolean> {
  const marker = join(workspace, '.claw', '.style-tip');
  if (await stat(marker).catch(() => undefined)) return false;
  try {
    await mkdir(join(workspace, '.claw'), { recursive: true });
    await writeFile(marker, new Date().toISOString() + '\n', 'utf8');
  } catch { /* read-only workspace: show the tip every time */ }
  return true;
}

export interface InlineAppOptions {
  store: Store;
  source: RunSource;
  initialSkin: UiSkin;
  /** Persist `/style`, `/language`, `/theme` to ~/.clawminions/ui.json (default true). */
  persist?: boolean;
  /** Terminal streams (tests inject fakes). */
  io?: TerminalIo;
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

  pending.push(...renderInlineHeader(skin, st, source.workspace, screen.columns));
  if (await shouldShowStyleTip(source.workspace)) {
    pending.push(st.dim(t(skin, 'inl.tip', { style: t(skin, skin.words.style === 'ship' ? 'style.ship' : 'style.plain') })), '');
  }

  const canReply = () => store.getSnapshot().view.status === 'waiting' && Boolean(source.reply);
  const canNote = () => store.getSnapshot().view.status === 'running' && Boolean(source.sendNote);
  const canFollowUp = () => {
    const s = store.getSnapshot().view.status;
    return (s === 'completed' || s === 'stopped') && Boolean(source.followUp);
  };

  const showToast = (msg: string) => {
    toast = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast = ''; paint(); }, 2600);
  };

  const collectHistory = (v: RunView): string[] => {
    const out = pending;
    pending = [];
    let start = v.items.length;
    while (start > 0 && v.items[start - 1]!.seq > lastSeq) start--;
    const width = screen.columns;
    for (let i = start; i < v.items.length; i++) {
      const it = v.items[i]!;
      lastSeq = it.seq;
      if (!inlineVisible(it)) continue;
      if (isBlock(it.kind) && !prevBlock) out.push('');
      out.push(...renderInlineItem(it, v, skin, st, width));
      if (isBlock(it.kind)) out.push('');
      prevBlock = isBlock(it.kind);
    }
    return out;
  };

  const syncSignals = (v: RunView) => {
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
    const spin = v.status === 'running';
    if (spin && !spinTimer) spinTimer = setInterval(() => { frame++; paint(); }, 180);
    else if (!spin && spinTimer) { clearInterval(spinTimer); spinTimer = undefined; }
  };

  /** Keep the highlight while the input stays the same; reset it whenever the typed text changes. */
  function currentSelection(): number {
    const value = editor.value;
    if (value !== selectedFor) {
      selectedFor = value;
      selected = defaultSelection(buildSuggestions(value, skin));
    }
    return selected;
  }

  function paint(): void {
    if (overlay) return;
    const v = store.getSnapshot().view;
    syncSignals(v);
    const history = collectHistory(v);
    const live = renderLiveRegion(v, skin, st, screen.columns, {
      editor, frame, toast, ctrlCArmed, canReply: canReply(), canNote: canNote(), canFollowUp: canFollowUp(), selected: currentSelection(),
    });
    screen.update(history, live.lines, live.cursor);
  }

  const save = (patch: Parameters<typeof saveUserPreference>[0]) => {
    if (persist) void saveUserPreference(patch).catch(() => undefined);
  };

  const note = (what: WordKey, value: string) => {
    pending.push(`  ${st.dim('· ' + t(skin, 'inl.set', { what: t(skin, what), v: value }))}`);
  };

  const openOverlay = async (panel: PanelId, conv?: string) => {
    overlay = true;
    skin = await runTuiApp({ store, source, initialSkin: skin, initialPanel: panel, initialConv: conv, embedded: true, io });
    st = createStyler(skin);
    overlay = false;
    paint();
  };

  let finish: () => void = () => {};

  const runCommand = (raw: string) => {
    const [head = '', ...rest] = raw.slice(1).trim().split(/\s+/);
    const arg = rest.join(' ');
    const cmd = findCommand(head);
    if (!cmd) { showToast(t(skin, 'inl.unknown', { c: '/' + head })); return; }
    switch (cmd.name) {
      case 'crew': void openOverlay('tree'); return;
      case 'stats': void openOverlay('stats'); return;
      case 'files': void openOverlay('diff'); return;
      case 'group': void openOverlay('chat', 'group'); return;
      case 'dashboard': void openOverlay('chat', 'root'); return;
      case 'style': {
        const style = parseStyle(arg) ?? (skin.words.style === 'ship' ? 'plain' : 'ship');
        skin = withWords(skin, { style });
        save({ style });
        note('what.style', t(skin, style === 'ship' ? 'style.ship' : 'style.plain'));
        return;
      }
      case 'language': {
        const language = parseLanguage(arg) ?? (skin.words.lang === 'zh' ? 'en' : 'zh');
        skin = withWords(skin, { language });
        save({ language });
        note('what.language', t(skin, language === 'zh' ? 'lang.zh' : 'lang.en'));
        return;
      }
      case 'theme': {
        const wanted = arg.trim().toLowerCase();
        const name = wanted && listThemeNames().includes(wanted) ? wanted : nextThemeName(skin.theme.name);
        skin = { ...skin, theme: lookupTheme(name) };
        st = createStyler(skin);
        save({ theme: name });
        note('what.theme', name);
        return;
      }
      case 'help':
        pending.push(...renderHelp(skin, st));
        return;
      case 'exit': {
        const s = store.getSnapshot().view.status;
        if (s === 'completed' || s === 'stopped' || exitArmed) { finish(); return; }
        exitArmed = true;
        showToast(t(skin, 'inl.exitRunning'));
        clearTimeout(exitTimer);
        exitTimer = setTimeout(() => { exitArmed = false; }, 5000);
        return;
      }
    }
  };

  const submit = () => {
    const text = editor.value.trim();
    if (!text) return;
    editor.clear();
    if (text.startsWith('/')) { runCommand(text); return; }
    const v = store.getSnapshot().view;
    if (canReply()) { void source.reply?.(text); return; }
    if (canNote()) {
      try {
        source.sendNote?.(text);
        showToast(t(skin, 'inl.noted', { who: actorName(v, rootId(v), skin) }));
      } catch (err) {
        showToast(t(skin, 'toast.noteFail', { e: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }
    if (canFollowUp()) { void source.followUp?.(text); return; }
    showToast(t(skin, 'inl.cannotSend'));
  };

  const handleKey = (ev: KeyEvent): boolean => {
    if (ev.kind === 'ctrl' && ev.key === 'c') {
      const s = store.getSnapshot().view.status;
      if (ctrlCArmed || s === 'completed' || s === 'stopped') return true;
      ctrlCArmed = true;
      clearTimeout(ctrlCTimer);
      ctrlCTimer = setTimeout(() => { ctrlCArmed = false; paint(); }, 2000);
      return false;
    }
    const list = buildSuggestions(editor.value, skin);
    if (list.length) {
      const sel = Math.min(currentSelection(), list.length - 1);
      const pick = list[sel]!;
      if (ev.kind === 'up' || ev.kind === 'down') {
        selected = (sel + (ev.kind === 'up' ? -1 : 1) + list.length) % list.length;
        return false;
      }
      if (ev.kind === 'tab') { editor.set(pick.run); return false; }
      if (ev.kind === 'enter') {
        // A command with fixed options opens its picker; anything else runs the highlighted entry.
        if (pick.menu) editor.set(pick.run);
        else { editor.clear(); runCommand(pick.run); }
        return false;
      }
    }
    if (ev.kind === 'enter') { submit(); return false; }
    if (ev.kind === 'escape') { editor.clear(); return false; }
    editor.handle(ev);
    return false;
  };

  await new Promise<void>(resolveExit => {
    let done = false;
    finish = () => {
      if (done) return;
      done = true;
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
    screen.start(chunk => {
      if (overlay) return;
      for (const ev of keys.feed(chunk)) {
        if (handleKey(ev)) { finish(); return; }
      }
      paint();
    }, () => paint());
    const unsub = store.subscribe(() => paint());
    paint();
    void source.start(store.apply, store.hydrate);
  });

  store.flush();
  if (skin.behavior.receiptOnExit) {
    out.write(renderExitReceipt(store.getSnapshot().view, skin, st, {
      sourceLabel: source.label,
      hosted: source.hosted,
      compact: true,
    }));
  }
}
