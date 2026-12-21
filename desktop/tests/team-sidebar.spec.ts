import { expect, test } from '@playwright/test';
import { activateMockRun, calls, emitFrame, mockBridge } from './mockBridge';

test('demo tree branches down without pushing the feed; profiles switch and open the correct chat', async ({ page }) => {
  await page.goto('/');
  const feed = page.locator('#feed');
  const before = await feed.boundingBox();
  await page.getByTitle('团队概览', { exact: true }).click();
  const tree = page.getByRole('region', { name: '团队成员树' });
  const cards = tree.getByRole('button');
  await expect(cards).toHaveCount(4);
  expect(await feed.boundingBox()).toEqual(before);
  const [leader, a, b, c] = await cards.evaluateAll((items) => items.map((el) => {
    const rect = el.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y };
  }));
  expect(a.y).toBeGreaterThan(leader.y);
  expect(a.y).toEqual(b.y);
  expect(b.y).toEqual(c.y);
  expect(a.x).toBeLessThan(leader.x);
  expect(leader.x).toBeLessThan(c.x);
  await tree.getByRole('button', { name: /theme/ }).click();
  const dialog = page.getByRole('dialog', { name: '成员资料' });
  await expect(dialog).toContainText('在 tokens.css 定义亮/暗主题变量');
  await dialog.getByRole('button', { name: 'nav', exact: true }).click();
  await expect(dialog).toContainText('修复窄屏导航溢出并接入主题开关');
  await expect(dialog).toContainText('src/components/Nav.tsx');
  await dialog.getByRole('button', { name: '进入聊天' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('#chat .chat-title .name')).toHaveText('nav');
  const trigger = page.getByTitle('成员资料', { exact: true });
  await trigger.click();
  await expect(dialog.getByRole('heading', { name: 'nav' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('live profiles resolve original prompts lazily, preserve newlines and show grant boundaries', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await activateMockRun(page);
  const profileCalls = async () => (await calls(page)).filter((c) => c.method === 'getMemberProfile');
  expect(await profileCalls()).toHaveLength(0);
  await page.getByTitle('成员资料', { exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '成员资料' });
  await expect(dialog).toContainText('为离线验收任务制定执行计划。');
  await expect(dialog).toContainText('验收领队');
  expect((await profileCalls()).map((c) => c.params)).toEqual([expect.objectContaining({ runId: 'qa-original-run', minionId: 'root' })]);
  const longPrompt = '从历史记录开始。\n' + '第一行及其余内容。'.repeat(100) + '\n完毕。';
  await emitFrame(page, { type: 'event', event: { type: 'minion.spawn', runId: 'qa-original-run', minionId: 'peer', data: {
    name: 'Reviewer', parentId: 'root', initialInstructions: longPrompt, writablePaths: ['src/demo.ts'],
    capabilities: ['read', { name: 'edit', delegable: true }, { name: 'shell', deferred: true }],
  } } });
  await dialog.getByRole('button', { name: 'Reviewer' }).click();
  await expect(dialog.locator('.member-prompt-text')).toHaveText(longPrompt, { useInnerText: true });
  await expect(dialog).not.toContainText('为离线验收任务制定执行计划。');
  await expect(dialog).toContainText('src/demo.ts');
  await expect(dialog).toContainText('edit可转授');
  await expect(dialog).toContainText('shell延迟激活');
  expect(await profileCalls()).toHaveLength(1);
  await dialog.getByRole('button', { name: '关闭侧栏' }).click();
  await expect(dialog).toHaveCount(0);
});

test('narrow directory scrolls in two axes and retains nested, orphaned and cyclic members once', async ({ page }) => {
  await mockBridge(page);
  await page.setViewportSize({ width: 820, height: 560 });
  await page.goto('/');
  await activateMockRun(page);
  const minions = [
    { id: 'root', parentId: null },
    ...Array.from({ length: 8 }, (_, i) => ({ id: `worker-${i}`, parentId: 'root' })),
    ...Array.from({ length: 7 }, (_, i) => ({ id: `nested-${i}`, parentId: i ? `nested-${i - 1}` : 'worker-7' })).reverse(),
    { id: 'orphan', parentId: 'missing' }, { id: 'a', parentId: 'b' }, { id: 'b', parentId: 'a' },
  ].map((member) => ({ ...member, name: member.id, status: 'idle' }));
  await emitFrame(page, { type: 'state', state: { runId: 'qa-original-run', rootId: 'root', status: 'stopped', minions } });
  await page.getByTitle('团队概览', { exact: true }).click();
  const tree = page.getByRole('region', { name: '团队成员树' });
  await expect(tree.getByRole('button')).toHaveCount(minions.length);
  expect(await tree.evaluate((el) => el.scrollWidth > el.clientWidth && el.scrollHeight > el.clientHeight)).toBe(true);
  await tree.getByRole('button', { name: /nested-6/ }).click();
  const dialog = page.getByRole('dialog', { name: '成员资料' });
  await expect(dialog.locator('dd').first()).toHaveText('nested-5');
  await expect(dialog).toContainText('未记录最初提示词');
  await dialog.getByRole('button', { name: '团队概览' }).click();
  await expect(tree.getByRole('button', { name: /nested-6/ })).toBeInViewport();
  await page.mouse.click(10, 160);
  await expect(tree).toHaveCount(0);
});
