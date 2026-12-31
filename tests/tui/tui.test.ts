import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { PassThrough, Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  BUILTIN_THEMES,
  buildWords,
  createKaomojiAvatarProvider,
  createStyler,
  hydrateFromState,
  joinColumns,
  listThemeNames,
  loadCliSkinOverrides,
  loadUserSkinConfig,
  mergeSkinLayers,
  memberAuthorityFlags,
  reduce,
  registerTheme,
  resolveSkin,
  Store,
  SLASH_COMMANDS,
  stripAnsi,
  visWidth,
  wrapAnsi,
  WORD_PACKS,
  renderInlineItem,
  buildForest,
  flattenForest,
  traceWaitChain,
  type AvatarProvider,
} from '../../src/tui/index.js';
import { InlineScreen } from '../../src/tui/term/inline-screen.js';
import { DifferentialScreen } from '../../src/tui/term/screen.js';
import { syncTerminalSignals } from '../../src/tui/ui/terminal-signals.js';
import { KeyParser, LineEditor, type KeyEvent } from '../../src/tui/term/keys.js';
import { renderInlineTranscript, runInlineApp } from '../../src/tui/ui/inline.js';
import { TelemetrySource } from '../../src/tui/source/telemetry-source.js';
import { BridgeSource } from '../../src/tui/source/bridge-source.js';
import { traceWaitChain as sharedTraceWaitChain } from '../../src/presentation/view/index.js';
import { brandGlyph, renderTopBar } from '../../src/tui/ui/top-bar.js';
import { renderSquadStrip } from '../../src/tui/ui/format.js';
import { filterConvItems, renderChatPanel } from '../../src/tui/ui/chat-panel.js';
import { renderTreePanel } from '../../src/tui/ui/tree-panel.js';
import { FileTelemetry } from '../../src/adapters/telemetry/index.js';
import { renderStatsPanel } from '../../src/tui/ui/stats-panel.js';
import { renderExitReceipt } from '../../src/tui/ui/receipt.js';
import { runSlashCommand } from '../../src/tui/ui/inline-commands.js';

const execFileAsync = promisify(execFile);

test('bridge submit methods acknowledge a draft without waiting for a whole turn', async () => {
  const submissions: unknown[][] = [];
  const accept = async (...args: unknown[]) => {
    submissions.push(args);
    return { runId: 'turn', get completion() { assert.fail('execution belongs to the host'); } };
  };
  const source = new BridgeSource({ submitContinuation: accept, submitAnswer: accept } as never);
  const attachments = [{ id: 'shot', kind: 'workspace' as const, uri: 'shot.png', mime: 'image/png', bytes: 27, sha256: 'a'.repeat(64) }];
  await source.followUp('continue', attachments);
  await source.reply('yes', attachments);
  assert.deepEqual(submissions, [['continue', { attachments }], ['yes', undefined, attachments]]);
});

test('TUI reuses the shared wait-chain projection for convergent DAGs and closed cycles', () => {
  assert.equal(traceWaitChain, sharedTraceWaitChain);
  const store = new Store({}, 0);
  const wait = (minionId: string, pending: string[]) => {
    store.apply({ type: 'minion.wait', minionId, data: { mode: 'all', pending } });
    store.flush();
  };
  wait('A', ['B', 'C']);
  wait('B', ['D']);
  wait('C', ['D']);
  assert.deepEqual(traceWaitChain(store.getSnapshot().view, 'A'), { chain: ['B', 'D', 'C'], hasCycle: false });
  wait('D', ['A']);
  assert.equal(traceWaitChain(store.getSnapshot().view, 'A').hasCycle, true);
  wait('D', ['D']);
  assert.equal(traceWaitChain(store.getSnapshot().view, 'D').hasCycle, true);
});

test('TUI distinguishes a productive any-wait, a closed cycle and a normal idle root with children', () => {
  const skin = resolveSkin({ language: 'en' });
  const st = createStyler(skin);
  const store = new Store({}, 0);
  const root = 'minion-0';
  store.apply({ type: 'runtime.start', minionId: root, data: { goal: 'test' } });
  for (const id of [root, 'B', 'C']) {
    store.apply({ type: 'minion.spawn', minionId: id, data: { name: id, parentId: id === root ? null : root } });
  }
  store.apply({ type: 'minion.wait', minionId: 'B', data: { pending: [root] } });
  for (const mode of ['any', 'all']) {
    store.apply({ type: 'minion.wait', minionId: root, data: { pending: ['B', 'C'], mode } });
    store.flush();
    const { view } = store.getSnapshot();
    assert.equal(traceWaitChain(view, root).hasCycle, mode === 'all');
    assert.match(stripAnsi(renderSquadStrip(view, skin, st, 0, 130)), /waiting/);
    const rows = flattenForest(buildForest(view), new Set(), skin.glyphs);
    const detail = stripAnsi(renderTreePanel(view, rows, 0, new Set(), false, 'all', skin, st, 0, 180, 18).join('\n'));
    assert.equal(detail.includes('waiting on each other'), mode === 'all');
  }
  store.apply({ type: 'minion.sleep', minionId: root, data: { normal: true, status: 'idle' } });
  store.flush();
  const strip = stripAnsi(renderSquadStrip(store.getSnapshot().view, skin, st, 0, 130));
  assert.doesNotMatch(strip, /standing by/i);
});

test('receipts list real user messages once, with images, merged askers and independent stop reasons', () => {
  const skin = resolveSkin({ language: 'en' });
  const st = createStyler(skin);
  const store = new Store({}, 0);
  const receipt = (compact = false) => {
    store.flush();
    return stripAnsi(renderExitReceipt(store.getSnapshot().view, skin, st, { sourceLabel: 'run-receipts', hosted: true, compact }));
  };
  store.apply({ type: 'runtime.start', minionId: 'minion-0', data: { goal: 'begin' } });
  for (const id of ['Alpha', 'Beta']) {
    store.apply({ type: 'minion.spawn', minionId: id, data: { name: id, parentId: 'minion-0' } });
    store.apply({ type: 'mailbox.send', minionId: id, data: { messageId: id, to: 'user', content: `sent-${id}`,
      attachments: [{ id: 'shot', uri: 'shot.png', mime: 'image/png' }] } });
    store.apply({ type: 'model.message', minionId: id, data: { content: `draft-${id}` } });
    store.apply({ type: 'user.question', minionId: id, data: { question: `from ${id}?`, mergedQuestion: `through ${id}?` } });
  }
  assert.match(receipt(), /sent-Alpha[\s\S]*shot\.png[\s\S]*sent-Beta[\s\S]*Alpha, Beta[\s\S]*through Beta\?/);
  const { view } = store.getSnapshot();
  assert.deepEqual(flattenForest(buildForest(view), new Set(), skin.glyphs, 'attention', view.question?.actorIds)
    .map(row => row.node.m.id), ['minion-0', 'Alpha', 'Beta']);
  store.apply({ type: 'runtime.stop', data: { reason: 'external-stop' } });
  const stopped = receipt();
  assert.deepEqual(stopped.match(/sent-\w+/g), ['sent-Alpha', 'sent-Beta']);
  assert.match(stopped, /external-stop/);
  assert.doesNotMatch(stopped, /draft-|through Beta/);
  assert.doesNotMatch(receipt(true), /sent-Alpha|sent-Beta/);
});

