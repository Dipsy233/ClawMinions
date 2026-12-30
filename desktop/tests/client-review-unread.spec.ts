import { test, expect } from '@playwright/test';
import { mockBridge, activateMockRun, emitFrame } from './mockBridge';

test('artifact reading preserves unread messages across room changes and reads them after restoration', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 820 });
  await mockBridge(page);
  await page.goto('/');
  await activateMockRun(page);
  const inbox = page.locator('[data-room="dm"]');
  const leader = page.locator('[data-room="root"]');
  const unread = inbox.locator('.unread');
  const work = page.locator('#work');
  const notify = (message: string) => emitFrame(page, { type: 'event', event: {
    type: 'user.notify', runId: 'qa-original-run', minionId: 'root', data: { message },
  } });
  const flushPaint = () => page.evaluate(() => new Promise<void>(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));

  await notify('阅读前已看到的消息');
  await expect(page.locator('#feed')).toContainText('阅读前已看到的消息');
  await flushPaint();
  // Active rooms suppress badges; leaving the room verifies its read watermark.
  await leader.click();
  await expect(unread).toHaveCount(0);
  await inbox.click();
  await page.getByRole('button', { name: '产物', exact: true }).click();
  await work.getByRole('button', { name: '专注阅读' }).click();
  await expect(page.locator('#chat')).toBeHidden();
  await expect(page.locator('#chat')).toHaveCount(1);
  await notify('阅读产物期间的第一条消息');
  await notify('阅读产物期间的第二条消息');
  await expect(page.locator('#feed')).toContainText('阅读产物期间的第二条消息');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await flushPaint();

  // Switch away before restoring the inbox, avoiding automatic read on reveal.
  await page.keyboard.press('Alt+3');
  await expect(leader).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#chat')).toBeVisible();
  await expect(unread).toHaveText('2');
  await inbox.click();
  await expect(page.locator('#feed')).toContainText('阅读产物期间的第二条消息');
  await flushPaint();
  await leader.click();
  await expect(unread).toHaveCount(0);

  await inbox.click();
  await work.getByRole('button', { name: '专注阅读' }).click();
  await notify('还原聊天后才读到的消息');
  await expect(page.locator('#feed')).toContainText('还原聊天后才读到的消息');
  await flushPaint();
  await page.keyboard.press('Escape');
  await expect(page.locator('#chat')).toBeVisible();
  await expect(page.locator('#feed')).toContainText('还原聊天后才读到的消息');
  await flushPaint();
  await leader.click();
  await expect(unread).toHaveCount(0);
});
