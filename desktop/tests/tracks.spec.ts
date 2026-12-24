import { expect, test, type Page } from '@playwright/test';
import { activateMockRun, emitFrame, mockBridge } from './mockBridge';

const stage = (page: Page) => page.getByRole('region', { name: '执行轨道' });
const time = (page: Page) => stage(page).locator('.track-time > span');
const chapter = (page: Page, name: string) => stage(page).getByRole('button', { name, exact: true });

test('the demo plays by itself, stops at the question, and the answer decides how it ends', async ({ page }) => {
  await page.goto('/');
  const running = stage(page).locator('.track-clip[data-running]');
  await expect.poll(() => running.count()).toBeGreaterThan(1);
  await stage(page).getByRole('button', { name: '播放速度 5 倍' }).click();
  const hold = stage(page).getByRole('button', { name: '领队 在等你' });
  await expect(hold).toBeVisible({ timeout: 14_000 });
  await expect(time(page)).toHaveText('01:28');
  // The run has no later part until someone answers.
  await stage(page).getByRole('slider', { name: '播放位置' }).press('End');
  await expect(time(page)).toHaveText('01:28');
  await page.locator('#reply').getByRole('button', { name: /开关放进菜单/ }).click();
  await page.locator('.answer-send').click();
  await expect(hold).toHaveCount(0);
  await chapter(page, '交付').click();
  await expect(time(page)).toHaveText('02:18');
  await expect(page.locator('#feed')).toContainText('开关放进菜单');
  await expect(page.locator('#feed')).not.toContainText('导航按你选的「收起品牌文字」');
});

test('scrubbing moves the conversation and the files to that moment', async ({ page }) => {
  await page.goto('/');
  await chapter(page, '问你').click();
  await expect(page.locator('#feed')).toContainText('有两个方案');
  await chapter(page, '组队').click();
  await expect(time(page)).toHaveText('00:14');
  await expect(page.locator('#feed')).not.toContainText('有两个方案');
  await page.getByRole('button', { name: '产物', exact: true }).click();
  await page.locator('#work').getByRole('button', { name: '变更', exact: true }).click();
  await expect(page.locator('#work')).toContainText('还没有写到这个文件');
  await chapter(page, '问你').click();
  await expect(page.locator('#work .diff-viewer-pre')).toContainText('ThemeToggle');

  const slider = stage(page).getByRole('slider', { name: '播放位置' });
  await slider.focus();
  await slider.press('ArrowLeft');
  await expect(time(page)).toHaveText('01:27');
  await expect(slider).toHaveAttribute('aria-valuetext', /^01:2\d，nav：/);
});

test('looking back in a live run keeps recording and returns to now', async ({ page }) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  const at = (seconds: number) => new Date(Date.now() - 60_000 + seconds * 1000).toISOString();
  const event = (seconds: number, type: string, minionId?: string, data: object = {}) =>
    emitFrame(page, { type: 'event', event: { type, runId: 'qa-original-run', minionId, timestamp: at(seconds), data } });
  await event(0, 'runtime.start');
  await event(0, 'minion.spawn', 'root', { name: 'orchestrator' });
  await event(1, 'minion.spawn', 'alice', { name: '成员甲', parentId: 'root' });
  await event(5, 'user.notify', 'alice', { message: '最早的消息' });
  await event(50, 'user.notify', 'alice', { message: '最近的消息' });
  await page.getByTitle('团队群聊', { exact: true }).click();
  await expect(stage(page).locator('.track-link')).toHaveCount(2);
  await expect(page.getByRole('button', { name: '回到现在' })).toHaveCount(0);
  await stage(page).locator('.track-link').first().click();
  await expect(page.locator('.feed-entry').filter({ hasText: '最早的消息' })).toHaveClass(/is-attention-pulse/);
  await page.getByRole('button', { name: '回到现在' }).click();
  await expect(page.getByRole('button', { name: '回到现在' })).toHaveCount(0);
});

test('collapsing the tracks is remembered and gives the conversation the room', async ({ page }) => {
  await page.goto('/');
  const height = () => page.locator('#feed').evaluate((el) => el.clientHeight);
  const before = await height();
  await stage(page).getByRole('button', { name: '收起轨道' }).click();
  await expect.poll(height).toBeGreaterThan(before + 60);
  await page.reload();
  await expect(stage(page).getByRole('button', { name: '展开轨道' })).toBeVisible();
});
