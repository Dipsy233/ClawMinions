import { test, expect } from '@playwright/test';
import { mockBridge, activateMockRun, emitFrame, exitBridge, calls } from './mockBridge';

test('onboarding dismiss persists and command palette restores focus', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await page.getByRole('button', { name: '关闭首次使用引导', exact: true }).click();
  await page.reload();
  await expect(page.locator('.onboarding-bar')).toHaveCount(0);
  const trigger = page.getByTitle('命令面板 (Ctrl+K)');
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

test('search counts navigates highlights and restores full conversation', async ({ page }) => {
  await page.goto('/');
  await page.getByTitle('团队群聊', { exact: true }).click();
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

  const memberFilter = page.locator('.team-members-strip .team-chip').nth(1);
  await memberFilter.click();
  const filteredCount = await page.locator('[data-entry]').count();
  const chipLabel = (await memberFilter.textContent())!.trim();
  await page.keyboard.press('Control+f');
  const filteredSearch = page.getByRole('searchbox', { name: '搜索聊天记录' });
  await page.locator('.chat-search-bar select[aria-label="按消息类型筛选"]').selectOption('deliver');
  await filteredSearch.fill('没有这条消息');
  await expect(page.locator('.sys-pill-row')).toContainText('没有匹配的聊天记录');
  await filteredSearch.press('Escape');
  await expect(page.locator('.chat-filter-tags')).toContainText(chipLabel);
  await expect(page.locator('[data-entry]')).toHaveCount(filteredCount);
  await page.locator('.chat-filter-tags').getByRole('button', { name: '清除成员筛选' }).click();
  await expect(page.locator('.chat-filter-tags')).toHaveCount(0);
});

test('the compact rail opens over chat, restores keyboard focus and leaves the wide layout preference alone', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto('/');
  const rail = page.getByRole('complementary', { name: '会话与成员' });
  const search = rail.getByRole('searchbox');
  const expand = rail.getByRole('button', { name: '展开完整成员栏' });
  await expect(search).toBeVisible();
  await page.setViewportSize({ width: 820, height: 560 });
  await expect(expand).toBeVisible();
  const feed = page.locator('#feed');
  const before = await feed.boundingBox();
  const collapsed = await rail.boundingBox();
  expect(before!.x).toBeGreaterThanOrEqual(collapsed!.x + collapsed!.width);
  await expand.click();
  await expect(search).toBeFocused();
  expect(await feed.boundingBox()).toEqual(before);
  await search.fill('nav');
  await search.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  await expect(search).toBeFocused();
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await search.press('Escape');
  await expect(expand).toBeFocused();
  await expand.click();
  await search.fill('NAV');
  await search.press('Enter');
  await expect(page.locator('#chat .chat-title .name')).toHaveText('nav');
  await expect(expand).toBeVisible();
  await expand.click();
  await expect(search).toHaveValue('');
  await page.getByRole('button', { name: '收起面板' }).click({ position: { x: 600, y: 80 } });
  await expect(expand).toBeFocused();
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect(search).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('clawminions.desktop.miniRail.v1'))).toBeNull();
});

for (const [width, height] of [[820,560], [1200,800], [1600,1000]]) {
  test(`workspace fits ${width}x${height} and artifact tabs remain reachable`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    await expect(page.locator('#chat')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole('button', { name: '产物', exact: true }).click();
    await expect(page.locator('#work')).toBeVisible();
    for (const name of ['预览', '变更', '追溯']) {
      await page.locator('#work').getByRole('button', { name, exact: true }).click();
      await expect(page.locator('#work')).toBeVisible();
    }
    await page.screenshot({ path: `test-results/workbench-${width}x${height}.png` });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test('reading expands in place; palette, restore, and closing the drawer each have separate shortcuts', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 820 });
  await page.goto('/');
  const trigger = page.getByRole('button', { name: '产物', exact: true });
  const work = page.locator('#work');
  const expand = work.getByRole('button', { name: '专注阅读' });
  const restore = work.getByRole('button', { name: '还原侧栏' });
  await trigger.click();
  await work.getByRole('button', { name: '变更', exact: true }).click();
  const file = work.getByRole('combobox', { name: '选择变更文件' });
  await file.selectOption('1');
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
  await expect(file).toHaveValue('1');
  expect(await work.evaluate(el => el.clientWidth)).toEqual(sideWidth);
  await expand.click();
  await page.setViewportSize({ width: 820, height: 560 });
  await expect(restore).toBeVisible();
  await expect(file).toHaveValue('1');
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
