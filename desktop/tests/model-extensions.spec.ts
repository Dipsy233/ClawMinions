import { expect, test } from '@playwright/test';
import { mockBridge } from './mockBridge';

test('model summaries use the default alias and browsing options does not dirty the draft', async ({ page }, info) => {
  const profile = {
    id: 'daily', name: '日常开发', source: 'global', active: true, ready: true, filePath: 'global/daily.json',
    defaultModel: 'main', aliases: ['fast', 'main'],
    models: { fast: { model: 'quick-model' }, main: { model: 'main-model', protocol: 'openai-chat' } },
  };
  await mockBridge(page, {
    readyOverrides: { profiles: [profile] },
    rpcResults: {
      getModelSettings: { global: 'daily', globalFile: 'global/settings.json', projectFile: 'local/settings.json', globalIds: ['daily'] },
      fetchRemoteModels: { models: [{ id: 'one' }], endpointUsed: 'https://qa.invalid/models' },
    },
  });
  await page.goto('/');
  await page.locator('.nav-dock').getByRole('button', { name: '模型配置' }).click();
  const dialog = page.getByRole('dialog', { name: '模型配置' });
  await expect(dialog.getByText('全局已选')).toBeVisible();
  await expect(dialog.getByText('quick-model')).toBeHidden();
  await expect(dialog.getByText(profile.filePath)).toBeHidden();
  await dialog.screenshot({ path: info.outputPath('model-list.png') });
  await dialog.locator('summary').filter({ hasText: 'main-model' }).click();
  await expect(dialog.getByText('quick-model')).toBeVisible();
  await expect(dialog.getByText(profile.filePath)).toBeVisible();
  await dialog.getByRole('button', { name: /添加配置/ }).click();
  await dialog.getByRole('button', { name: '测试连接' }).click();
  await expect(dialog.getByRole('button', { name: '选择模型 (1)' })).toBeVisible();
  await dialog.screenshot({ path: info.outputPath('model-form.png') });
  const url = dialog.getByLabel('接口地址');
  const original = await url.inputValue();
  await url.fill('https://other.invalid');
  await expect(dialog.getByRole('button', { name: '获取模型列表' })).toBeVisible();
  await url.fill(original);
  await dialog.getByRole('button', { name: '独立设置' }).click();
  await dialog.getByRole('button', { name: /模型组高级选项/ }).click();
  await dialog.getByRole('button', { name: '返回列表' }).click();
  await expect(dialog.getByText('全局已选')).toBeVisible();
});

test('extension settings keep the draft across nested Escape and expose warnings without opening metadata', async ({ page }, info) => {
  const schema = { fields: [{ key: 'path', type: 'string', label: '工作目录' }, { key: 'branch', type: 'string', label: '默认分支' }] };
  const plugin = {
    id: 'toolbox', name: '工作区工具', description: '管理工作目录与默认分支', enabled: true, source: 'global',
    hasConfigSchema: true, configSchema: schema, diagnostics: [{ level: 'info', message: '加载完成', stage: 'load' }],
  };
  const broken = { id: 'other', name: '任务通知', source: 'project', enabled: true, error: '缺少通知地址' };
  const resources = { plugins: [plugin, broken], mcp: [], skills: [], warnings: [] };
  await mockBridge(page, { readyOverrides: { resources }, rpcResults: {
    getPluginConfig: { pluginId: plugin.id, schema, global: {}, project: {}, defaults: {}, globalFile: 'global.json', projectFile: 'local.json' },
  } });
  await page.goto('/');
  await page.locator('.nav-dock').getByRole('button', { name: '插件 / MCP / 技能' }).click();
  const dialog = page.getByRole('dialog', { name: '扩展、插件与技能中心' });
  const field = dialog.getByLabel('工作目录', { exact: true });
  await expect(field).toBeVisible();
  await expect(dialog.getByText('加载完成')).toBeHidden();
  await expect(dialog.getByText('注册能力')).toBeHidden();
  await dialog.screenshot({ path: info.outputPath('extension-settings.png') });
  await field.fill('draft');
  await dialog.getByRole('tab', { name: /技能/ }).click();
  await expect(page.getByRole('dialog', { name: '放弃未保存的插件配置' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(field).toHaveValue('draft');
  await dialog.getByRole('button', { name: '撤销修改' }).click();
  await page.setViewportSize({ width: 640, height: 800 });
  await dialog.getByRole('button', { name: /任务通知/ }).click();
  await expect(dialog.getByText('缺少通知地址').filter({ visible: true })).toBeVisible();
  await dialog.screenshot({ path: info.outputPath('extension-narrow.png') });
  await dialog.getByRole('button', { name: '返回列表' }).click();
  await expect(dialog.getByRole('button', { name: /任务通知/ })).toBeVisible();
});
