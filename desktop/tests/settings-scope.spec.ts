import { expect, test, type Page } from '@playwright/test';
import { activateMockRun, calls, mockBridge } from './mockBridge';

const workspaceKey = 'scope-fixture';
const files = { globalFile: 'C:/global/settings.json', projectFile: 'C:/qa-workspace/.clawminions/settings.json' };
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
async function open(page: Page, title: string, initial: 'global' | 'project' = 'project') {
  await page.locator('.nav-dock').getByRole('button', { name: title, exact: true }).click();
  if (initial === 'global') {
    await expect(button(page, '全局默认')).toHaveAttribute('aria-pressed', 'true');
    await button(page, '当前项目').click();
  }
  await expect(button(page, '当前项目')).toHaveAttribute('aria-pressed', 'true');
}
const params = async (page: Page, method: string) => (await calls(page)).filter(call => call.method === method).at(-1)?.params;

test('preferences keep appearance and conversation separate, support keyboard choices and disclose the active path', async ({ page }, info) => {
  await mockBridge(page);
  await page.goto('/');
  await expect(page.getByTitle('切换工作区 (C:/qa-workspace)')).toBeVisible();
  // The brand ship is independent of preferences and must remain a loadable PNG mask.
  const brandShip = page.locator('.nav-dock .brand-ship-mask');
  await expect(brandShip).toHaveCSS('mask-image', /brand-ship[^"\s]*\.png/);
  await expect.poll(() => brandShip.evaluate(async element => {
    const source = getComputedStyle(element).maskImage.match(/^url\("(.*)"\)$/)?.[1];
    if (!source) return false;
    const image = new Image();
    image.src = source;
    try { await image.decode(); return image.naturalWidth > 0; } catch { return false; }
  })).toBe(true);
  const prefs = page.getByRole('dialog', { name: '偏好设置' });
  await button(page, '偏好与提示音').click();
  await expect(prefs.getByRole('radio', { name: '深色' })).toBeChecked();
  await expect(prefs.getByRole('switch')).toHaveCount(0);
  await prefs.screenshot({ path: info.outputPath('appearance.png') });
  await prefs.getByRole('radio', { name: '深色' }).press('ArrowRight');
  await expect(prefs.getByRole('radio', { name: '浅色' })).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light');
  await button(page, '当前项目').click();
  await expect(prefs.locator('.scope-target')).toBeHidden();
  await prefs.locator('.scope-source').click();
  await expect(prefs.locator('.scope-target')).toHaveText(/qa-workspace/);
  await expect(prefs.locator('.scope-target')).toBeVisible();
  await prefs.getByRole('radio', { name: '翡翠绿' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'green');
  await button(page, '对话与通知').click();
  await expect(prefs.getByRole('switch')).toHaveCount(3);
  await prefs.getByRole('switch', { name: '消息提示音' }).click();
  await expect(prefs.getByRole('switch', { name: '消息提示音' })).not.toBeChecked();
  await prefs.screenshot({ path: info.outputPath('conversation-light.png') });
  await page.setViewportSize({ width: 820, height: 560 });
  await expect(button(page, '完成')).toBeInViewport();
  await button(page, '完成').click();
  await expect(button(page, '偏好与提示音')).toBeFocused();
});

test('removed appearance settings are ignored while language, fonts and conversation preferences survive', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('clawminions.desktop.preferences.v1', JSON.stringify({
    wordStyle: 'ship', theme: 'reef', avatarPreset: 'minimal', language: 'en',
    uiFontScale: 'comfortable', resetDirectedTargetAfterSend: false,
  })));
  await mockBridge(page);
  await page.goto('/');
  await expect(page.getByTitle('切换工作区 (C:/qa-workspace)')).toBeVisible();
  await button(page, '偏好与提示音').click();
  const prefs = page.getByRole('dialog', { name: '偏好设置' });
  await expect(prefs.getByRole('radio', { name: '琥珀黄' })).toBeChecked();
  await expect(prefs.getByRole('radio', { name: '舒适 15px' })).toBeChecked();
  expect(await page.locator('html').getAttribute('data-word-style')).toBeNull();
  await prefs.getByRole('radio', { name: '活力橙' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'orange');
  await button(page, '对话与通知').click();
  await expect(prefs.getByRole('radiogroup', { name: '界面风格' })).toHaveCount(0);
  await expect(prefs.getByRole('radiogroup', { name: '头像风格' })).toHaveCount(0);
  await expect(prefs.getByRole('radio', { name: '极简几何' })).toHaveCount(0);
  await expect(prefs.getByRole('radio', { name: 'English', exact: true })).toBeChecked();
  await expect(prefs.getByRole('switch', { name: '发送后恢复默认收件人' })).not.toBeChecked();
  await prefs.getByRole('radio', { name: '中文', exact: true }).click();
  await button(page, '完成').click();
  await expect(page.locator('[data-room="dm"]')).toContainText('我的消息');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('clawminions.desktop.preferences.v1')!));
  expect(saved).toMatchObject({ language: 'zh', theme: 'orange', avatarPreset: 'kaomoji', uiFontScale: 'comfortable', resetDirectedTargetAfterSend: false });
  expect(saved).not.toHaveProperty('wordStyle');
  await activateMockRun(page);
  await expect(page.locator('.av.aroot .av-kaomoji').first()).toHaveText('◕ᴗ◕');
});

