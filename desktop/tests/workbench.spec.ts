import { test, expect } from '@playwright/test';
import { mockBridge, activateMockRun, emitFrame, exitBridge, calls } from './mockBridge';
import { activateTeamRun } from './helpers/liveWorkbench';

test('onboarding dismiss persists and command palette restores focus', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await mockBridge(page);
  await page.goto('/');
  await page.getByRole('button', { name: '关闭首次使用引导', exact: true }).click();
  await page.reload();
  await expect(page.locator('.onboarding-bar')).toHaveCount(0);
  const trigger = page.getByRole('banner').getByRole('button', { name: '搜索与命令面板' });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: '命令面板', exact: true });
  await expect(dialog).toBeVisible();
  await page.getByRole('textbox', { name: '命令面板', exact: true }).fill('不存在的命令');
  await expect(dialog).toContainText('没有匹配的命令');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(errors).toEqual([]);
});

test('member feedback keeps hit targets stable and respects reduced motion', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await activateTeamRun(page);
  const team = page.locator('[data-room="team"]');
  const avatar = team.locator('.avw');
  const tip = team.getByRole('tooltip');
  const before = await team.boundingBox();
  await team.hover();
  await expect(tip).toHaveCSS('animation-name', 'popDown');
  await page.mouse.down();
  await expect(avatar).not.toHaveCSS('transform', 'none');
  expect(await team.boundingBox()).toEqual(before);
  await page.mouse.up();
  await expect(team).toHaveAttribute('aria-current', 'page');
  await expect(tip).toBeHidden();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const inbox = page.locator('[data-room="dm"]');
  await inbox.hover();
  await expect(inbox.getByRole('tooltip')).toHaveCSS('animation-name', 'none');
  await expect(inbox.locator('.avw')).toHaveCSS('transition-duration', '0s');
  await inbox.click();
  await expect(inbox).toHaveAttribute('aria-current', 'page');
});

test('search counts navigates highlights and restores full conversation', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await activateTeamRun(page);
  await page.locator('[data-room="team"]').click();
  const before = await page.locator('[data-entry]').count();
  await page.keyboard.press('Control+f');
  const search = page.getByRole('searchbox', { name: '搜索聊天记录' });
  await search.fill('导航');
  await expect(page.locator('.chat-search-bar [aria-live]')).toContainText('/');
  await expect(page.locator('[data-entry][aria-current]')).toHaveCount(1);
  const first = await page.locator('[data-entry][aria-current]').getAttribute('data-entry');
  await search.press('Enter');
  await expect.poll(() => page.locator('[data-entry][aria-current]').getAttribute('data-entry')).not.toBe(first);
  expect(await page.evaluate(() => (CSS as any).highlights.has('message-search'))).toBe(true);
  await search.press('Escape');
  await expect(search).toHaveCount(0);
  await expect(page.locator('[data-entry]')).toHaveCount(before);
  expect(await page.evaluate(() => (CSS as any).highlights.has('message-search'))).toBe(false);

  const toggle = page.getByRole('button', { name: '按成员筛选消息' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  const memberFilter = page.locator('.team-members-strip .team-chip').nth(1);
  const chipLabel = (await memberFilter.textContent())!.trim();
  await memberFilter.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(memberFilter).toBeHidden();
  await expect(page.locator('.chat-filter-tags')).toContainText(chipLabel);
  const filteredCount = await page.locator('[data-entry]').count();
  expect(filteredCount).toBeLessThan(before);
  await page.keyboard.press('Control+f');
  const filteredSearch = page.getByRole('searchbox', { name: '搜索聊天记录' });
  await page.locator('.chat-search-bar select[aria-label="按消息类型筛选"]').selectOption('inbox');
  await filteredSearch.fill('没有这条消息');
  await expect(page.locator('.sys-pill-row')).toContainText('没有匹配的聊天记录');
  await filteredSearch.press('Escape');
  await expect(page.locator('.chat-filter-tags')).toContainText(chipLabel);
  await expect(page.locator('[data-entry]')).toHaveCount(filteredCount);
  await page.locator('.chat-filter-tags').getByRole('button', { name: '清除成员筛选' }).click();
  await expect(page.locator('.chat-filter-tags')).toHaveCount(0);
});

test('sessions stay beside chat on wide screens and open as a dismissible overlay on narrow screens', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await mockBridge(page);
  await page.goto('/');
  await activateTeamRun(page);
  const rail = page.getByRole('complementary', { name: '历史会话' });
  const run = rail.locator('.ws-run');
  const expand = page.getByRole('button', { name: '历史会话与工作区', exact: true });
  const feed = page.locator('#feed');
  await expect(expand).toHaveAttribute('aria-expanded', 'true');
  await expect(run).toBeVisible();
  const docked = await rail.boundingBox();
  expect((await feed.boundingBox())!.x).toBeGreaterThanOrEqual(docked!.x + docked!.width);
  await page.locator('[data-room="team"]').click();
  await expect(run).toBeVisible();
  await page.keyboard.press('Control+b');
  await expect(rail).toBeHidden();
  await expand.click();
  await expect(run).toBeVisible();

  await page.setViewportSize({ width: 820, height: 560 });
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect(rail).toBeHidden();
  const before = await feed.boundingBox();
  await expand.click();
  await expect(rail.getByRole('button', { name: '关闭历史会话' })).toBeFocused();
  expect(await feed.boundingBox()).toEqual(before);
  await page.keyboard.press('Escape');
  await expect(rail).toBeHidden();
  await expect(expand).toBeFocused();
  await expand.click();
  await run.press('Enter');
  await expect(rail).toBeHidden();
  await expand.click();
  await page.getByRole('button', { name: '收起面板' }).click({ position: { x: 600, y: 80 } });
  await expect(rail).toBeHidden();
  await expect(expand).toBeFocused();
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect(run).toBeVisible();
});