test('question and notification bodies remain visible without decorative badges, and questions remain answerable', async () => {
  const store = new Store({}, 0);
  store.apply({ type: 'runtime.start', minionId: 'm0', data: { goal: 'question-routing' } });
  store.apply({ type: 'minion.spawn', minionId: 'm0', data: { name: 'orchestrator', parentId: null } });
  store.apply({ type: 'minion.spawn', minionId: 'm1', data: { name: 'Worker', parentId: 'm0' } });
  store.apply({ type: 'user.notify', minionId: 'm1', data: { message: 'notification-body' } });
  store.apply({ type: 'user.question', minionId: 'm1', data: { question: 'question-body?' } });
  store.flush();
  const { view } = store.getSnapshot();
  assert.equal(view.status, 'waiting');
  assert.deepEqual(view.question?.actorIds, ['m1']);
  assert.equal(view.question?.text, 'question-body?');
  for (const language of ['zh', 'en'] as const) {
    const skin = resolveSkin({ language });
    const st = createStyler(skin, { NO_COLOR: '1' });
    const inline = view.items.filter(item => item.kind === 'ask' || item.kind === 'notify')
      .flatMap(item => renderInlineItem(item, view, skin, st, 78)).join('\n');
    const dashboard = renderChatPanel(view, 'root', 0, 'tree', true, skin, st, 0, 78, 25).lines.join('\n');
    for (const text of [inline, dashboard].map(stripAnsi)) {
      assert.match(text, /Worker/);
      assert.match(text, /notification-body/);
      assert.match(text, /question-body\?/);
      assert.doesNotMatch(text, /问你|进展|Asks you|Progress/);
    }
  }
  const answers: unknown[][] = [];
  const source = new BridgeSource({
    async submitAnswer(...args: unknown[]) { answers.push(args); return { runId: 'question-routing' }; },
  } as never);
  await source.reply('answer-body');
  assert.deepEqual(answers, [['answer-body', undefined, undefined]]);
  store.apply({ type: 'user.resume', minionId: 'm1', data: { answer: 'answer-body', recipients: ['m1'] } });
  store.flush();
  assert.equal(store.getSnapshot().view.status, 'running');
  assert.equal(store.getSnapshot().view.question, undefined);
  assert.ok(view.items.some(item => item.kind === 'user' && item.to === 'm1' && item.text === 'answer-body'));
});

test('model usage does not duplicate reported budget totals, including partial failed requests', () => {
  const store = new Store({}, 0);
  const usage = { inputTokens: 80, outputTokens: 20, totalTokens: 100, cachedInputTokens: 50 };
  const minionId = 'm0';
  store.apply({ type: 'budget.tokens', data: { used: 60, maxTokens: 100 } });
  store.apply({ type: 'model.complete', minionId, usage });
  const { view } = store.getSnapshot();
  assert.equal(view.budget.used, 60);
  store.apply({ type: 'budget.tokens', data: { used: 120, maxTokens: 100 } });
  store.apply({ type: 'model.error', minionId, usage });
  assert.equal(view.budget.used, 120);
  assert.equal(view.members[minionId]!.usage.total, 200);
  store.reset();
  store.hydrate({ budget: { budgetTokens: 42 } });
  store.apply({ type: 'model.complete', minionId, usage });
  assert.equal(store.getSnapshot().view.budget.used, 42);
  store.apply({ type: 'runtime.start', minionId, data: { continuedFromPhase: 'completed' } });
  store.apply({ type: 'model.complete', minionId, usage });
  store.flush();
  assert.equal(store.getSnapshot().view.budget.used, 60, 'legacy replay still estimates weighted usage');
});

test('CLI display flags override only explicit skin fields, not inline configuration', async () => {
  const prefs = { language: 'zh', theme: 'orange' } as const;
  const inline = { language: 'en', theme: 'pink' } as const;
  const flags = await loadCliSkinOverrides({ charsetOverride: 'ascii', noBell: true });
  const merged = mergeSkinLayers([prefs, inline, flags]);
  assert.equal(merged.language, 'en');
  assert.equal(merged.theme, 'pink');
  assert.equal(merged.charset, 'ascii');
  assert.equal(merged.behavior?.bellOnQuestion, false);
});

test('/resume keeps the current view until focus changes, then clears it before synchronous snapshots', async () => {
  const store = new Store({}, 0);
  let dir = 'a';
  let state: (value: unknown) => void;
  const source = new BridgeSource({
    get runDir() { return dir; },
    onState(fn: typeof state) { state = fn; return () => {}; },
    onEvent() { return () => {}; },
    async switchSessionToRun(id: string) {
      state({ status: 'waiting', question: 'still here?', goal: 'old' });
      if (id === 'bad') throw new Error('missing run');
      dir = id;
      if (id !== 'silent') state({ status: 'completed', goal: 'new' });
    },
    async startNewSession() { dir = 'standby'; },
  } as never);
  const focused: string[] = [];
  await source.start(store.apply, store.hydrate, () => {
    focused.push(source.runDir);
    store.reset();
  });
  const errors: string[] = [];
  const host = { source, store, st: createStyler(resolveSkin({})), paint() {},
    pushInfoLines(lines: string[]) { errors.push(...lines); } } as never;
  await runSlashCommand('/resume bad', host);
  assert.match(errors.join(''), /missing run/);
  assert.equal(store.getSnapshot().view.status, 'waiting');
  assert.equal(store.getSnapshot().view.question?.text, 'still here?');
  await runSlashCommand('/resume b', host);
  assert.equal(store.getSnapshot().view.goal, 'new');
  await runSlashCommand('/resume b', host);
  await runSlashCommand('/resume silent', host);
  assert.equal(store.getSnapshot().view.status, 'idle');
  await source.startNewSession!();
  assert.deepEqual(focused, ['b', 'silent', 'standby']);
});

test('/budget save persists the current limits through the public command syntax', async () => {
  const calls: unknown[][] = [];
  const notes: string[] = [];
  const skin = resolveSkin({});
  const host = {
    source: {
      getLimitsConfig: () => ({ limits: {} }),
      updateLimitsConfig: async (...args: unknown[]) => {
        calls.push(args);
        return { limits: { maxTokens: 12_000 } };
      },
    },
    store: {}, skin, st: createStyler(skin), recentRuns: [], pendingAttachments: [],
    addPendingAttachment() {}, clearPendingAttachments() {}, setSkin() {},
    note(_what: string, value: string) { notes.push(value); }, save() {}, pushInfoLines() {}, showToast() {},
    paint() {}, dispatchUserPrompt() {}, async openOverlay() {},
    invalidateWorkspaceFiles() {}, refreshWorkspaceFiles() {}, refreshRecentRuns() {}, requestExit() {}, finish() {},
  };
  await runSlashCommand('/budget save', host as never);
  assert.deepEqual(calls, [[{}, { persist: true }]]);
  assert.deepEqual(notes, ['saved (12,000 tok)']);
});