test('project preferences stay sparse across reload and resetting follows subsequent global edits', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await open(page, '偏好与提示音', 'global');
  const font = page.getByRole('radiogroup', { name: '代码字号' });
  await font.getByText('舒适 14px').click();
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('clawminions.desktop.preferences.v1.project:C:/qa-workspace') ?? 'null'));
  expect(await stored()).toEqual({ codeFontScale: 'comfortable' });
  await page.reload();
  await open(page, '偏好与提示音');
  await expect(font.getByText('舒适 14px')).toHaveAttribute('aria-checked', 'true');
  await button(page, '全部继承全局').click();
  await button(page, '确认全部继承全局').click();
  expect(await stored()).toBeNull();
  await button(page, '全局默认').click();
  await font.getByText('紧凑 12px').click();
  await button(page, '当前项目').click();
  await expect(font.getByText('紧凑 12px')).toHaveAttribute('aria-checked', 'true');
});

test('limits edit only the chosen layer and confirm destructive project reset', async ({ page }, info) => {
  await mockBridge(page, { readyOverrides: { workspaceKey }, rpcResults: {
    getLimitsSettings: { ...files, global: { maxRetries: 3 }, project: { maxRetries: 1 } },
  } });
  await page.goto('/');
  await open(page, '运行与重试设置');
  const retries = page.getByLabel('最大重试次数');
  await expect(retries).toHaveValue('1');
  await page.getByRole('dialog').screenshot({ path: info.outputPath('limits.png') });
  await expect(page.getByLabel('单次唤醒最大步数')).toBeHidden();
  await page.getByText('高级运行限制').click();
  await expect(page.getByLabel('单次唤醒最大步数')).toBeVisible();
  await button(page, '全局默认').click();
  await expect(retries).toHaveValue('3');
  await retries.fill('4');
  await button(page, '保存全局设置').click();
  await expect.poll(() => params(page, 'updateLimitsConfig')).toMatchObject({ workspaceKey, scope: 'global', patch: { maxRetries: 4 }, persist: true });
  expect((await params(page, 'updateLimitsConfig')).patch).toEqual({ maxRetries: 4 });
  await open(page, '运行与重试设置');
  await button(page, '全部继承全局').click();
  expect((await params(page, 'updateLimitsConfig')).scope).toBe('global');
  await button(page, '确认继承全局').click();
  await expect.poll(() => params(page, 'updateLimitsConfig')).toMatchObject({ workspaceKey, scope: 'project', persist: true, reset: true });
});

test('clearing individual project limits previews inherited values and unsets only those fields', async ({ page }) => {
  await mockBridge(page, { readyOverrides: { workspaceKey }, rpcResults: {
    getLimitsSettings: {
      ...files,
      global: { maxRetries: 3, requestTimeoutMs: 120000, limits: { maxTokens: 5000 } },
      project: { maxRetries: 1, limits: { maxTokens: 1000, maxConcurrent: 2 } },
    },
  } });
  await page.goto('/');
  await open(page, '运行与重试设置');
  const timeout = page.getByLabel('单次请求超时');
  await expect(timeout).toHaveValue('');
  await expect(timeout).toHaveAttribute('placeholder', '120');
  const retries = page.getByLabel('最大重试次数');
  const tokens = page.getByLabel('Token 上限');
  await expect(retries).toHaveValue('1');
  await expect(tokens).toHaveValue('1000');
  await retries.clear();
  await tokens.clear();
  await expect(retries).toHaveAttribute('placeholder', '3');
  await expect(tokens).toHaveAttribute('placeholder', '5000');
  await button(page, '保存项目设置').click();
  await expect.poll(() => params(page, 'updateLimitsConfig')).toMatchObject({ workspaceKey, scope: 'project', persist: true });
  const saved = await params(page, 'updateLimitsConfig');
  expect(saved.patch).toEqual({});
  expect(saved.unset.sort()).toEqual(['limits.maxTokens', 'maxRetries']);
  expect(saved.reset).not.toBe(true);
});

