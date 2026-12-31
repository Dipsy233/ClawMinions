import { test, expect, type Page } from '@playwright/test';
import { mockBridge, activateMockRun, emitFrame, calls } from './mockBridge';

const runId = 'qa-original-run';
const route = { runId, workspaceKey: 'work', sessionKey: `work__${runId}` };
const state = {
  runId, rootId: 'root', goal: '离线验收任务', status: 'stopped', minions: [
    { id: 'root', name: '验收领队', status: 'idle', parentId: null },
    { id: 'alice', name: '成员甲', status: 'idle', parentId: 'root' },
    { id: 'bob', name: '成员乙', status: 'idle', parentId: 'root' },
  ],
};
const mail = (seq: number, content: string, from = 'alice', to = 'user') => ({
  type: 'mailbox.send', runId, seq, minionId: from, data: { from, to, content, messageId: `msg-${seq}` },
});

async function open(page: Page, events: unknown[], running = false) {
  await mockBridge(page, { rpcResults: { getRunSnapshot: { ...route, state, events, running } } });
  await page.goto('/');
  await activateMockRun(page);
  return {
    picker: page.locator('.composer-line .composer-recipient'),
    input: page.getByRole('textbox', { name: '输入消息', exact: true }),
    rows: page.locator('#feed [data-entry]'),
    earlier: page.getByRole('button', { name: '↑ 加载更早的聊天记录' }),
  };
}

async function respond(page: Page, events: unknown[], hasMore = false) {
  await page.evaluate(payload => { (window as any).__qa.rpcResults.getRunHistory = payload; }, { ...route, events, hasMore });
}

async function holdHistory(page: Page) {
  await page.evaluate(() => {
    const w = window as any;
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (args?.message?.method === 'getRunHistory') await new Promise(resolve => { w.__qa.release = resolve; });
      return invoke(cmd, args);
    };
  });
}

const historyCalls = async (page: Page) => (await calls(page)).filter(c => c.method === 'getRunHistory');

test('scrollback preserves the original anchor, live tail and stable quoted event across page boundaries', async ({ page }) => {
  test.setTimeout(45000);
  const { earlier, rows, input } = await open(page, [mail(200, '快照首条'),
    ...Array.from({ length: 20 }, (_, i) => mail(201 + i, `尾页记录 ${i}`))]);
  await respond(page, Array.from({ length: 130 }, (_, i) => mail(i + 20, `早期报告 ${i + 20}`)), true);
  await page.locator('#feed').hover();
  await page.mouse.wheel(0, -5000);
  await expect(earlier).toBeInViewport();
  const anchor = rows.filter({ hasText: '快照首条' });
  await expect(anchor).toBeInViewport();
  const anchorY = await anchor.evaluate(el => el.getBoundingClientRect().y);
  await earlier.click();
  await expect(rows.first()).toContainText('早期报告 90');
  await expect.poll(async () => Math.abs((await anchor.evaluate(el => el.getBoundingClientRect().y)) - anchorY)).toBeLessThan(3);
  await expect(page.locator('.scroll-bottom-pill')).not.toContainText('新消息');
  await page.getByRole('button', { name: '加载更早的 60 条消息' }).click();
  await page.getByRole('button', { name: '加载更早的 10 条消息' }).click();
  await expect(rows.first()).toContainText('早期报告 20');
  await respond(page, [mail(1, '最早一条')]);
  await earlier.click();
  await expect(rows.first()).toContainText('最早一条');
  await expect(earlier).toHaveCount(0);
  expect((await historyCalls(page)).map(c => c.params)).toEqual([{ ...route, beforeSeq: 200 }, { ...route, beforeSeq: 20 }]);
  await emitFrame(page, { type: 'event', event: mail(221, '新到的消息', 'bob') });
  await expect(page.locator('.scroll-bottom-pill')).toContainText('1 条新消息');
  const first = rows.first();
  await first.hover();
  await first.getByRole('button', { name: '引用回复 @成员甲' }).click();
  await input.fill('请继续');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  const sent = (await calls(page)).find(c => c.method === 'continueRun')!.params;
  expect(sent).toMatchObject({ ...route, targetId: 'alice', onlyTarget: true, followUp: '> [@成员甲 #e1]: 最早一条\n\n请继续' });
  await expect(rows).toHaveCount(60);
  await emitFrame(page, { type: 'event', event: mail(222, sent.followUp, 'user', 'alice') });
  await page.locator('.chat-reply-quote').click();
  await expect(rows.first()).toContainText('最早一条');
  await expect(rows.first()).toHaveClass(/is-attention-pulse/);
  await expect(rows.first()).toBeInViewport();
  await page.getByRole('button', { name: '返回刚才位置' }).click();
  await expect(rows.filter({ hasText: '新到的消息' })).toBeInViewport();
});

