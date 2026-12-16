import { test, expect } from '@playwright/test';
import { mockBridge, emitFrame } from './mockBridge';

for (const width of [820, 1600]) test(`55 file delivery folds and stays below readable prose at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 });
  await mockBridge(page); await page.goto('/');
  await expect(page.locator('body')).toContainText('离线验收任务');
  for (let i=0;i<55;i++) await emitFrame(page, { type:'event', event:{ type:'tool.complete', runId:'qa-original-run', minionId:'root', data:{name:'workspace.write', argsPreview:`desktop/src/components/long-component-name-${i}.tsx`, result:'saved'} } });
  await emitFrame(page, { type:'event', event:{ type:'user.message', runId:'qa-original-run', minionId:'root', data:{content:'交付完成。这是一段用于验收正文宽度的中文说明，关联文件应在正文下方显示，长路径和五十五个文件不能把这段正文压缩为每行两个汉字。'.repeat(3)} } });
  const evidence = page.getByRole('complementary', {name:'交付关联记录'});
  await expect(evidence).toBeVisible();
  const files = evidence.locator('.delivery-files');
  await expect(files.locator('summary')).toContainText('55');
  expect(await files.getAttribute('open')).toBeNull();
  await expect(files.locator('button')).toHaveCount(55);
  await expect(files.locator('button').first()).toBeHidden();
  const bubble = evidence.locator('..').locator('.chat-bubble');
  const assertGeometry = async () => {
    const a=await bubble.boundingBox(), b=await evidence.boundingBox();
    expect(a).not.toBeNull(); expect(b).not.toBeNull();
    expect(a!.width).toBeGreaterThan(width === 820 ? 200 : 350);
    expect(b!.y).toBeGreaterThanOrEqual(a!.y+a!.height-1);
    expect(b!.x+b!.width).toBeLessThanOrEqual(width+1);
  };
  await assertGeometry();
  await files.locator('summary').click();
  await expect(files.locator('button').first()).toBeVisible();
  await assertGeometry();
  await page.screenshot({ path:`test-results/delivery-55-${width}.png`, fullPage:true });
  await files.locator('summary').click();
  await expect(files.locator('button').first()).toBeHidden();
});