test('recent-run refresh deduplicates pending requests and resume input explicitly refreshes cached history', async () => {
  const source = await readFile('src/tui/ui/inline.ts', 'utf8');
  assert.match(source, /if \(!source\.listRecentRuns \|\| recentRunsPending \|\| \(recentRunsFetched && !force\)\) return/);
  assert.match(source, /if \(value\.startsWith\('\/resume'\)\) refreshRecentRuns\(true\)/);
  assert.match(source, /if \(v\.status === 'completed' \|\| v\.status === 'stopped'\) refreshRecentRuns\(\)/);
});

test('KeyParser keeps split CSI and bracketed paste sequences lossless across chunks', () => {
  const keys = new KeyParser();
  assert.deepEqual(keys.feed('\x1b'), []);
  assert.deepEqual(keys.feed('[1'), []);
  assert.deepEqual(keys.feed('~abc'), [{ kind: 'home' }, { kind: 'text', text: 'abc' }]);

  const splitPaste = new KeyParser();
  assert.deepEqual(splitPaste.feed('\x1b[2'), []);
  assert.deepEqual(splitPaste.feed('00~line 1\r\nline 2\x1b[20'), []);
  assert.deepEqual(splitPaste.feed('1~\rnext'), [{ kind: 'text', text: 'line 1\nline 2', pasted: true }, { kind: 'enter' }, { kind: 'text', text: 'next' }]);

  const mixed = new KeyParser();
  assert.deepEqual(mixed.feed('before\x1b[200~'), [{ kind: 'text', text: 'before' }]);
  assert.deepEqual(mixed.feed('pasted\x1b[201~after'), [
    { kind: 'text', text: 'pasted', pasted: true },
    { kind: 'text', text: 'after' },
  ]);

  const editor = new LineEditor();
  editor.recordHistory('older');
  for (const event of mixed.feed('before\x1b[200~   ↵line\r\n  \x1b[201~after')) editor.handle(event);
  assert.equal(editor.value, 'before   ↵line↵  after');
  assert.ok(editor.historyPrev());
  assert.ok(editor.historyNext());
  assert.equal(editor.submitValue(), 'before   ↵line\n  after');
});

test('KeyParser dispatch delays trailing ESC but never fires during a paste or after exit', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const keys = new KeyParser();
  const events: KeyEvent[] = [];
  const input = (chunk: string) => keys.dispatch(chunk, batch => events.push(...batch));

  input('abc\x1b');
  assert.deepEqual(events.splice(0), [{ kind: 'text', text: 'abc' }]);
  t.mock.timers.tick(30);
  assert.deepEqual(events.splice(0), [{ kind: 'escape' }]);

  input('\x1b');
  input('O');
  input('A');
  t.mock.timers.tick(30);
  assert.deepEqual(events.splice(0), [{ kind: 'up' }]);

  input('\x1b[200~a\x1b');
  t.mock.timers.tick(100);
  input('[Ab\x1b');
  t.mock.timers.tick(100);
  input('[201~');
  assert.deepEqual(events.splice(0), [{ kind: 'text', text: 'a\x1b[Ab', pasted: true }]);

  input('\x1b');
  keys.dispose();
  t.mock.timers.tick(100);
  assert.deepEqual(events, []);
});

