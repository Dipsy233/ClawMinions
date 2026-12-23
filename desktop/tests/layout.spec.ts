import { test, expect } from '@playwright/test';

test('appearance persists and system appearance follows media changes', async ({ page }) => {
  await page.goto('/');
  const dock = page.getByRole('navigation', { name: '主导航' });
  await expect(dock.getByRole('button', { name: '切换配色主题' })).toHaveCount(0);
  const trigger = dock.getByRole('button', { name: '偏好与提示音' });
  await trigger.click();
  await page.getByRole('radio', { name: '翡翠绿', exact: true }).click();
  await page.getByRole('radio', { name: '浅色', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light');
  await page.reload(); await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'green');
  await trigger.click();
  await page.getByRole('radio', { name: '跟随系统', exact: true }).click();
  await page.emulateMedia({ colorScheme: 'dark' }); await expect(page.locator('html')).toHaveAttribute('data-appearance', 'dark');
  await page.emulateMedia({ colorScheme: 'light' }); await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light');
});

test('pane separator keyboard width persists and double click resets', async ({ page }) => {
  await page.setViewportSize({ width:1600, height:1000 }); await page.goto('/');
  const grip = page.getByRole('separator', { name: '调整成员栏宽度' });
  await grip.focus(); await grip.press('Home'); await expect(grip).toHaveAttribute('aria-valuenow', '220');
  await grip.press('End'); const maximum = await grip.getAttribute('aria-valuemax');
  await expect(grip).toHaveAttribute('aria-valuenow', maximum!);
  await page.reload(); await expect(grip).toHaveAttribute('aria-valuenow', maximum!);
  await grip.dblclick(); expect(await page.evaluate(()=>localStorage.getItem('clawminions.desktop.railWidth'))).toBeNull();
});
