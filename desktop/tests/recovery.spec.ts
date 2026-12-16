import { test, expect } from '@playwright/test';
import { mockBridge, exitBridge, calls } from './mockBridge';

for (const failure of ['failRestore', 'omitSnapshot']) {
  test(`recovery ${failure} keeps draft gated and permits retry`, async ({ page }) => {
    await mockBridge(page); await page.goto('/');
    await expect(page.locator('body')).toContainText('离线验收任务');
    const input = page.getByRole('textbox', { name: '输入消息', exact: true });
    await input.fill('断线草稿');
    await page.evaluate(flag => (window as any).__qa[flag] = true, failure);
    await exitBridge(page);
    await expect(input).toBeEditable();
    await page.getByRole('button', { name: /重新连接/ }).click();
    await expect(page.locator('.connection-bar').filter({ hasText: '恢复会话失败' })).toBeVisible();
    await expect(input).toHaveValue('断线草稿');
    await expect(page.locator('#reply').getByRole('button', { name: /发送/ })).toBeDisabled();
    expect((await calls(page)).some(c => ['startGoal','startNewSession','continueRun','sendFromUser'].includes(c.method))).toBe(false);
    await page.evaluate(flag => (window as any).__qa[flag] = false, failure);
    await page.getByRole('button', { name: /重新连接/ }).click();
    await expect(page.locator('#reply').getByRole('button', { name: /发送/ })).toBeEnabled();
    await expect(input).toHaveValue('断线草稿');
    await page.locator('#reply').getByRole('button', { name: /发送/ }).click();
    await expect.poll(async () => (await calls(page)).some(c => c.method === 'continueRun')).toBe(true);
    expect((await calls(page)).filter(c => c.method === 'switchSessionToRun').map(c=>c.params.runIdOrDir)).toEqual(['qa-original-run','qa-original-run']);
  });
}

test('recovery pending disables send and IME Enter does not submit', async ({ page }) => {
  await mockBridge(page); await page.goto('/');
  await expect(page.locator('body')).toContainText('离线验收任务');
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill('中文输入');
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, keyCode: 229 });
  expect((await calls(page)).some(c=>c.method === 'continueRun')).toBe(false);
  await page.evaluate(() => (window as any).__qa.holdRestore = true);
  await exitBridge(page); await page.getByRole('button', { name: /重新连接/ }).click();
  await expect.poll(async () => (await calls(page)).some(c=>c.method === 'switchSessionToRun')).toBe(true);
  await expect(page.locator('#reply').getByRole('button', { name: /发送/ })).toBeDisabled();
  await page.evaluate(() => (window as any).__qa.release());
  await expect(page.locator('#reply').getByRole('button', { name: /发送/ })).toBeEnabled();
});

test('returning from demo restores workspace connection and draft', async ({ page }) => {
  await mockBridge(page); await page.goto('/');
  await expect(page.locator('body')).toContainText('离线验收任务');
  await page.getByRole('textbox', { name: '输入消息', exact: true }).fill('返回后继续');
  await page.locator('.nav-dock').getByRole('button', { name: '交互演示', exact: true }).click();
  await expect(page.locator('body')).toContainText('DEMO');
  await page.locator('.nav-dock').getByRole('button', { name: '返回工作区', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '输入消息', exact: true })).toHaveValue('返回后继续');
  await expect(page.locator('#reply').getByRole('button', { name: /发送/ })).toBeEnabled();
  expect((await calls(page)).some(c=>c.method === 'startGoal')).toBe(false);
});
