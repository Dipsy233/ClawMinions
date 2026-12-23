import { test, expect } from '@playwright/test';
import { mockBridge, activateMockRun, emitFrame } from './mockBridge';

for (const width of [820, 1600]) test(`explicit inbox message stays readable without inferred file evidence at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 });
  await mockBridge(page);
  await page.goto('/');
  await activateMockRun(page);
  const runId = 'qa-original-run';
  for (let i = 0; i < 55; i++) {
    await emitFrame(page, { type: 'event', event: {
      type: 'tool.complete', runId, minionId: 'root',
      data: { name: 'workspace.write', argsPreview: `desktop/src/components/long-component-name-${i}.tsx`, result: 'saved' },
    } });
  }
  const content = '交付完成。这是一段用于验收正文宽度的中文说明。运行期间写入的文件不应自动附加到这条消息中。'.repeat(3);
  await emitFrame(page, { type: 'event', event: { type: 'user.message', runId, minionId: 'root', data: { content } } });
  const bubble = page.locator('.chat-bubble').filter({ hasText: content });
  await expect(bubble).toBeVisible();
  await expect(page.getByRole('complementary', { name: '交付关联记录' })).toHaveCount(0);
  await expect(bubble).not.toContainText('long-component-name-');
  const bounds = await bubble.boundingBox();
  expect(bounds!.width).toBeGreaterThan(width === 820 ? 200 : 350);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1);
});

test('a private draft does not produce synthetic team traces, mailbox messages or a pending question', async ({ page }) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  const runId = 'qa-original-run';
  const draft = '是否提交？这是尚未发送的模型文本';
  await emitFrame(page, { type: 'state', state: {
    runId, rootId: 'root', status: 'running',
    minions: [
      { id: 'root', name: '验收领队', status: 'running', parentId: null },
      { id: 'alice', name: '成员甲', status: 'idle', parentId: 'root' },
    ],
  } });
  await emitFrame(page, { type: 'event', event: { runId, minionId: 'root', type: 'model.message', data: { content: draft } } });
  await expect(page.getByRole('textbox', { name: '输入消息', exact: true })).toBeVisible();
  await expect(page.locator('#feed')).not.toContainText(draft);
  await page.getByTitle('团队群聊', { exact: true }).click();
  await expect(page.locator('#feed')).not.toContainText(draft);
  await expect(page.locator('.trace-card')).toHaveCount(0);
  await page.keyboard.press('Alt+3');
  await expect(page.locator('#feed')).toContainText('私有草稿 · 未发送');
  await expect(page.locator('#feed')).toContainText(draft);
  await page.getByTitle('显示或隐藏思考、工具调用与个人房私有草稿').click();
  await expect(page.locator('#feed')).not.toContainText(draft);
});