test('TUI provides neutral palettes, defaults to yellow/kaomoji, and supports user customization', async t => {
  assert.deepEqual(Object.keys(BUILTIN_THEMES), ['orange', 'pink', 'yellow', 'green']);

  const defaultSkin = resolveSkin({}, { WT_SESSION: '1' });
  assert.equal(defaultSkin.theme.name, 'yellow');
  assert.equal(defaultSkin.behavior.layout, 'inline');
  assert.equal(defaultSkin.words.lang, 'zh');
  assert.deepEqual(Object.keys(defaultSkin.words).sort(), ['lang', 'map']);
  assert.equal(defaultSkin.words.map['role.root'], '领队');
  assert.equal(defaultSkin.words.map['role.you'], '你');
  assert.equal(SLASH_COMMANDS.some(command => command.name === 'style'), false);
  assert.equal(defaultSkin.avatar.id, 'kaomoji');
  assert.equal(defaultSkin.glyphs.mode, 'unicode');

  const idleView = new Store({}, 0).getSnapshot().view;
  for (const charset of ['unicode', 'ascii'] as const) {
    const brandSkin = resolveSkin({ charset }, {});
    const hull = charset === 'unicode' ? '\\_▲_/' : '\\_^_/';
    assert.equal(brandSkin.glyphs.brandIcon, `~~${hull}~~`, 'original brand boat remains visible without a skin option');
    assert.equal(brandSkin.glyphs.brandFrames.length, 8);
    for (const glyph of [brandSkin.glyphs.brandIcon, ...brandSkin.glyphs.brandFrames]) {
      assert.equal(visWidth(glyph), 9, 'static and animated brand boats keep the same column width');
      assert.ok(glyph.includes(hull));
      if (charset === 'ascii') assert.match(glyph, /^[ -~]+$/);
    }
    assert.equal(brandGlyph(idleView, brandSkin, 4), brandSkin.glyphs.brandIcon);
    for (let frame = 0; frame < 16; frame++) {
      assert.equal(brandGlyph({ ...idleView, status: 'running' }, brandSkin, frame), brandSkin.glyphs.brandFrames[Math.floor(frame / 2)]);
    }
  }

  const yellowSkin = resolveSkin({ theme: 'yellow' }, { WT_SESSION: '1' });
  assert.equal(yellowSkin.theme.name, 'yellow');
  assert.equal(yellowSkin.theme.brand, '#ffc83b');

  const greenSkin = resolveSkin({ theme: 'green' }, { WT_SESSION: '1' });
  assert.equal(greenSkin.theme.name, 'green');
  assert.equal(greenSkin.theme.brand, '#3be88a');

  const orangeSkin = resolveSkin({ theme: 'orange' }, { WT_SESSION: '1' });
  assert.equal(orangeSkin.theme.brand, '#ff7b5c');
  assert.equal(resolveSkin({ avatar: 'claw' }, {}).avatar.id, 'kaomoji');

  // Deterministic kaomoji faces stay identical across resume runs with same runId
  const kaomoji = createKaomojiAvatarProvider();
  const face1 = kaomoji.resolve({
    runId: 'run-alpha',
    memberId: 'minion-2',
    memberName: 'qa',
    orderIndex: 2,
    isRoot: false,
    status: 'running',
    charset: 'unicode',
  });
  const face2 = kaomoji.resolve({
    runId: 'run-alpha',
    memberId: 'minion-2',
    memberName: 'qa',
    orderIndex: 2,
    isRoot: false,
    status: 'waiting',
    charset: 'unicode',
  });
  assert.equal(face1.text, face2.text);
  assert.equal(visWidth(face1.text), 5, 'kaomoji pill must maintain exact 5-column cell width');

  // Custom AvatarProvider & custom ThemePalette registration + JSON file override
  const customAvatar: AvatarProvider = {
    id: 'custom-tag',
    cellWidth: 4,
    resolve: ({ isRoot }) => ({ text: isRoot ? '[B!]' : '[w!]', colorIndex: 1, pill: false, dimmed: false }),
  };
  registerTheme({
    ...BUILTIN_THEMES.pink,
    name: 'cyber-custom',
    brand: '#123456',
  });
  assert.ok(listThemeNames().includes('cyber-custom'));

  const dir = await mkdtemp(join(tmpdir(), 'claw-skin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const skinFile = join(dir, 'my-skin.json');
  await writeFile(skinFile, JSON.stringify({
    theme: 'green',
    colors: { waiting: '#abcdef' },
    seals: { writable: '★可写' },
    behavior: { labels: { rootName: '大总管' } },
  }), 'utf8');

  const loadedCfg = await loadUserSkinConfig({ workspace: dir, skinArg: skinFile });
  const customSkin = resolveSkin({ ...loadedCfg, avatar: customAvatar }, { WT_SESSION: '1' });
  assert.equal(customSkin.theme.name, 'green');
  assert.equal(customSkin.theme.waiting, '#abcdef');
  assert.equal(customSkin.glyphs.seals.writable, '★可写');
  assert.equal(customSkin.behavior.labels.rootName, '大总管');
  assert.equal(customSkin.words.map['role.root'], '大总管', 'label overrides win over the wording pack');
  assert.equal(customSkin.avatar, customAvatar, 'custom providers are used without replacing their behavior');

  for (const avatar of ['minimal', { preset: 'minimal', pill: false, asciiRootFace: '^o-' }]) {
    const legacyConfig = await loadUserSkinConfig({
      workspace: dir,
      skinArg: skinFile,
      inlineConfig: {
        avatar, language: 'en', layout: 'dashboard', charset: 'ascii',
        behavior: { bellOnQuestion: false },
      },
    });
    const legacySkin = resolveSkin(legacyConfig, {});
    assert.equal(legacySkin.avatar.id, 'kaomoji', 'removed string and object presets fall back to kaomoji');
    assert.equal(legacySkin.theme.name, 'green');
    assert.equal(legacySkin.theme.waiting, '#abcdef');
    assert.equal(legacySkin.words.lang, 'en');
    assert.equal(legacySkin.words.map['role.root'], '大总管');
    assert.equal(legacySkin.glyphs.mode, 'ascii');
    assert.equal(legacySkin.glyphs.seals.writable, '★可写');
    assert.equal(legacySkin.behavior.layout, 'dashboard');
    assert.equal(legacySkin.behavior.bellOnQuestion, false);
    if (typeof avatar === 'object') {
      const rootBadge = legacySkin.avatar.resolve({
        runId: 'legacy-run', memberId: 'root', memberName: 'root',
        orderIndex: 0, isRoot: true, status: 'idle', charset: 'ascii',
      });
      assert.equal(rootBadge.text, '^o-', 'kaomoji-compatible avatar options survive the fallback');
      assert.equal(rootBadge.pill, false);
    }
  }
});

test('TUI store, reducer, state hydrator, wait-chain detector, and 4 panels maintain exact CJK/ANSI column alignment', () => {
  const store = new Store({
    planner: { inputCostPerMillion: 3, cachedInputCostPerMillion: 0.3, outputCostPerMillion: 15 },
    worker: { inputCostPerMillion: 0.3, cachedInputCostPerMillion: 0.03, outputCostPerMillion: 2.5 },
  });

  const t0 = Date.now() - 5_000;
  const ts = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();

  store.apply({
    type: 'runtime.start',
    runId: 'run-tui-test',
    minionId: 'minion-0',
    timestamp: ts(0),
    data: { goal: '重构支付网关并补齐集成测试', limits: { maxTokens: 100_000, warnTokens: 80_000, maxConcurrent: 4 } },
  });
  store.apply({
    type: 'minion.spawn',
    minionId: 'minion-0',
    model: 'planner',
    timestamp: ts(10),
    data: { parentId: null, name: 'initial', capabilities: [{ name: 'hire', delegable: true }, { name: 'org.send', delegable: true }] },
  });
  store.apply({ type: 'minion.wake', minionId: 'minion-0', timestamp: ts(20) });
  store.apply({
    type: 'model.complete',
    minionId: 'minion-0',
    model: 'planner',
    durationMs: 1200,
    timestamp: ts(1220),
    usage: { inputTokens: 4000, outputTokens: 500, totalTokens: 4500, cachedInputTokens: 3000 },
    data: { step: 1 },
  });
  store.apply({
    type: 'minion.spawn',
    minionId: 'minion-1',
    model: 'worker',
    timestamp: ts(1250),
    data: {
      parentId: 'minion-0',
      name: 'pay-core',
      capabilities: [{ name: 'workspace.write', delegable: false }, { name: 'org.send', delegable: false }],
      writablePaths: ['src/pay/**'],
    },
  });
  store.apply({
    type: 'minion.spawn',
    minionId: 'minion-2',
    model: 'planner',
    timestamp: ts(1260),
    data: {
      parentId: 'minion-0',
      name: 'verifier',
      capabilities: [{ name: 'workspace.shell', delegable: false }, { name: 'org.send', delegable: false }],
      waitFor: ['minion-1'],
    },
  });
  store.apply({ type: 'minion.wake.end', minionId: 'minion-0', timestamp: ts(1270), data: { wakeId: 1, normal: false, reason: 'stepped_back' } });
  store.apply({ type: 'mailbox.send', minionId: 'minion-1', timestamp: ts(1500), data: { to: 'user', content: '已完成接口契约扫描，开始写入适配器' } });
  store.apply({ type: 'mailbox.send', minionId: 'user', timestamp: ts(1600), data: { to: 'minion-1', content: '记得兼容幂等键 Idempotency-Key' } });
  store.apply({ type: 'workspace.denied', minionId: 'minion-1', timestamp: ts(1700), data: { path: 'tests/pay.test.ts', writablePaths: ['src/pay/**'] } });
  store.apply({ type: 'tool.complete', minionId: 'minion-1', durationMs: 80, timestamp: ts(1800), data: { name: 'workspace.write', arguments: '{"path":"src/pay/gateway.ts"}' } });

  hydrateFromState(store.getSnapshot().view, {
    rootId: 'minion-0',
    status: 'running',
    waitStates: { 'minion-2': { waitingFor: ['minion-1'], waitTargets: ['minion-1'] } },
    touchedByMinion: { 'minion-1': ['src/pay/gateway.ts'] },
    acceptanceGate: { command: 'npm test', protectedPaths: ['tests/**'] },
  });
  store.flush();

  const view = store.getSnapshot().view;
  const leader = view.members['minion-0']!;
  assert.equal(leader.stepBack, true);
  assert.equal(memberAuthorityFlags(leader).delegableSpawn, true);
  for (const name of ['hire', 'org.spawn', 'spawn_team']) {
    const flags = memberAuthorityFlags({ ...leader, capabilities: [{ name, delegable: false, deferred: false }] });
    assert.equal(flags.canDelegate, true);
    assert.equal(flags.delegableSpawn, false);
  }
  for (const minionId of ['minion-0', 'minion-1']) {
    store.apply({ type: 'model.message', minionId, timestamp: ts(1900), data: { content: `draft-${minionId}` } });
  }
  store.flush();
  const privateItems = (room: string, traces: boolean) => filterConvItems(store.getSnapshot().view, room, traces)
    .filter(it => it.kind === 'private').map(it => it.from);
  assert.deepEqual(privateItems('group', true), []);
  assert.deepEqual(privateItems('root', false), []);
  assert.deepEqual(privateItems('minion-1', false), []);
  assert.deepEqual(privateItems('root', true), ['minion-0']);
  assert.deepEqual(privateItems('minion-1', true), ['minion-1']);
  assert.equal(view.members['minion-1']?.denials, 1);
  assert.deepEqual(view.members['minion-1']?.touchedFiles, ['src/pay/gateway.ts']);
  assert.ok(view.savedCacheCost > 0, 'KV cache savings must be tracked');
  const wc = traceWaitChain(view, 'minion-2');
  assert.deepEqual(wc.chain, ['minion-1']);
  assert.equal(wc.hasCycle, false);

  // Verify rendering across all built-in themes without exceeding terminal width
  const cols = 108;
  for (const themeName of ['orange', 'pink', 'yellow', 'green'] as const) {
    const skin = resolveSkin({ theme: themeName }, { WT_SESSION: '1' });
    const styler = createStyler(skin, { COLORTERM: 'truecolor' });

    const top = renderTopBar(view, 'chat', skin, styler, 0, cols);
    const squad = renderSquadStrip(view, skin, styler, 0, cols);
    assert.ok(visWidth(top) <= cols);
    assert.ok(visWidth(squad) <= cols);
    assert.match(stripAnsi(squad), /领队 待命/);
    const topPlain = stripAnsi(renderTopBar(view, 'chat', skin, styler, 0, cols, 'E:\\work\\demo-app'));
    assert.match(topPlain, /demo-app/);
    assert.ok(topPlain.includes(skin.glyphs.brandFrames[0]!), 'dashboard top bar displays the original boat animation');
    assert.doesNotMatch(topPlain, /\d(对话|成员|统计|文件)/, 'panel tabs must not advertise number-key shortcuts');

    const chatLines = renderChatPanel(view, 'root', 0, 'tree', true, skin, styler, 0, cols, 20).lines;
    assert.equal(chatLines.length, 20);
    for (const l of chatLines) assert.ok(visWidth(l) <= cols, `chat line overflowed ${cols}: ${visWidth(l)}`);

    const rows = flattenForest(buildForest(view), new Set(), skin.glyphs, 'all');
    const treeLines = renderTreePanel(view, rows, 1, new Set(), false, 'all', skin, styler, 0, cols, 20);
    assert.equal(treeLines.length, 20);
    for (const l of treeLines) assert.ok(visWidth(l) <= cols, `tree line overflowed ${cols}: ${visWidth(l)}`);

    const statsLines = renderStatsPanel(view, skin, styler, cols, 20);
    for (const l of statsLines) assert.ok(visWidth(l) <= cols, `stats line overflowed ${cols}: ${visWidth(l)}`);

    const receipt = stripAnsi(renderExitReceipt(view, skin, styler, { sourceLabel: 'run-tui-test', hosted: false }));
    assert.ok(receipt.includes(skin.glyphs.brandIcon), 'exit receipt displays the static brand boat');
    assert.match(receipt, /src\/pay\/gateway\.ts/);
  }

  // Verify CJK + ANSI wrapping & side-by-side column join helper
  const wrapped = wrapAnsi('\x1b[31m这是一段包含中文宽字符与English混排的超长测试文本\x1b[0m', 16);
  assert.ok(wrapped.length >= 3);
  for (const line of wrapped) assert.ok(visWidth(line) <= 16);
  const joined = joinColumns(['左侧标题'], 10, '│', ['右侧详情正文'], 14, 2);
  assert.equal(joined.length, 2);
  assert.ok(visWidth(joined[0]!) <= 25);

  const editor = new LineEditor();
  const cursor = (ch: string) => `\x1b[7m${ch}\x1b[0m`;
  editor.set('长句'.repeat(50) + 'tail👩‍💻');
  const end = editor.renderWithCursor(cursor, 8);
  assert.equal(end, `…tail👩‍💻${cursor(' ')}`);
  editor.handle({ kind: 'left' });
  assert.equal(editor.renderWithCursor(cursor, 7), `…tail${cursor('👩‍💻')}`);
  editor.handle({ kind: 'home' });
  const start = editor.renderWithCursor(cursor, 8);
  assert.ok(start.startsWith(cursor('长')) && visWidth(start) <= 8);
});

test('watch handles split UTF-8, partial lines and truncation; ledger dumps support every panel and theme', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-watch-'));
  const source = new TelemetrySource(dir, dir);
  t.after(async () => { source.stop(); await rm(dir, { recursive: true, force: true }); });
  const file = join(dir, 'events.jsonl');
  const prefix = '{"type":"';
  const bytes = Buffer.from(prefix + 'a'.repeat(65535 - prefix.length) + '中文"}\n{"type":"last"}\n');
  const received: string[] = [];
  const poll = async () => {
    await source.start(e => received.push(e.type));
    source.stop();
  };
  await writeFile(file, bytes.subarray(0, 65536));
  await poll();
  assert.deepEqual(received, []);
  await appendFile(file, bytes.subarray(65536));
  await poll();
  await poll();
  assert.ok(received[0]!.endsWith('中文'));
  await writeFile(file, '{"type":"new"}\n');
  await poll();
  assert.deepEqual(received.slice(1), ['last', 'new']);
  const runDir = join(dir, '.clawminions', 'runs', 'recorded');
  const telemetry = new FileTelemetry(runDir, {}, undefined, { runId: 'recorded' });
  telemetry.emit({ type: 'runtime.start', minionId: 'm0', data: { goal: 'ledger-goal' } });
  telemetry.emit({ type: 'minion.spawn', minionId: 'm0', data: { name: 'orchestrator', parentId: null } });
  telemetry.emit({ type: 'mailbox.send', minionId: 'm0', data: { messageId: 'sent-1', to: 'user', content: 'ledger-user-message' } });
  telemetry.emit({ type: 'runtime.complete' });
  await telemetry.flush();
  await writeFile(join(dir, '.clawminions', 'latest.json'), JSON.stringify({ runId: 'recorded', directory: runDir }));
  const ledgerBefore = await readFile(join(runDir, 'events.jsonl'), 'utf8');
  const cliEntry = resolve('src/cli/index.ts');
  const cases = [
    ['stats', 'orange'], ['tree', 'pink'], ['chat', 'yellow'],
    ['diff', 'green'], ['inline', 'yellow'], ['receipt', 'yellow'],
  ];
  for (const [panel, theme] of cases) {
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--import', 'tsx', cliEntry, 'watch', panel === 'inline' ? runDir : 'latest', '--workspace', dir, '--skin', theme!, '--unicode', '--dump', panel!],
      { env: { ...process.env, FORCE_COLOR: '3', CLAWMINIONS_DIR: join(dir, 'unconfigured') } },
    );
    const plain = stripAnsi(stdout);
    if (panel !== 'receipt') assert.ok(plain.includes(basename(dir)), 'header should include workspace directory name');
    if (panel === 'stats') {
      assert.match(plain, /时间线/);
      assert.match(plain, /缓存命中/);
    }
    if (['inline', 'chat', 'receipt'].includes(panel!)) assert.match(plain, /ledger-user-message/);
    if (panel === 'receipt') assert.match(plain, /clawminions trace recorded/);
  }
  assert.equal(await readFile(join(runDir, 'events.jsonl'), 'utf8'), ledgerBefore, 'watch must not modify the ledger');
});

