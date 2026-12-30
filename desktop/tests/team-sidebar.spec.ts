import { expect, test } from '@playwright/test';
import { activateMockRun, calls, emitFrame, mockBridge } from './mockBridge';
import { activateTeamRun } from './helpers/liveWorkbench';

test('live tree branches down without pushing the feed; profiles switch and open the correct chat', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await activateTeamRun(page);
  const rail = page.locator('.left-rail.team-bar');
  await expect(rail).toBeVisible();
  await expect(page.locator('.foot-bar .ledger-link')).toBeVisible();
  await expect(rail).not.toContainText(/文件变更|Changed Files/);
  const feed = page.locator('#feed');
  const before = await feed.boundingBox();
  await page.getByTitle('团队概览', { exact: true }).click();
  const tree = page.getByRole('region', { name: '团队成员树' });
  const cards = tree.getByRole('button');
  await expect(cards).toHaveCount(4);
  expect(await feed.boundingBox()).toEqual(before);
  const [leader, a, b, c] = await cards.evaluateAll((items) => items.map((el) => {
    const rect = el.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y };
  }));
  expect(a.y).toBeGreaterThan(leader.y);
  expect(a.y).toEqual(b.y);
  expect(b.y).toEqual(c.y);
  expect(a.x).toBeLessThan(leader.x);
  expect(leader.x).toBeLessThan(c.x);
  await tree.getByRole('button', { name: /布局检查/ }).click();
  const dialog = page.getByRole('dialog', { name: '成员资料' });
  await expect(dialog).toContainText('检查窗口布局与导航可达性。');
  await dialog.getByRole('button', { name: '接口检查', exact: true }).click();
  await expect(dialog).toContainText('检查消息接口与状态更新。');
  await expect(dialog).toContainText('src/transport.ts');
  await dialog.getByRole('button', { name: '进入聊天' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('#chat')).toHaveAttribute('aria-label', '接口检查');
  await expect(rail.locator('[aria-current="page"] .nm')).toHaveText('接口检查');
  const trigger = page.getByTitle('成员资料', { exact: true });
  await trigger.click();
  await expect(dialog.getByRole('heading', { name: '接口检查' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('a small team pans from the canvas and cards without opening profiles by mistake', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await activateTeamRun(page);
  await page.getByTitle('团队概览', { exact: true }).click();
  const tree = page.getByRole('region', { name: '团队成员树' });
  const card = tree.getByRole('button', { name: /布局检查/ });
  // Wait out the sheet animation without hover() scrolling the card into view.
  await page.getByRole('dialog', { name: '团队概览' }).evaluate(async (sheet) => {
    await Promise.all(sheet.getAnimations().map((animation) => animation.finished));
  });
  const position = () => tree.evaluate((el) => ({ x: el.scrollLeft, y: el.scrollTop }));
  const initial = await position();
  const center = await tree.evaluate((el) => ({ x: (el.scrollWidth - el.clientWidth) / 2, y: (el.scrollHeight - el.clientHeight) / 2 }));
  expect(Math.abs(initial.x - center.x)).toBeLessThan(2);
  expect(Math.abs(initial.y - center.y)).toBeLessThan(2);
  const rect = (await card.boundingBox())!;
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.mouse.down();
  await page.mouse.move(rect.x + rect.width / 2 - 32, rect.y + rect.height / 2 - 26, { steps: 4 });
  await page.mouse.up();
  await expect(tree).toBeVisible();
  const moved = await position();
  expect(moved.x).toBeGreaterThan(initial.x + 20);
  expect(moved.y).toBeGreaterThan(initial.y + 15);

  const area = (await tree.boundingBox())!;
  await page.mouse.move(area.x + 24, area.y + 24);
  await page.mouse.down();
  await page.mouse.move(area.x + 68, area.y + 63, { steps: 4 });
  await page.mouse.up();
  expect((await position()).x).toBeLessThan(moved.x);
  expect((await position()).y).toBeLessThan(moved.y);
  await card.press('Enter');
  await expect(page.getByRole('dialog', { name: '成员资料' })).toContainText('检查窗口布局与导航可达性。');
});

test('live profiles resolve original prompts lazily, preserve newlines and show grant boundaries', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await activateMockRun(page);
  const profileCalls = async () => (await calls(page)).filter((c) => c.method === 'getMemberProfile');
  expect(await profileCalls()).toHaveLength(0);
  await page.getByTitle('成员资料', { exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '成员资料' });
  await expect(dialog).toContainText('为离线验收任务制定执行计划。');
  await expect(dialog).toContainText('验收领队');
  expect((await profileCalls()).map((c) => c.params)).toEqual([expect.objectContaining({ runId: 'qa-original-run', minionId: 'root' })]);
  const longPrompt = '从历史记录开始。\n' + '第一行及其余内容。'.repeat(100) + '\n完毕。';
  await emitFrame(page, { type: 'event', event: { type: 'minion.spawn', runId: 'qa-original-run', minionId: 'peer', data: {
    name: 'Reviewer', parentId: 'root', initialInstructions: longPrompt, writablePaths: ['src/demo.ts'],
    capabilities: ['read', { name: 'edit', delegable: true }, { name: 'shell', deferred: true }],
  } } });
  await dialog.getByRole('button', { name: 'Reviewer' }).click();
  await expect(dialog.locator('.member-prompt-text')).toHaveText(longPrompt, { useInnerText: true });
  await expect(dialog).not.toContainText('为离线验收任务制定执行计划。');
  await expect(dialog).toContainText('src/demo.ts');
  await expect(dialog).toContainText('edit可转授');
  await expect(dialog).toContainText('shell延迟激活');
  expect(await profileCalls()).toHaveLength(1);
  await dialog.getByRole('button', { name: '关闭侧栏' }).click();
  await expect(dialog).toHaveCount(0);
});

test('narrow directory scrolls in two axes and retains nested, orphaned and cyclic members once', async ({ page }) => {
  await mockBridge(page);
  await page.setViewportSize({ width: 820, height: 560 });
  await page.goto('/');
  await activateMockRun(page);
  const minions = [
    { id: 'root', parentId: null },
    ...Array.from({ length: 8 }, (_, i) => ({ id: `worker-${i}`, parentId: 'root' })),
    ...Array.from({ length: 7 }, (_, i) => ({ id: `nested-${i}`, parentId: i ? `nested-${i - 1}` : 'worker-7' })).reverse(),
    { id: 'orphan', parentId: 'missing' }, { id: 'a', parentId: 'b' }, { id: 'b', parentId: 'a' },
  ].map((member) => ({ ...member, name: member.id, status: 'idle' }));
  await emitFrame(page, { type: 'state', state: { runId: 'qa-original-run', rootId: 'root', status: 'stopped', minions } });
  await page.getByTitle('团队概览', { exact: true }).click();
  const tree = page.getByRole('region', { name: '团队成员树' });
  await expect(tree.getByRole('button')).toHaveCount(minions.length);
  expect(await tree.evaluate((el) => el.scrollWidth > el.clientWidth && el.scrollHeight > el.clientHeight)).toBe(true);
  await tree.getByRole('button', { name: /nested-6/ }).click();
  const dialog = page.getByRole('dialog', { name: '成员资料' });
  await expect(dialog.locator('dd').first()).toHaveText('nested-5');
  await expect(dialog).toContainText('未记录最初提示词');
  await dialog.getByRole('button', { name: '团队概览' }).click();
  await expect(tree.getByRole('button', { name: /nested-6/ })).toBeInViewport();
  await page.mouse.click(10, 160);
  await expect(tree).toHaveCount(0);

  const strip = page.getByRole('navigation', { name: '聊天列表' });
  const distant = strip.locator('[data-room="member:orphan"]');
  await expect(distant).not.toBeInViewport();
  await page.keyboard.press('Control+k');
  const query = page.getByRole('textbox', { name: '命令面板' });
  await query.fill('@orphan');
  await query.press('Enter');
  await expect(distant).toHaveAttribute('aria-current', 'page');
  await expect(distant).toBeInViewport({ ratio: 0.95 });
  expect(await strip.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await page.keyboard.press('Alt+1');
  await expect(strip.locator('[data-room="dm"]')).toBeInViewport({ ratio: 0.95 });
});

test('room rows and the directory distinguish actions, peer waits, unknown waits and failures', async ({ page }) => {
  await mockBridge(page);
  await page.setViewportSize({ width: 1320, height: 840 });
  await page.goto('/');
  await activateMockRun(page);
  const runId = 'qa-original-run';
  const state = {
    runId, rootId: 'root', status: 'running',
    minions: [
      { id: 'root', name: '验收领队', status: 'waiting', parentId: null },
      { id: 'unknown', name: '未知', status: 'waiting', parentId: 'root' },
      { id: 'queued', name: '排队者', status: 'queued', parentId: 'root' },
      { id: 'retrying', name: '重试者', status: 'running', parentId: 'root' },
      { id: 'a', name: '甲', status: 'running', parentId: 'root' },
      { id: 'b', name: '乙', status: 'failed', parentId: 'root', retryable: false },
      { id: 'c', name: '丙', status: 'failed', parentId: 'b', retryable: true },
    ],
    waitStates: { root: { waitingFor: ['a'], waitTargets: ['a'] } },
    pendingMessages: { root: 3 },
  };
  await emitFrame(page, { type: 'state', state });
  await emitFrame(page, { type: 'event', event: { type: 'tool.start', runId, minionId: 'a', data: {
    name: 'workspace.read', toolCallId: 'read-1', arguments: '{"path":"private-argument"}',
  } } });
  const rail = page.locator('.left-rail.team-bar');
  await expect(rail.locator('[data-room="root"] .pv')).toContainText(/等待协同.*甲.*待取 3 条/);
  await expect(rail.locator('[data-room="root"] .unread')).toHaveCount(0);
  await expect(rail.locator('[data-room="member:unknown"] .pv')).toHaveText('当前状态：等待中');
  await expect(rail.locator('[data-room="member:a"] .pv')).toHaveText('当前状态：读文件');
  await emitFrame(page, { type: 'event', event: { type: 'model.retry', runId, minionId: 'retrying', data: { attempt: 1, maxRetries: 2 } } });
  const dots = rail.locator('.status-ring');
  await expect(dots).toHaveCount(7);
  await expect(rail.locator('.status-ring.tone-retry')).toHaveCount(1);
  await expect(rail.locator('.status-ring.tone-queued')).toHaveCount(1);
  for (const dot of await dots.all()) {
    await expect(dot).toHaveCSS('width', '11px');
    await expect(dot).toHaveCSS('height', '11px');
    await expect(dot).toHaveCSS('border-radius', '5.5px');
    if (await dot.evaluate(() => CSS.supports('corner-shape', 'squircle'))) {
      await expect(dot).toHaveCSS('corner-shape', /^(round|superellipse\(1\))$/);
    }
    const solid = await dot.evaluate(el => getComputedStyle(el).color === getComputedStyle(el).backgroundColor);
    const active = await dot.evaluate(el => el.matches('.tone-running, .tone-retry'));
    expect(solid).toBe(!active);
    expect(await dot.evaluate(el => getComputedStyle(el, '::after').animationName)).toBe(active ? 'member-orbit' : 'none');
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await rail.locator('.status-ring.tone-retry').evaluate(el => getComputedStyle(el, '::after').animationName)).toBe('none');
  await expect(rail).not.toContainText('private-argument');
  await expect(rail.getByRole('button', { name: '原地重试 乙' })).toHaveCount(0);
  const retry = rail.getByRole('button', { name: '原地重试 丙' });
  await rail.locator('[data-room="member:c"]').focus();
  await page.keyboard.press('Tab');
  await expect(retry).toBeFocused();
  await expect(retry).toHaveCSS('opacity', '1');
  const reader = rail.locator('[data-room="member:a"]');
  await reader.hover();
  await expect(reader.getByRole('tooltip')).toContainText('当前状态：读文件');
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: '命令面板' });
  await palette.getByRole('textbox').fill('@读文件');
  await expect(palette.getByRole('option')).toHaveCount(1);
  await expect(palette.getByRole('option')).toContainText('甲');
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);
  await page.getByRole('button', { name: '团队，2 位成员执行失败' }).click();
  const tree = page.getByRole('region', { name: '团队成员树' });
  await expect(tree).toContainText('读文件');
  await expect(tree).toContainText('等待协同');
  const failed = page.getByRole('navigation', { name: '进入失败成员的聊天' });
  await expect(failed.getByRole('button')).toHaveCount(2);
  await failed.getByRole('button', { name: '丙' }).click();
  await expect(rail.locator('[data-room="member:c"]')).toHaveAttribute('aria-current', 'page');
  expect((await calls(page)).some(c => c.method === 'retryMinion')).toBe(false);
  await emitFrame(page, { type: 'state', state: { ...state, minions: state.minions.map(m => ({ ...m, status: 'idle', retryable: false })), waitStates: {} } });
  await expect(page.locator('.directory-failure-count')).toHaveCount(0);
  await expect(rail.getByRole('button', { name: /原地重试/ })).toHaveCount(0);
});

