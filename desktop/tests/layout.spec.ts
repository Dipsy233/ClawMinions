import { test, expect } from '@playwright/test';

test('appearance persists and system appearance follows media changes', async ({ page }) => {
  await page.goto('/');
  const trigger = page.getByRole('button', { name: '切换配色主题' });
  await trigger.click(); await page.getByRole('menuitemradio', { name: '浅色', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light');
  await page.reload(); await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light');
  await trigger.click(); await page.getByRole('menuitemradio', { name: '跟随系统', exact: true }).click();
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