test('wording packs: en/zh complete, phrases stay language-neutral, model errors keep the original reason in parentheses', () => {
  const zhKeys = Object.keys(WORD_PACKS.zh).sort();
  assert.deepEqual(Object.keys(WORD_PACKS.en).sort(), zhKeys, 'English pack must translate every key');
  for (const [key, value] of Object.entries(WORD_PACKS.en)) assert.ok(value.trim(), `empty English text for ${key}`);

  const store = new Store({}, 0);
  const t0 = Date.now() - 5_000;
  const ts = (ms: number) => new Date(t0 + ms).toISOString();
  store.apply({ type: 'minion.spawn', minionId: 'r', timestamp: ts(0), data: { parentId: null, name: 'initial' } });
  store.apply({ type: 'minion.spawn', minionId: 'w', timestamp: ts(1), model: 'worker', data: { parentId: 'r', name: 'coder', model: 'worker' } });
  store.apply({ type: 'model.retry', minionId: 'w', timestamp: ts(2), data: { attempt: 1, maxRetries: 2, status: 429, kind: 'rate_limit' } });
  store.apply({ type: 'model.retry', minionId: 'w', timestamp: ts(3), data: { attempt: 1, maxRetries: 2, kind: 'timeout' } });
  store.apply({ type: 'model.retry', minionId: 'w', timestamp: ts(4), data: { attempt: 2, maxRetries: 2, status: 400, kind: 'upstream' } });
  store.apply({ type: 'model.retry', minionId: 'w', timestamp: ts(5), data: { attempt: 2, maxRetries: 2, status: 500, kind: 'upstream' } });
  store.apply({ type: 'minion.retire', minionId: 'w', timestamp: ts(6), data: { actorId: 'r' } });
  store.flush();
  const view = store.getSnapshot().view;
  assert.ok(view.items.filter(i => i.kind !== 'user').every(i => i.phrase), 'reducer must store phrases, not finished text');

  const render = (language: 'zh' | 'en') => {
    const skin = resolveSkin({ language }, { WT_SESSION: '1' });
    const st = createStyler(skin, { NO_COLOR: '1' });
    return view.items.flatMap(it => renderInlineItem(it, view, skin, st, 120)).map(stripAnsi).join('\n');
  };
  const zh = render('zh');
  assert.match(zh, /coder \(worker\) 加入 · 由 @领队 邀请/);
  assert.match(zh, /限流 \(HTTP 429 rate_limit\)/);
  assert.match(zh, /超时 \(timeout\)/);
  assert.match(zh, /请求错误 \(HTTP 400\)/);
  assert.match(zh, /服务端错误 \(HTTP 500\)/);
  assert.match(zh, /领队 移除了 coder/);

  const en = render('en');
  assert.match(en, /coder \(worker\) joined · invited by @Lead/);
  assert.match(en, /Server error \(HTTP 500\)/);
  assert.doesNotMatch(en, /[一-鿿]/, 'English UI text must not contain Chinese');
  assert.equal(buildWords('en', { rootName: 'Coordinator' }).map['role.root'], 'Coordinator');
  assert.equal(buildWords('zh').map['role.root'], '领队');
  assert.equal(zhKeys.some(key => key.includes('style')), false);
});

