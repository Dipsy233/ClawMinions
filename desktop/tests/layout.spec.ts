import { test, expect } from '@playwright/test';
import { activateMockRun, emitFrame, mockBridge } from './mockBridge';

test('appearance persists and system appearance follows media changes', async ({ page }) => {
  await mockBridge(page);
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

test('interface size scales four text levels independently of code size', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await activateMockRun(page);
  await emitFrame(page, { type: 'event', event: {
    type: 'mailbox.send', runId: 'qa-original-run', minionId: 'root',
    data: { to: 'user', content: '消息正文\n\n```js\nconst count = 3;\n```' },
  } });
  const message = page.locator('.chat-msg').filter({ hasText: '消息正文' });
  await expect(message.locator('pre code')).toBeVisible();
  await page.getByRole('button', { name: '偏好与提示音', exact: true }).click();
  const prefs = page.getByRole('dialog', { name: '偏好设置' });
  const ui = prefs.getByRole('radiogroup', { name: '界面字号' });
  const code = prefs.getByRole('radiogroup', { name: '代码字号' });
  const expectSizes = async (base: number, monospace: number) => {
    await expect(message.locator('time')).toHaveCSS('font-size', `${base - 2}px`);
    await expect(page.locator('.ws-run-title')).toHaveCSS('font-size', `${base - 1}px`);
    await expect(message.locator('.md p')).toHaveCSS('font-size', `${base}px`);
    await expect(prefs.locator('.modal-head strong')).toHaveCSS('font-size', `${base + 3}px`);
    await expect(message.locator('pre code')).toHaveCSS('font-size', `${monospace}px`);
  };
  await expectSizes(14, 13);
  await ui.getByRole('radio', { name: '紧凑 13px' }).click();
  await expectSizes(13, 13);
  await code.getByRole('radio', { name: '舒适 14px' }).click();
  await expectSizes(13, 14);
  await ui.getByRole('radio', { name: '舒适 15px' }).click();
  await expectSizes(15, 14);
  await code.getByRole('radio', { name: '紧凑 12px' }).click();
  await expectSizes(15, 12);
  await ui.getByRole('radio', { name: '标准 14px' }).click();
  await expectSizes(14, 12);
});

test('removed crew preferences are ignored and the default avatar-over-name strip survives reloads', async ({ page }) => {
  await page.addInitScript(() => {
    const globalKey = 'clawminions.desktop.preferences.v1';
    const projectKey = `${globalKey}.project:C:/qa-workspace`;
    if (!localStorage.getItem(globalKey)) localStorage.setItem(globalKey, JSON.stringify({
      crewStyle: 'inline', uiFontScale: 'comfortable', resetDirectedTargetAfterSend: false,
    }));
    if (!localStorage.getItem(projectKey)) localStorage.setItem(projectKey, JSON.stringify({
      crewStyle: 'compact', codeFontScale: 'comfortable', dmSoundEnabled: false,
    }));
  });
  await mockBridge(page);
  await page.goto('/');
  await activateMockRun(page);
  const bar = page.locator('.team-bar');
  const inbox = bar.locator('[data-room="dm"]');
  const root = bar.locator('[data-room="root"]');
  const expectDefaultLayout = async () => {
    await expect(page.getByTitle('切换工作区 (C:/qa-workspace)')).toBeVisible();
    expect(await page.locator('.app-shell').getAttribute('data-crew')).toBeNull();
    await expect(bar).toHaveCSS('height', '80px');
    await expect(inbox).toHaveCSS('flex-direction', 'column');
    await expect(inbox).toHaveCSS('width', '68px');
    await expect(inbox).toHaveCSS('height', '70px');
    await expect(inbox.locator('.nm')).toBeVisible();
    await expect(root.locator('.nm')).toBeVisible();
    await expect(page.locator('html')).toHaveCSS('--ui-font-size', '15px');
  };
  await expectDefaultLayout();
  await root.click();
  await expect(inbox.locator('.nm')).toBeVisible();
  await inbox.focus();
  await expect(inbox.getByRole('tooltip')).toContainText('我的消息');

  await page.getByRole('button', { name: '偏好与提示音', exact: true }).click();
  const prefs = page.getByRole('dialog', { name: '偏好设置' });
  await expect(prefs.getByRole('button', { name: '当前项目', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(prefs.getByRole('radio', { name: '舒适 15px', exact: true })).toBeChecked();
  await expect(prefs.getByRole('radio', { name: '舒适 14px', exact: true })).toBeChecked();
  await prefs.getByRole('radio', { name: '标准 13px', exact: true }).click();
  await prefs.getByRole('button', { name: '对话与通知', exact: true }).click();
  await expect(prefs.getByRole('radiogroup', { name: '成员栏样式' })).toHaveCount(0);
  await expect(prefs.getByRole('radio', { name: /^(图文|并排|精简)$/ })).toHaveCount(0);
  await expect(prefs.getByRole('switch', { name: '消息提示音', exact: true })).not.toBeChecked();
  await expect(prefs.getByRole('switch', { name: '发送后恢复默认收件人', exact: true })).not.toBeChecked();
  await prefs.getByRole('button', { name: '全局默认', exact: true }).click();
  await prefs.getByRole('switch', { name: '默认回复最近发信的成员', exact: true }).uncheck();
  await prefs.getByRole('button', { name: '完成', exact: true }).click();
  const saved = await page.evaluate(() => ({
    global: JSON.parse(localStorage.getItem('clawminions.desktop.preferences.v1')!),
    project: JSON.parse(localStorage.getItem('clawminions.desktop.preferences.v1.project:C:/qa-workspace')!),
  }));
  expect(saved.global).not.toHaveProperty('crewStyle');
  expect(saved.global).toMatchObject({ uiFontScale: 'comfortable', resetDirectedTargetAfterSend: false, autoFollowDmTarget: false });
  expect(saved.project).toEqual({ codeFontScale: 'standard', dmSoundEnabled: false });
  await page.reload();
  await activateMockRun(page);
  await expectDefaultLayout();
});

test('session separator keyboard width persists and double click resets', async ({ page }) => {
  await page.setViewportSize({ width:1600, height:1000 });
  await mockBridge(page);
  await page.goto('/');
  const rail = page.getByRole('complementary', { name: '历史会话' });
  const grip = page.getByRole('separator', { name: '调整会话栏宽度' });
  await grip.focus(); await grip.press('Home'); await expect(grip).toHaveAttribute('aria-valuenow', '220');
  await grip.press('End'); const maximum = await grip.getAttribute('aria-valuemax');
  await expect(grip).toHaveAttribute('aria-valuenow', maximum!);
  await page.reload(); await expect(grip).toHaveAttribute('aria-valuenow', maximum!);
  await expect(rail).toHaveCSS('width', `${maximum}px`);
  await grip.dblclick(); expect(await page.evaluate(()=>localStorage.getItem('clawminions.desktop.railWidth'))).toBeNull();
});
