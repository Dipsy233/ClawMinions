import { test, expect } from '@playwright/test';
import { mockBridge } from './mockBridge';

test('model draft survives nested Escape and focus stays in top dialog', async ({ page }) => {
  await mockBridge(page); await page.goto('/');
  await page.locator('.nav-dock').getByRole('button', { name: '模型配置', exact: true }).click();
  await page.getByRole('button', { name: /添加配置/ }).click();
  const name = page.getByPlaceholder('例如：OpenAI 主力 / DeepSeek / 自建中转');
  await name.fill('QA保留草稿');
  await page.keyboard.press('Escape');
  const confirm = page.getByRole('dialog', { name: '保留未保存修改' });
  await expect(confirm).toBeVisible();
  await expect(confirm.getByRole('button', { name: '继续编辑' })).toBeFocused();
  for (let i=0;i<5;i++) { await page.keyboard.press('Tab'); expect(await confirm.evaluate(el=>el.contains(document.activeElement))).toBe(true); }
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(name).toHaveValue('QA保留草稿');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '放弃修改' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