test('inline layout: conversation goes to scrollback, slash commands switch language and open the dashboard overlay', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-inline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  class FakeOut extends Writable {
    columns = 110;
    rows = 32;
    isTTY = true;
    data = '';
    override _write(chunk: Buffer | string, _enc: BufferEncoding, cb: () => void): void {
      this.data += chunk.toString();
      cb();
    }
  }
  const stdout = new FakeOut();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() { return stdin; } });
  const io = { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream };

  const telemetry = new FileTelemetry(dir, {}, undefined, { runId: 'inline-recorded' });
  telemetry.emit({ type: 'runtime.start', minionId: 'm0', data: { goal: 'inline-ledger-goal' } });
  telemetry.emit({ type: 'minion.spawn', minionId: 'm0', data: { name: 'orchestrator', parentId: null } });
  await telemetry.flush();
  const source = Object.assign(new TelemetrySource(dir, dir), {
    runCommand: async (command: string) => ({
      exitCode: 0, timedOut: false, aborted: false, stdout: `executed:${command}\n`, stderr: '', truncated: false,
    }),
  });
  const store = new Store(source.prices, 0);
  const skin = resolveSkin({}, { WT_SESSION: '1', NO_COLOR: '1' });
  const app = runInlineApp({ store, source, initialSkin: skin, persist: false, io });

  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 400 && !cond(); i++) await new Promise(r => setTimeout(r, 10));
    assert.ok(cond(), 'timed out waiting for condition');
  };
  const type = async (text: string) => {
    stdin.write(text);
    await new Promise(r => setTimeout(r, 40));
  };

  await until(() => skin.glyphs.brandFrames.some(glyph => stripAnsi(stdout.data).includes(glyph)));
  telemetry.emit({ type: 'mailbox.send', minionId: 'm0', data: { messageId: 'sent-1', to: 'user', content: 'inline-user-message' } });
  telemetry.emit({ type: 'model.message', minionId: 'm0', data: { content: 'inline-private-draft' } });
  telemetry.emit({ type: 'runtime.complete' });
  await telemetry.flush();
  await until(() => store.getSnapshot().view.status === 'completed');
  await type('discard this draft\x1b'); // trailing ESC must clear the inline editor
  await type('/he');
  assert.match(stripAnsi(stdout.data), /\/help/, 'typing "/" shows command suggestions');
  await type('\t\r');
  await type('/language en\r');
  await type('/style plain\r');
  await type('!echo decoupled\r');
  await until(() => stdout.data.includes('executed:echo decoupled'));
  await type('/crew\r');
  await until(() => stdout.data.includes('\x1b[?1049h'));
  const avatarCycleStart = stdout.data.length;
  await type('a');
  assert.match(stripAnsi(stdout.data.slice(avatarCycleStart)), /Avatars: none/, 'first avatar shortcut hides kaomoji');
  await type('a');
  assert.match(stripAnsi(stdout.data.slice(avatarCycleStart)), /Avatars: kaomoji/, 'second avatar shortcut restores kaomoji');
  assert.doesNotMatch(stripAnsi(stdout.data.slice(avatarCycleStart)), /Avatars: minimal/);
  await type('\x1b');
  await until(() => stdout.data.includes('\x1b[?1049l'));
  // Fuzzy match + arrow selection: "/gua" only matches /language; Enter opens its picker (current = en),
  // ↓ moves to zh (wraps), Enter applies it.
  await type('/gua');
  await type('\r');
  assert.match(stripAnsi(stdout.data).slice(-600), /en\s+English ✓/, 'picker marks the current option');
  await type('\x1b[B');
  await type('\r');
  await type('/exit\r');
  await app;

  const plain = stripAnsi(stdout.data);
  assert.ok(plain.includes(skin.glyphs.brandIcon), 'inline header retains the original brand boat');
  assert.ok(skin.glyphs.brandFrames.some(glyph => plain.includes(glyph)), 'inline live status retains the original boat animation');
  assert.match(plain, /你 › inline-ledger-goal/, 'recorded goal printed into scrollback');
  assert.match(plain, /领队 (?:→|->) 你/);
  assert.equal(plain.match(/inline-user-message/g)?.length, 1, 'recorded user receipt is printed once');
  assert.doesNotMatch(plain, /inline-private-draft/, 'private model text stays out of the chat transcript');
  assert.equal(store.getSnapshot().view.items.filter(it => it.kind === 'msg' && it.to === 'user' && it.from === 'm0').length, 1);
  assert.match(plain, /\/crew\s+成员与分工/, '/help lists commands');
  assert.match(plain, /Language: English/);
  assert.match(plain, /Members/, 'overlay rendered in the new language');
  assert.match(plain, /语言: 中文/, 'picker selection applied');
  assert.match(plain, /── 账单 ──/, 'compact receipt after exit, in the language picked last');
});