test('search traverses unmatched pages, retries the same cursor and keeps its selected result on prepend', async ({ page }) => {
  const { rows } = await open(page, [mail(200, '当前记录')]);
  await page.keyboard.press('Control+f');
  const search = page.getByRole('searchbox', { name: '搜索聊天记录' });
  await search.fill('检索词');
  await expect(rows).toHaveCount(0);
  await page.evaluate(() => { (window as any).__qa.rejectMethod = 'getRunHistory'; });
  await page.getByRole('button', { name: '查找更早' }).click();
  const retry = page.getByRole('button', { name: '加载失败，重试' });
  await expect(retry).toBeVisible();
  await page.evaluate(() => { (window as any).__qa.rejectMethod = ''; });
  await respond(page, [mail(180, '检索词：内部', 'bob', 'alice')], true);
  await retry.click();
  const more = page.getByRole('button', { name: '本页无匹配，继续加载' });
  await expect(more).toBeVisible();
  await expect(rows).toHaveCount(0);
  await respond(page, [mail(150, '检索词：中间')], true);
  await more.click();
  const current = page.locator('#feed [data-entry][aria-current]');
  await expect(current).toContainText('检索词：中间');
  await respond(page, [mail(2, '检索词：开头')]);
  await page.getByRole('button', { name: '查找更早' }).click();
  await expect(page.locator('.chat-search-bar [aria-live]')).toHaveText('2 / 2');
  await expect(current).toContainText('检索词：中间');
  await search.press('Shift+Enter');
  await expect(current).toContainText('检索词：开头');
  expect((await historyCalls(page)).map(c => c.params.beforeSeq)).toEqual([200, 200, 180, 150]);
  await search.press('Escape');
  await expect(page.locator('#feed')).not.toContainText('检索词：内部');
  await page.locator('[data-room="team"]').click();
  await expect(page.locator('#feed')).toContainText('检索词：内部');
});

test('a broadcast across the page boundary remains one search hit and its later recipient quote resolves', async ({ page }) => {
  const broadcast = (seq: number, to: string) => ({
    ...mail(seq, '联合发布', 'root', to), timestamp: '2026-01-01T00:00:00Z',
  });
  const { rows } = await open(page, [broadcast(200, 'bob'), mail(201, '> [@root #e200]: 联合发布\n\n收到')]);
  await page.locator('[data-room="team"]').click();
  await page.keyboard.press('Control+f');
  const search = page.getByRole('searchbox', { name: '搜索聊天记录' });
  await search.fill('联合发布');
  await respond(page, [mail(198, '联合发布计划'), broadcast(199, 'alice')]);
  await page.getByRole('button', { name: '查找更早' }).click();
  await expect(page.locator('.chat-search-bar [aria-live]')).toHaveText('2 / 3');
  await expect(rows.nth(1)).toHaveAttribute('aria-current', 'true');
  await search.press('Escape');
  await page.locator('.chat-reply-quote').click();
  await expect(rows.nth(1)).toHaveClass(/is-attention-pulse/);
});

test('an empty inbox permits older pages; stale responses cannot cross a session change', async ({ page }) => {
  const { earlier } = await open(page, [mail(200, '仅内部', 'bob', 'alice')]);
  await respond(page, [mail(20, '不应出现')]);
  await holdHistory(page);
  await earlier.click();
  await expect(page.getByRole('button', { name: '正在加载…' })).toBeDisabled();
  await page.keyboard.press('Control+n');
  await expect(page.getByText('已开启干净的新会话')).toBeVisible();
  await page.evaluate(() => (window as any).__qa.release());
  await expect.poll(async () => (await historyCalls(page)).length).toBe(1);
  await expect(page.locator('#feed')).not.toContainText('不应出现');
  await expect(earlier).toHaveCount(0);
});

test('only explicit user mail follows the sender; draft and ordinary reply lock the exact recipient', async ({ page }) => {
  const { input, picker, rows } = await open(page, [mail(1, '首封来信')], true);
  await expect(picker).toHaveAttribute('aria-label', '发给 成员甲');
  await emitFrame(page, { type: 'event', event: { runId, seq: 2, type: 'user.notify', minionId: 'bob', data: { message: '普通提醒' } } });
  await expect(rows.last()).toContainText('普通提醒');
  await expect(rows.last().getByRole('button', { name: '回复 @成员乙', exact: true })).toHaveCount(0);
  await expect(picker).toHaveAttribute('aria-label', '发给 成员甲');
  await input.fill('保留正文');
  await emitFrame(page, { type: 'event', event: mail(3, '新的来信', 'bob') });
  await expect(rows.last()).toContainText('新的来信');
  await expect(picker).toHaveAttribute('aria-label', '发给 成员甲');
  await rows.last().hover();
  await rows.last().getByRole('button', { name: '引用回复 @成员乙' }).click();
  await expect(picker).toHaveAttribute('aria-label', '发给 成员乙');
  await expect(page.locator('.composer-reply-bar')).toContainText('新的来信');
  await rows.first().hover();
  await rows.first().getByRole('button', { name: '回复 @成员甲', exact: true }).click();
  await expect(page.locator('.composer-reply-bar')).toHaveCount(0);
  await expect(input).toHaveValue('保留正文');
  await expect(picker).toHaveAttribute('aria-label', '发给 成员甲');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  expect((await calls(page)).find(c => c.method === 'sendFromUser')!.params).toMatchObject({ ...route, targetId: 'alice', content: '保留正文' });
  await expect(picker).toHaveAttribute('aria-label', '发给 成员乙');
  // Explicitly picking the current default must lock it even before a draft exists.
  await picker.click();
  await page.getByRole('option').filter({ hasText: '成员乙' }).click();
  await emitFrame(page, { type: 'event', event: mail(4, '再次来信') });
  await expect(rows.last()).toContainText('再次来信');
  await expect(picker).toHaveAttribute('aria-label', '发给 成员乙');
  await input.fill('还是发给乙');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  expect((await calls(page)).filter(c => c.method === 'sendFromUser').at(-1)!.params).toMatchObject({ targetId: 'bob', content: '还是发给乙' });
  await emitFrame(page, { type: 'event', event: { runId, seq: 5, type: 'user.question', minionId: 'alice', data: { question: '现在确认吗？' } } });
  await expect(page.getByRole('textbox', { name: '回复 成员甲' })).toBeVisible();
  await expect(page.locator('#feed').getByRole('button', { name: /回复 @/ })).toHaveCount(0);
});
