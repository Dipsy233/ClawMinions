import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  BUILTIN_THEMES,
  createKaomojiAvatarProvider,
  createStyler,
  hydrateFromState,
  joinColumns,
  listThemeNames,
  loadUserSkinConfig,
  reduce,
  registerTheme,
  resolveSkin,
  Store,
  stripAnsi,
  visWidth,
  wrapAnsi,
  type AvatarProvider,
} from '../src/tui/index.js';
import { buildForest, flattenForest, traceWaitChain } from '../src/tui/model/tree.js';
import { renderTopBar } from '../src/tui/ui/top-bar.js';
import { renderSquadStrip } from '../src/tui/ui/format.js';
import { renderChatPanel } from '../src/tui/ui/chat-panel.js';
import { renderTreePanel } from '../src/tui/ui/tree-panel.js';
import { renderStatsPanel } from '../src/tui/ui/stats-panel.js';
import { renderExitReceipt } from '../src/tui/ui/receipt.js';

const execFileAsync = promisify(execFile);

test('TUI ships exactly three curated themes (pink, yellow, green), defaults to kaomoji, and opens full user customization', async t => {
  assert.deepEqual(Object.keys(BUILTIN_THEMES), ['pink', 'yellow', 'green']);

  const defaultSkin = resolveSkin({}, { WT_SESSION: '1' });
  assert.equal(defaultSkin.theme.name, 'pink');
  assert.equal(defaultSkin.avatar.id, 'kaomoji');
  assert.equal(defaultSkin.glyphs.mode, 'unicode');

  const yellowSkin = resolveSkin({ theme: 'yellow' }, { WT_SESSION: '1' });
  assert.equal(yellowSkin.theme.name, 'yellow');
  assert.equal(yellowSkin.theme.brand, '#ffc83b');

  const greenSkin = resolveSkin({ theme: 'green' }, { WT_SESSION: '1' });
  assert.equal(greenSkin.theme.name, 'green');
  assert.equal(greenSkin.theme.brand, '#3be88a');

  //Deterministic kaomoji faces stay identical across resume runs with same runId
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
    seals: { deliver: '★终审' },
    behavior: { labels: { rootName: '大总管' } },
  }), 'utf8');

  const loadedCfg = await loadUserSkinConfig({ workspace: dir, skinArg: skinFile });
  const customSkin = resolveSkin({ ...loadedCfg, avatar: customAvatar }, { WT_SESSION: '1' });
  assert.equal(customSkin.theme.name, 'green');
  assert.equal(customSkin.theme.waiting, '#abcdef');
  assert.equal(customSkin.glyphs.seals.deliver, '★终审');
  assert.equal(customSkin.behavior.labels.rootName, '大总管');
  assert.equal(customSkin.avatar.id, 'custom-tag');
});

test('TUI store, reducer, state hydrator, wait-chain detector, and 4 panels maintain exact CJK/ANSI column alignment', () => {
  const store = new Store({
    planner: { inputCostPerMillion: 3, cachedInputCostPerMillion: 0.3, outputCostPerMillion: 15 },
    worker: { inputCostPerMillion: 0.3, cachedInputCostPerMillion: 0.03, outputCostPerMillion: 2.5 },
  });

  const t0 = Date.parse('2026-12-04T12:00:00.000Z');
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
    data: { parentId: null, name: 'initial', capabilities: [{ name: 'org.spawn_team', delegable: true }, { name: 'org.complete', delegable: true }] },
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
      capabilities: [{ name: 'workspace.write', delegable: false }, { name: 'org.ask_user', delegable: false }],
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
      capabilities: [{ name: 'workspace.shell', delegable: false }, { name: 'org.complete', delegable: false }],
      waitFor: ['minion-1'],
    },
  });
  store.apply({ type: 'runner.yield', minionId: 'minion-0', timestamp: ts(1270), data: { reason: 'stepped_back' } });
  store.apply({ type: 'minion.sleep', minionId: 'minion-0', timestamp: ts(1280) });
  store.apply({ type: 'user.notify', minionId: 'minion-1', timestamp: ts(1500), data: { message: '已完成接口契约扫描，开始写入适配器' } });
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
  assert.equal(view.members['minion-0']?.stepBack, true);
  assert.equal(view.members['minion-1']?.denials, 1);
  assert.deepEqual(view.members['minion-1']?.touchedFiles, ['src/pay/gateway.ts']);
  assert.ok(view.savedCacheCost > 0, 'KV cache savings must be tracked');
  const wc = traceWaitChain(view, 'minion-2');
  assert.deepEqual(wc.chain, ['minion-1']);
  assert.equal(wc.hasCycle, false);

  // Verify rendering across all 3 GTA themes without exceeding terminal width
  const cols = 108;
  for (const themeName of ['pink', 'yellow', 'green'] as const) {
    const skin = resolveSkin({ theme: themeName }, { WT_SESSION: '1' });
    const styler = createStyler(skin, { COLORTERM: 'truecolor' });

    const top = renderTopBar(view, 'chat', skin, styler, 0, cols);
    const squad = renderSquadStrip(view, skin, styler, 0, cols);
    assert.ok(visWidth(top) <= cols);
    assert.ok(visWidth(squad) <= cols);
    assert.match(stripAnsi(squad), /领头虾 坐镇/);
    const topPlain = stripAnsi(renderTopBar(view, 'chat', skin, styler, 0, cols, 'E:\\work\\demo-app'));
    assert.match(topPlain, /demo-app/);
    assert.doesNotMatch(topPlain, /\d(对话|阵容|账本|改动)/, 'panel tabs must not advertise number-key shortcuts');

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
    assert.match(receipt, /src\/pay\/gateway\.ts/);
  }

  // Verify CJK + ANSI wrapping & side-by-side column join helper
  const wrapped = wrapAnsi('\x1b[31m这是一段包含中文宽字符与English混排的超长测试文本\x1b[0m', 16);
  assert.ok(wrapped.length >= 3);
  for (const line of wrapped) assert.ok(visWidth(line) <= 16);
  const joined = joinColumns(['左侧标题'], 10, '│', ['右侧详情正文'], 14, 2);
  assert.equal(joined.length, 2);
  assert.ok(visWidth(joined[0]!) <= 25);
});

test('CLI `watch mock --dump` works out of the box with pink, yellow, and green themes without API keys', { timeout: 25000 }, async () => {
  const cliEntry = resolve('dist/cli/index.js');
  for (const theme of ['pink', 'yellow', 'green']) {
    const { stdout } = await execFileAsync(
      process.execPath,
      [cliEntry, 'watch', 'mock', '--skin', theme, '--unicode', '--dump', 'stats'],
      { env: { ...process.env, FORCE_COLOR: '3' } },
    );
    const plain = stripAnsi(stdout);
    assert.match(plain, /ClawMinions/);
    assert.match(plain, /时间线/);
    assert.match(plain, /缓存命中/);
    assert.doesNotMatch(plain, /GTA|甲方|总包/);
  }
});