test('TUI displays 未设置 in stats panel and - in compact bars/tree/receipt when model pricing or cloud cache is unset', t => {
  // 1. Default unpriced models + cloud responses without cache fields
  const store = new Store({
    planner: { description: '规划层（未设价格）' },
    worker: { description: '执行层（未设价格）' },
  }, 0);
  const t0 = Date.now() - 2_000;
  t.mock.method(Date, 'now', () => t0 + 2000);
  const ts = (ms: number) => new Date(t0 + ms).toISOString();

  store.apply({
    type: 'runtime.start',
    runId: 'run-unpriced',
    minionId: 'm0',
    timestamp: ts(0),
    data: { goal: '检查未设置计价与未上报云端缓存展示', limits: { maxTokens: 100_000, warnTokens: 80_000 } },
  });
  store.apply({
    type: 'minion.spawn',
    minionId: 'm0',
    model: 'planner',
    timestamp: ts(10),
    data: { parentId: null, name: 'initial' },
  });
  store.apply({ type: 'model.delta', minionId: 'm0', timestamp: ts(500), data: { kind: 'text', delta: '甲'.repeat(100) } });
  store.apply({
    type: 'model.complete',
    minionId: 'm0',
    model: 'planner',
    durationMs: 900,
    timestamp: ts(910),
    usage: { inputTokens: 2000, outputTokens: 300, totalTokens: 2300 },
    data: { step: 1 },
  });
  store.flush();

  const view = store.getSnapshot().view;
  const skin = resolveSkin({ language: 'zh' }, { WT_SESSION: '1', NO_COLOR: '1' });
  const st = createStyler(skin, { NO_COLOR: '1' });

  const topPlain = stripAnsi(renderTopBar(view, 'stats', skin, st, 0, 108));
  assert.doesNotMatch(topPlain, /\$0\.00/, 'top bar must not show $0.00 when pricing is unset');
  assert.match(topPlain, /00:0\d\s+-\s+预算/, 'top bar shows - when pricing is unset');

  const statsPlain = renderStatsPanel(view, skin, st, 108, 20).map(stripAnsi).join('\n');
  assert.match(statsPlain, /团队实时 ≈50\.0 t\/s/, 'stats panel displays estimated team throughput in the common window');
  assert.match(statsPlain, /团队平均 150 t\/s/, 'average divides confirmed output by running wall time');
  assert.match(statsPlain, /缓存命中 -/);
  assert.match(statsPlain, /费用 未设置/);
  assert.match(statsPlain, /缓存省下 未设置/);
  assert.match(statsPlain, /planner 1req\/2\.3k\/-/);
  assert.match(statsPlain, /云端未上报缓存/);
  assert.doesNotMatch(statsPlain, /\$0\.00/);

  const inlinePlain = renderInlineTranscript(view, skin, st, 120, process.cwd()).map(stripAnsi).join('\n');
  assert.match(inlinePlain, /团队实时 ≈50\.0 t\/s\s+团队平均 150 t\/s/, 'inline CLI footer uses the same team rates');

  const rows = flattenForest(buildForest(view), new Set(), skin.glyphs, 'all');
  const treePlain = renderTreePanel(view, rows, 0, new Set(), false, 'all', skin, st, 0, 108, 20).map(stripAnsi).join('\n');
  assert.match(treePlain, /输入 2\.0k · 缓存 - · 输出 300/);
  assert.match(treePlain, /自身 2\.3k \(-\) │ 含下级 2\.3k \(-\)/);

  const receiptPlain = stripAnsi(renderExitReceipt(view, skin, st, { sourceLabel: 'run-unpriced', hosted: false }));
  assert.match(receiptPlain, /\(缓存 -\) │ -/);
  assert.doesNotMatch(receiptPlain, /\$0\.00/);

  // 2. Input/output prices configured, but cachedInputCostPerMillion omitted -> cost shown, cache saved shows "not set"
  const enSkin = resolveSkin({ language: 'en' }, { WT_SESSION: '1', NO_COLOR: '1' });
  const enSt = createStyler(enSkin, { NO_COLOR: '1' });
  const partialStore = new Store({
    planner: { inputCostPerMillion: 2, outputCostPerMillion: 10 },
  }, 0);
  partialStore.apply({ type: 'minion.spawn', minionId: 'm0', model: 'planner', timestamp: ts(0), data: { parentId: null, name: 'initial' } });
  partialStore.apply({
    type: 'model.complete',
    minionId: 'm0',
    model: 'planner',
    durationMs: 500,
    timestamp: ts(500),
    usage: { inputTokens: 10_000, outputTokens: 1_000, totalTokens: 11_000, cachedInputTokens: 5_000 },
    data: { step: 1 },
  });
  partialStore.apply({
    type: 'model.complete',
    minionId: 'm0',
    model: 'planner',
    durationMs: 400,
    timestamp: ts(900),
    usage: { inputTokens: 10_000, outputTokens: 1_000, totalTokens: 11_000, cachedInputTokens: 9_000 },
    data: { step: 2 },
  });
  partialStore.flush();
  const partialView = partialStore.getSnapshot().view;
  const partialStats = renderStatsPanel(partialView, enSkin, enSt, 108, 20).map(stripAnsi).join('\n');
  assert.match(partialStats, /cache hit 90%\/70%/, 'stats panel displays instant/cumulative cache hit pair');
  assert.match(partialStats, /c:90%\/70%/, 'swimlane row displays instant/cumulative cache hit pair');
  assert.match(partialStats, /cost ≈ \$0\.06/);
  assert.match(partialStats, /cache saved not set/);
  const partialRows = flattenForest(buildForest(partialView), new Set(), enSkin.glyphs, 'all');
  const partialTree = renderTreePanel(partialView, partialRows, 0, new Set(), false, 'all', enSkin, enSt, 0, 108, 20).map(stripAnsi).join('\n');
  assert.match(partialTree, /cached 14k \(90%\/70%\)/);
  const partialReceipt = stripAnsi(renderExitReceipt(partialView, enSkin, enSt, { sourceLabel: 'run-partial', hosted: false }));
  assert.match(partialReceipt, /\(cache 90%\/70%\)/);
});