test('compact inherit saves an empty project override, not a copy of global defaults', async ({ page }, info) => {
  await mockBridge(page, { readyOverrides: { workspaceKey }, rpcResults: {
    getCompactConfig: { ...files, global: { enabled: true, thresholdPercent: 70 }, project: { thresholdPercent: 85 } },
  } });
  await page.goto('/');
  await open(page, '上下文压缩');
  const threshold = page.getByLabel('窗口占用阈值');
  await expect(threshold).toHaveValue('85');
  await page.getByRole('dialog').screenshot({ path: info.outputPath('compact.png') });
  await button(page, '全部继承全局').click();
  await expect(threshold).toHaveValue('70');
  await button(page, '保存项目设置').click();
  await expect.poll(() => params(page, 'updateCompactConfig')).toEqual({ workspaceKey, scope: 'project', value: {} });
});

test('model selection inheritance is independent of deleting the same-name project file', async ({ page }) => {
  const profile = { id: 'qa', name: 'QA', source: 'project', ready: true, filePath: 'project/qa.json', aliases: ['qa'], defaultModel: 'qa', active: true };
  await mockBridge(page, { readyOverrides: { workspaceKey, profiles: [profile] }, rpcResults: {
    getModelSettings: { ...files, global: 'other', project: 'qa', globalIds: ['qa', 'other'] },
  } });
  await page.goto('/');
  await open(page, '模型配置');
  await button(page, '继承全局选择').click();
  await expect.poll(() => params(page, 'switchModelProfile')).toMatchObject({ workspaceKey, scope: 'inherit' });
  expect(await params(page, 'switchModelProfile')).not.toHaveProperty('profileId');
  await button(page, '移除项目覆盖').click();
  expect(await params(page, 'deleteModelProfile')).toBeUndefined();
  await button(page, '确认删除项目文件').click();
  await expect.poll(() => params(page, 'deleteModelProfile')).toMatchObject({ workspaceKey, scope: 'project', id: 'qa' });
});

test('plugin project edits omit inherited secrets; resource enablement has its own scope', async ({ page }) => {
  const schema = { fields: [{ key: 'name', label: '名称', type: 'string' }, { key: 'token', label: '凭证', type: 'string', secret: true }] };
  const plugin = { id: 'fixture', name: 'QA', source: 'global', enabled: true, hasConfigSchema: true, configSchema: schema };
  const resources = { plugins: [plugin], skills: [], mcp: [], warnings: [] };
  const config = { ...files, pluginId: plugin.id, schema, global: { token: 'global-only' }, project: {}, defaults: {} };
  await mockBridge(page, { readyOverrides: { workspaceKey, resources }, rpcResults: {
    getPluginConfig: config, updatePluginConfig: { config: { ...config, project: { name: 'test' } }, resources },
    getResourceSettings: { ...files, global: {}, project: { 'plugin:fixture': true } },
  } });
  await page.goto('/');
  await open(page, '插件 / MCP / 技能', 'global');
  await page.locator('#plugin-cfg-fixture-name').fill('test');
  await button(page, '保存到项目').click();
  await expect.poll(() => params(page, 'updatePluginConfig')).toMatchObject({ workspaceKey, scope: 'project' });
  expect((await params(page, 'updatePluginConfig')).values).toEqual({ name: 'test' });
  await page.getByRole('switch', { name: '禁用插件 QA' }).first().click();
  const dialog = page.getByRole('dialog', { name: '扩展启停设置' });
  await dialog.getByRole('button', { name: '继承全局' }).click();
  await expect.poll(() => params(page, 'toggleResource')).toMatchObject({ workspaceKey, scope: 'inherit', kind: 'plugin', id: 'fixture' });
});