test('joint askers share one inbox action and are not counted as failed members', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await activateMockRun(page);
  const state = {
    runId: 'qa-original-run', rootId: 'root', status: 'waiting',
    minions: [
      { id: 'root', name: '验收领队', parentId: null, status: 'waiting' },
      { id: 'b', name: '成员乙', parentId: 'root', status: 'waiting' },
      { id: 'c', name: '成员丙', parentId: 'root', status: 'idle' },
    ],
  };
  const header = page.getByRole('banner');
  await emitFrame(page, { type: 'state', state });
  await expect(header.locator('.stat-pill')).toHaveText('等待中');
  await page.locator('[data-room="member:c"]').click();
  await emitFrame(page, { type: 'state', state: { ...state, askingActors: ['root', 'b'], question: '确定上线吗？' } });
  await expect(page.locator('.left-rail strong.tone-asking')).toHaveCount(3); // inbox and both askers
  await expect(page.locator('.directory-failure-count')).toHaveCount(0);
  await page.getByTitle('团队概览', { exact: true }).click();
  await expect(page.locator('.directory-summary')).toContainText('2 提问者');
  await expect(page.locator('.directory-status.asking')).toHaveCount(2);
  await page.getByRole('button', { name: '关闭侧栏' }).click();
  await header.getByRole('button', { name: '待回复 · 领队、成员乙' }).click();
  await expect(page.locator('[data-room="dm"]')).toHaveAttribute('aria-current', 'page');
});