test('live thinking stream, in-place tool updates, and ephemeral FileTelemetry events', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-ephemeral-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const observed: string[] = [];
  const telemetry = new FileTelemetry(dir, {}, ev => observed.push(ev.type), { runId: 'run-live-stream' });

  telemetry.emit({ type: 'model.start', minionId: 'm0', model: 'primary', ephemeral: true, data: { step: 1, requestId: 'req-1' } });
  telemetry.emit({ type: 'model.delta', minionId: 'm0', model: 'primary', ephemeral: true, data: { step: 1, requestId: 'req-1', kind: 'thinking', delta: 'Step 1' } });
  telemetry.emit({
    type: 'model.complete',
    minionId: 'm0',
    model: 'primary',
    durationMs: 420,
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    data: { step: 1, requestId: 'req-1', reasoning: 'Step 1 reasoning' },
  });

  assert.deepEqual(observed, ['model.start', 'model.delta', 'model.complete']);
  const diskLines = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(diskLines.length, 1, 'ephemeral events must not bloat events.jsonl');
  assert.equal(JSON.parse(diskLines[0]!).type, 'model.complete');
  assert.equal(telemetry.summary().modelRequests, 1);

  const store = new Store({}, 0);
  const t0 = Date.now() - 5000;
  const ts = (ms: number) => new Date(t0 + ms).toISOString();

  store.apply({ type: 'minion.spawn', minionId: 'm0', model: 'primary', timestamp: ts(0), data: { parentId: null, name: 'orchestrator' } });

  // 1. Streaming thinking -> updates in-place -> settles on model.complete
  store.apply({ type: 'model.start', minionId: 'm0', model: 'primary', timestamp: ts(10), data: { step: 1, requestId: 'r1' } });
  store.apply({ type: 'model.delta', minionId: 'm0', model: 'primary', timestamp: ts(50), data: { step: 1, requestId: 'r1', kind: 'thinking', delta: 'Analyze layout\nCheck 320px' } });
  store.flush();
  let view = store.getSnapshot().view;
  assert.equal(view.members['m0']?.liveThink, 'Check 320px');
  let thinkItems = view.items.filter(it => it.kind === 'think');
  assert.equal(thinkItems.length, 1);
  assert.equal(thinkItems[0]!.status, 'running');

  store.apply({
    type: 'model.complete',
    minionId: 'm0',
    model: 'primary',
    durationMs: 600,
    timestamp: ts(610),
    data: { step: 1, requestId: 'r1', reasoning: 'Analyze layout\nCheck 320px' },
  });
  store.flush();
  view = store.getSnapshot().view;
  assert.equal(view.members['m0']?.liveThink, undefined);
  thinkItems = view.items.filter(it => it.kind === 'think');
  assert.equal(thinkItems.length, 1);
  assert.equal(thinkItems[0]!.status, 'done');
  assert.equal(thinkItems[0]!.durationMs, 600);

  // 2. Non-thinking model request -> placeholder think is cleaned up on model.complete
  store.apply({ type: 'model.start', minionId: 'm0', model: 'primary', timestamp: ts(700), data: { step: 2, requestId: 'r2' } });
  store.apply({ type: 'model.complete', minionId: 'm0', model: 'primary', durationMs: 200, timestamp: ts(900), data: { step: 2, requestId: 'r2' } });
  store.flush();
  assert.equal(store.getSnapshot().view.items.filter(it => it.kind === 'think').length, 1, 'empty placeholder think must be removed');

  // 3. Tool start -> in-place tool complete with resultPreview & exitCode
  store.apply({
    type: 'tool.start',
    minionId: 'm0',
    timestamp: ts(1000),
    data: { name: 'shell', toolCallId: 'tc_1', arguments: '{"command":"npm test"}', target: 'npm test' },
  });
  store.flush();
  let acts = store.getSnapshot().view.items.filter(it => it.kind === 'act');
  assert.equal(acts.length, 1);
  assert.equal(acts[0]!.status, 'running');
  assert.equal(acts[0]!.toolName, 'shell');

  store.apply({
    type: 'tool.complete',
    minionId: 'm0',
    durationMs: 1200,
    timestamp: ts(2200),
    data: { name: 'shell', toolCallId: 'tc_1', arguments: '{"command":"npm test"}', target: 'npm test', resultPreview: '12 passed', exitCode: 0 },
  });
  store.flush();
  acts = store.getSnapshot().view.items.filter(it => it.kind === 'act');
  assert.equal(acts.length, 1, 'tool.complete updates tool.start item in-place');
  assert.equal(acts[0]!.status, 'done');
  assert.equal(acts[0]!.toolResult, '12 passed');
  assert.equal(acts[0]!.exitCode, 0);
  assert.equal(acts[0]!.durationMs, 1200);
});

test('both TUI layouts emit one question bell, deduplicate OSC signals and leave overlay cleanup to the host', () => {
  const skin = resolveSkin({ language: 'en', behavior: { bellOnQuestion: true, osc7501Status: true, windowTitle: true } });
  const view = new Store({}, 0).getSnapshot().view;
  view.status = 'waiting';
  view.goal = 'one\ntwo';
  view.question = { text: 'ok?', at: 0, interrupted: [] };
  for (const layout of ['inline', 'dashboard', 'overlay']) {
    const input = new PassThrough() as unknown as NodeJS.ReadStream;
    const output = new PassThrough();
    const out = output as unknown as NodeJS.WriteStream;
    const screen = layout === 'inline' ? new InlineScreen(out, input) : new DifferentialScreen(out, input);
    const noop = () => {};
    // After a full exit the same screen must publish the title and status again.
    for (let i = 0; i < (layout === 'overlay' ? 1 : 2); i++) {
      let stop: () => void;
      if (screen instanceof InlineScreen) {
        screen.start(noop, noop);
        stop = () => screen.stop();
      } else {
        stop = screen.enter(noop, noop, { keepInput: layout === 'overlay' });
      }
      output.read();
      syncTerminalSignals(screen, view, skin, 'running');
      syncTerminalSignals(screen, view, skin, 'waiting');
      assert.equal(output.read().toString(),
        '\x07\x1b]7501;state=blocked:app=clawminions:kind=question:msg=b2s/\x1b\\' +
        '\x1b]0;[? Needs reply] ClawMinions · one two\x07');
      stop();
      const exit = output.read().toString();
      assert.equal(exit.includes('state=clear'), layout !== 'overlay');
      assert.equal(exit.includes('\x1b]0;\x07'), layout !== 'overlay');
    }
  }
});
