import { test, expect, type Page } from '@playwright/test';
import { mockBridge, activateMockRun, emitFrame, calls } from './mockBridge';

const preferencesKey = 'clawminions.desktop.preferences.v1';
const projectKey = `${preferencesKey}.project:C:/qa-workspace`;

async function start(page: Page, sidebar = true) {
  await page.setViewportSize({ width: 1600, height: 820 });
  await page.addInitScript(({ key, sidebar }) => {
    localStorage.setItem('clawminions.desktop.onboardingDismissed', 'true');
    if (sidebar) localStorage.setItem(key, JSON.stringify({ memberListPosition: 'sidebar' }));
  }, { key: preferencesKey, sidebar });
  await mockBridge(page);
  await page.goto('/');
  await activateMockRun(page);
}

async function openPreferences(page: Page) {
  await page.getByRole('button', { name: '偏好与提示音', exact: true }).click();
  return page.getByRole('dialog', { name: '偏好设置', exact: true });
}

async function stored(page: Page, key: string) {
  return page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? 'null'), key);
}

test('member list defaults to the existing top geometry and follows global/project preferences', async ({ page }, testInfo) => {
  await start(page, false);
  const rail = page.locator('.left-rail');
  await expect(rail).toHaveClass('left-rail team-bar');
  await expect(rail).toHaveCSS('height', '80px');
  const inbox = rail.locator('[data-room="dm"]');
  await expect(inbox).toHaveCSS('width', '68px');
  await expect(inbox).toHaveCSS('height', '70px');
  await page.screenshot({ path: testInfo.outputPath('default-member-top.png') });

  let dialog = await openPreferences(page);
  const position = dialog.getByRole('radiogroup', { name: '成员列表位置' });
  await expect(position.getByRole('radio')).toHaveCount(2);
  await expect(position.getByRole('radio', { name: '顶部', exact: true })).toHaveAttribute('aria-checked', 'true');
  await position.getByRole('radio', { name: '左侧', exact: true }).click();
  await expect(rail).toHaveClass('left-rail member-sidebar');
  expect((await stored(page, preferencesKey)).memberListPosition).toBe('sidebar');
  await dialog.getByRole('button', { name: '当前项目', exact: true }).click();
  await position.getByRole('radio', { name: '顶部', exact: true }).click();
  expect(await stored(page, projectKey)).toEqual({ memberListPosition: 'top' });
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await page.reload();
  await expect(rail).toHaveClass('left-rail team-bar');
  dialog = await openPreferences(page);
  await expect(dialog.getByRole('button', { name: '当前项目', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByRole('radiogroup', { name: '成员列表位置' })).toContainText('顶部');
  await dialog.getByRole('button', { name: '全部继承全局', exact: true }).click();
  await page.getByRole('button', { name: '确认全部继承全局', exact: true }).click();
  await expect(rail).toHaveClass('left-rail member-sidebar');
  expect(await stored(page, projectKey)).toBeNull();
  await dialog.getByRole('button', { name: '全局默认', exact: true }).click();
  await dialog.getByRole('radio', { name: '顶部', exact: true }).click();
  await expect(rail).toHaveClass('left-rail team-bar');
});

test('responsive fallback preserves room DOM, drafts, team overview and saved sidebar preference', async ({ page }, testInfo) => {
  await start(page);
  await emitFrame(page, { type: 'state', state: {
    runId: 'qa-original-run', rootId: 'root', goal: '离线验收任务', status: 'stopped',
    minions: [
      { id: 'root', name: '验收领队', parentId: null, status: 'idle' },
      { id: 'peer', name: '同事', parentId: 'root', status: 'idle' },
    ],
  } });
  const rail = page.locator('.left-rail');
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await expect(rail).toHaveCSS('width', '282px');
  await input.fill('我的消息草稿');
  await rail.locator('[data-room="root"]').click();
  await input.fill('领队房间草稿');
  await rail.locator('[data-room="dm"]').click();
  await expect(input).toHaveValue('我的消息草稿');
  await expect(rail.locator('[data-room="root"] .sidebar-preview')).toContainText('[草稿]');
  await page.getByRole('button', { name: '团队', exact: true }).click();
  const tree = page.getByRole('dialog', { name: '团队概览', exact: true });
  await expect(tree).toBeVisible();
  await page.evaluate(() => {
    (window as any).__memberLayoutNodes = ['.left-rail', '#chat', '#reply textarea', '.team-bar-actions', '.team-sidebar']
      .map(selector => ({ selector, node: document.querySelector(selector) }));
  });
  await page.setViewportSize({ width: 700, height: 820 });
  await expect(rail).toHaveClass('left-rail team-bar');
  await expect(tree).toBeVisible();
  await expect(input).toHaveValue('我的消息草稿');
  expect((await stored(page, preferencesKey)).memberListPosition).toBe('sidebar');
  expect(await stored(page, projectKey)).toBeNull();
  await page.setViewportSize({ width: 1600, height: 820 });
  await expect(rail).toHaveClass('left-rail member-sidebar');
  expect(await page.evaluate(() => (window as any).__memberLayoutNodes.every(
    ({ selector, node }: { selector: string; node: Element }) => document.querySelector(selector) === node,
  ))).toBe(true);
  await tree.getByRole('button', { name: '关闭侧栏', exact: true }).click();
  await rail.locator('[data-room="root"]').click();
  await expect(input).toHaveValue('领队房间草稿');
  await page.screenshot({ path: testInfo.outputPath('member-sidebar.png') });
  // Exercise the exact available-lane boundary without changing any preference.
  await page.locator('.chat-lane').evaluate(el => { el.style.flex = 'none'; el.style.width = '699px'; });
  await expect(rail).toHaveClass('left-rail team-bar');
  await input.fill('/crew');
  await input.press('Enter');
  await expect(rail.locator('[data-room="root"]')).toBeFocused();
  await page.keyboard.press('Alt+1');
  await expect(rail.locator('[data-room="dm"]')).toHaveAttribute('aria-current', 'page');
  await page.locator('.chat-lane').evaluate(el => { el.style.width = '700px'; });
  await expect(rail).toHaveClass('left-rail member-sidebar');
  await expect(rail).toHaveCount(1);
  await expect(page.locator('#chat')).toHaveCount(1);
  expect((await stored(page, preferencesKey)).memberListPosition).toBe('sidebar');
});

test('file panel resizing uses available chat width rather than window width', async ({ page }) => {
  await start(page);
  const rail = page.locator('.left-rail');
  await expect(rail).toHaveClass('left-rail member-sidebar');
  await page.getByRole('button', { name: '产物', exact: true }).click();
  const grip = page.getByRole('separator', { name: '调整工作区宽度' });
  await grip.focus();
  await grip.press('End');
  await expect.poll(() => page.locator('.chat-lane').evaluate(el => el.clientWidth)).toBeLessThan(700);
  await expect(rail).toHaveClass('left-rail team-bar');
  expect((await stored(page, preferencesKey)).memberListPosition).toBe('sidebar');
  await grip.press('Home');
  await expect.poll(() => page.locator('.chat-lane').evaluate(el => el.clientWidth)).toBeGreaterThanOrEqual(700);
  await expect(rail).toHaveClass('left-rail member-sidebar');
});

test('sidebar scrolls vertically and retains readable bottom hints, unread badges and quick retry', async ({ page }) => {
  await start(page);
  await page.setViewportSize({ width: 1600, height: 620 });
  const name = '底部成员的完整长名称用于检查悬停与键盘提示';
  const minions = [
    { id: 'root', name: '验收领队', parentId: null as string | null, status: 'idle', retryable: false },
    ...Array.from({ length: 18 }, (_, index) => ({
      id: `peer${index}`, name: index === 17 ? name : `成员${index}`, parentId: 'root',
      status: index === 17 ? 'failed' : 'idle', retryable: index === 17,
    })),
  ];
  await emitFrame(page, { type: 'state', state: {
    runId: 'qa-original-run', rootId: 'root', goal: '离线验收任务', status: 'stopped', minions,
  } });
  const rail = page.locator('.left-rail');
  const list = rail.getByRole('navigation', { name: '聊天列表' });
  await expect(list).toHaveCSS('overflow-y', 'auto');
  await expect(rail.locator('.crew-room')).toHaveCount(21);
  await expect.poll(() => list.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  const bottom = rail.locator('[data-room="member:peer17"]');
  await bottom.scrollIntoViewIfNeeded();
  await bottom.hover();
  const tip = bottom.getByRole('tooltip');
  await expect(tip).toBeVisible();
  await expect(tip).toContainText(name);
  await expect.poll(() => tip.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.top >= 7 && rect.bottom <= innerHeight - 7;
  })).toBe(true);
  await page.mouse.move(1500, 10);
  await bottom.focus();
  await expect(tip).toBeVisible();
  await expect.poll(() => tip.evaluate(el => el.getBoundingClientRect().bottom <= innerHeight - 7)).toBe(true);
  await page.keyboard.press('Tab');
  const retry = rail.getByRole('button', { name: `原地重试 ${name}`, exact: true });
  await expect(retry).toBeFocused();
  await retry.press('Enter');
  await expect.poll(async () => (await calls(page)).some(call => call.method === 'retryMinion' && call.params.targetId === 'peer17')).toBe(true);
  await bottom.click();
  await emitFrame(page, { type: 'event', event: {
    type: 'user.notify', runId: 'qa-original-run', minionId: 'root', data: { message: '侧栏未读消息' },
  } });
  const inbox = rail.locator('[data-room="dm"]');
  await expect(inbox.locator('.sidebar-line .unread')).toHaveText('1');
  await inbox.click();
  await expect(page.locator('#feed')).toContainText('侧栏未读消息');
  await expect(inbox.locator('.unread')).toHaveCount(0);
});
