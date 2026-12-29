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

test('crew layout choices update the room strip and persist across reloads', async ({ page }) => {
  await page.goto('/');
  const shell = page.locator('.app-shell');
  await expect(shell).toHaveAttribute('data-crew', 'stack');
  await page.getByRole('button', { name: '偏好与提示音' }).click();
  await page.getByRole('button', { name: '对话与通知' }).click();
  const choices = page.getByRole('radiogroup', { name: '成员栏样式' });
  await expect(choices.getByRole('radio', { name: '图文' })).toBeChecked();
  for (const [label, style] of [['并排', 'inline'], ['图文', 'stack'], ['精简', 'compact']]) {
    const choice = choices.getByRole('radio', { name: label, exact: true });
    await choice.click();
    await expect(choice).toBeChecked();
    await expect(shell).toHaveAttribute('data-crew', style);
  }
  await page.reload();
  await expect(shell).toHaveAttribute('data-crew', 'compact');
  const bar = page.locator('.team-bar');
  await bar.locator('[data-room="team"]').click();
  await expect(bar.locator('[data-room="team"] .nm')).toBeVisible();
  const inbox = bar.locator('[data-room="dm"]');
  await expect(inbox.locator('.nm')).toBeHidden();
  await inbox.focus();
  await expect(inbox.getByRole('tooltip')).toContainText('我的消息');
});

test('session separator keyboard width persists and double click resets', async ({ page }) => {
  await page.setViewportSize({ width:1600, height:1000 }); await page.goto('/');
  const rail = page.getByRole('complementary', { name: '历史会话' });
  const grip = page.getByRole('separator', { name: '调整会话栏宽度' });
  await grip.focus(); await grip.press('Home'); await expect(grip).toHaveAttribute('aria-valuenow', '220');
  await grip.press('End'); const maximum = await grip.getAttribute('aria-valuemax');
  await expect(grip).toHaveAttribute('aria-valuenow', maximum!);
  await page.reload(); await expect(grip).toHaveAttribute('aria-valuenow', maximum!);
  await expect(rail).toHaveCSS('width', `${maximum}px`);
  await grip.dblclick(); expect(await page.evaluate(()=>localStorage.getItem('clawminions.desktop.railWidth'))).toBeNull();
});