for (const [width, height] of [[820,560], [1200,800], [1600,1000]]) {
  test(`workspace fits ${width}x${height} and artifact tabs remain reachable`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await mockBridge(page);
    await page.goto('/');
    await activateTeamRun(page);
    await expect(page.locator('#chat')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator('.foot-bar .ledger-link').click();
    await expect(page.locator('#work').getByRole('button', { name: '追溯', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#work .ledger-wrap')).toBeVisible();
    await page.keyboard.press('Control+j');
    await expect(page.locator('#work')).toHaveCount(0);
    await page.getByRole('button', { name: '产物', exact: true }).click();
    await expect(page.locator('#work')).toBeVisible();
    for (const name of ['预览', '变更', '追溯']) {
      await page.locator('#work').getByRole('button', { name, exact: true }).click();
      await expect(page.locator('#work')).toBeVisible();
    }
    await page.screenshot({ path: info.outputPath(`workbench-${width}x${height}.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test('live footer links to the ledger and distinguishes unknown cache usage from a reported zero', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await activateMockRun(page);
  await page.keyboard.press('Control+b');
  await expect(page.locator('.session-rail')).toBeHidden();
  await expect(page.getByRole('banner').getByRole('button', { name: '新会话' })).toHaveCount(0);
  const alerts = page.getByTitle('屏蔽错误与警告', { exact: true });
  await alerts.click();
  const muted = page.getByTitle('显示错误与警告', { exact: true });
  await expect(muted).toHaveAttribute('aria-pressed', 'true');
  await muted.click();
  await expect(alerts).toHaveAttribute('aria-pressed', 'false');
  const footer = page.locator('.foot-bar');
  const ledger = footer.getByRole('button', { name: /查看统计账本/ });
  await expect(footer.locator('.ft-rate')).toContainText('tok/s');
  await expect(footer.locator('.ft-elapsed')).toBeVisible();
  await expect(footer.locator('.ft-cache')).toHaveCount(0);
  await emitFrame(page, { type: 'state', state: {
    runId: 'qa-original-run', rootId: 'root', status: 'stopped',
    minions: [{ id: 'root', name: '验收领队', parentId: null, status: 'idle' }],
    usageByMinion: { root: { inputTokens: 80, outputTokens: 20, totalTokens: 100, cachedInputTokens: 0 } },
  } });
  await expect(ledger).toHaveText('100 tokens');
  const cache = footer.locator('.ft-cache');
  await expect(cache).toHaveText('0%');
  await expect(cache).toHaveAttribute('title', /累计输入缓存命中率 0%/);
  await expect(cache.locator('svg path')).toBeVisible();
  const runId = 'qa-original-run';
  await emitFrame(page, { type: 'event', event: { type: 'model.complete', runId, minionId: 'root',
    usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100, cachedInputTokens: 64 }, data: {},
  } });
  await expect(cache).toHaveText('40%');
  await expect(cache).toHaveAttribute('title', /累计输入缓存命中率 40% · 最近一次 80%/);
  await emitFrame(page, { type: 'state', state: { runId, status: 'running' } });
  await emitFrame(page, { type: 'event', event: { type: 'model.delta', runId, minionId: 'root', data: { kind: 'text', delta: '输出' } } });
  const speedIcon = footer.locator('.ft-rate svg path');
  await expect(speedIcon).toBeVisible();
  const bolt = await speedIcon.getAttribute('d');
  await emitFrame(page, { type: 'state', state: { runId, status: 'stopped' } });
  await expect(speedIcon).toHaveAttribute('d', bolt!);
  await ledger.click();
  await expect(page.locator('#work .ledger-wrap')).toBeVisible();
  await page.keyboard.press('Control+j');
  await expect(ledger).toBeFocused();
});

test('reading expands in place; palette, restore, and closing the drawer each have separate shortcuts', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 820 });
  await mockBridge(page, { rpcResults: {
    listGitChangedFiles: [
      { path: 'src/layout.ts', op: 'M' },
      { path: 'src/transport.ts', op: 'M' },
    ],
    getFileDiff: { path: 'src/transport.ts', op: 'M', isDiff: true, lines: ['@@ -1 +1 @@', '-old', '+new'] },
  } });
  await page.goto('/');
  await activateTeamRun(page);
  await emitFrame(page, { type: 'git_updated', gitFiles: [
    { path: 'src/layout.ts', op: 'M' }, { path: 'src/transport.ts', op: 'M' },
  ] });
  const trigger = page.getByRole('button', { name: '产物', exact: true });
  const work = page.locator('#work');
  const expand = work.getByRole('button', { name: '专注阅读' });
  const restore = work.getByRole('button', { name: '还原侧栏' });
  await trigger.click();
  await work.getByRole('button', { name: '变更', exact: true }).click();
  const file = work.locator('.file-browser').getByTitle('src/transport.ts', { exact: true });
  const currentPath = work.locator('.diff-file-info [title="src/transport.ts"]');
  await file.click();
  await expect(file).toHaveAttribute('aria-current', 'true');
  await expect(currentPath).toHaveText('src/transport.ts');
  await expect.poll(async () => (await calls(page)).filter(call => call.method === 'getFileDiff').at(-1)?.params.path).toBe('src/transport.ts');
  const sideWidth = await work.evaluate(el => el.clientWidth);
  await expand.click();
  await expect(page.locator('#chat')).toBeHidden();
  await page.keyboard.press('Control+f');
  await expect(page.locator('.chat-search-bar')).toHaveCount(0);
  expect(await work.evaluate(el => el.clientWidth)).toBeGreaterThan(sideWidth);
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: '命令面板' });
  await expect(palette).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);
  await expect(restore).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(expand).toBeFocused();
  await expect(file).toHaveAttribute('aria-current', 'true');
  await expect(currentPath).toHaveText('src/transport.ts');
  expect(await work.evaluate(el => el.clientWidth)).toEqual(sideWidth);
  await expand.click();
  await page.setViewportSize({ width: 820, height: 560 });
  await expect(restore).toBeVisible();
  await expect(file).toHaveAttribute('aria-current', 'true');
  await expect(currentPath).toHaveText('src/transport.ts');
  await page.keyboard.press('Control+j');
  await expect(work).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(page.locator('#chat')).toBeVisible();
  await page.keyboard.press('Control+j');
  await expect(expand).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(work).toHaveCount(0);
});

test('native boundary mock: task error stays connected and reconnect restores original run', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await activateMockRun(page);
  await expect(page.locator('#chat')).toBeVisible();
  await emitFrame(page, { type: 'bridge_error', error: 'QA任务失败' });
  await expect(page.locator('body')).toContainText('QA任务失败');
  await expect(page.getByRole('button', { name: /重新连接/ })).toHaveCount(0);
  const snapshotsBeforeReconnect = (await calls(page)).filter(c => c.method === 'getRunSnapshot').length;
  await exitBridge(page);
  await page.getByRole('button', { name: /重新连接/ }).click();
  await expect.poll(async () => (await calls(page)).filter(c => c.method === 'getRunSnapshot').length).toBe(snapshotsBeforeReconnect + 1);
  const restoredSnapshots = (await calls(page)).filter(c => c.method === 'getRunSnapshot');
  expect(restoredSnapshots.at(-1)?.params.runId).toBe('qa-original-run');
  expect((await calls(page)).some(c => ['startGoal','startNewSession'].includes(c.method))).toBe(false);
});
