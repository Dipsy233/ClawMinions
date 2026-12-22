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
