import { test, expect } from '@playwright/test';
import { mockBridge, activateMockRun, emitFrame, exitBridge, calls } from './mockBridge';

for (const failure of ['failRestore', 'omitSnapshot']) {
  test(`recovery ${failure} keeps draft gated and permits retry`, async ({ page }) => {
    await mockBridge(page); await page.goto('/'); await activateMockRun(page);
    const input = page.getByRole('textbox', { name: '输入消息', exact: true });
    await input.fill('断线草稿');
    await page.evaluate(flag => (window as any).__qa[flag] = true, failure);
    await exitBridge(page);
    await expect(input).toBeEditable();
    await page.getByRole('button', { name: /重新连接/ }).click();
    await expect(page.locator('.connection-bar').filter({ hasText: '恢复会话失败' })).toBeVisible();
    await expect(page.locator('#reply').getByRole('button', { name: '发送', exact: true })).toBeDisabled();
    expect((await calls(page)).some(c => ['startGoal','startNewSession','continueRun','sendFromUser'].includes(c.method))).toBe(false);
    await page.evaluate(flag => (window as any).__qa[flag] = false, failure);
    await page.getByRole('button', { name: /重新连接/ }).click();
    await expect(page.locator('#reply').getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    await expect(input).toHaveValue('断线草稿');
    await page.locator('#reply').getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(async () => (await calls(page)).some(c => c.method === 'continueRun')).toBe(true);
    expect((await calls(page)).filter(c => c.method === 'getRunSnapshot').map(c=>c.params.runId)).toEqual(['qa-original-run','qa-original-run','qa-original-run']);
  });
}

test('paused inbox exposes the reason and in-place retry beside the composer', async ({ page }) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  await emitFrame(page, {type:'state',state:{runId:'qa-original-run',rootId:'root',goal:'离线验收任务',status:'stopped',stopReason:'QA重试原因',minions:[{id:'root',name:'验收领队',status:'idle',retryable:true,parentId:null}]}});
  await emitFrame(page, {type:'event',event:{type:'runtime.stop',runId:'qa-original-run',minionId:'root',data:{reason:'QA重试原因'}}});
  const notice=page.locator('.composer-pause-notice');
  await expect(notice).toContainText('领队 已暂停');
  await expect(notice).toContainText('QA重试原因');
  await page.evaluate(() => (window as any).__qa.rejectMethod = 'retryMinion');
  await notice.getByRole('button',{name:/重试/}).click();
  await expect(page.getByText('QA请求被拒绝')).toBeVisible();
  await expect(page.getByText(/已受理.*原地重试/)).toHaveCount(0);
  await expect.poll(async()=>(await calls(page)).some(call=>call.method==='retryMinion'&&call.params.targetId==='root')).toBe(true);
  await page.evaluate(() => (window as any).__qa.rejectMethod = null);
  await notice.getByRole('button',{name:/重试/}).click();
  await expect(page.getByText(/已受理.*原地重试/)).toBeVisible();
});

test('normal sleep with previous activity is not a retryable interruption', async ({ page }) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  const runId = 'qa-original-run';
  await emitFrame(page, { type: 'event', event: {
    type: 'mailbox.send', runId, minionId: 'root', data: { messageId: 'msg-1', to: 'user', content: 'QA正常消息' },
  } });
  await emitFrame(page, { type: 'state', state: {
    runId, status: 'stopped', rootId: 'root', minions: [{ id: 'root', name: '验收领队', status: 'idle', parentId: null, retryable: false }],
  } });
  await expect(page.locator('.chat-bubble').filter({ hasText: 'QA正常消息' })).toBeVisible();
  await expect(page.locator('.composer-pause-notice button')).toHaveCount(0);
  const leader = page.locator('[data-room="root"]');
  await leader.click();
  await expect(leader).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('button', { name: /原地重试/ })).toHaveCount(0);
});

test('a restored joint question can be answered from the second asker’s room', async ({ page }) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  await emitFrame(page, { type: 'state', state: {
    runId: 'qa-original-run', status: 'waiting', rootId: 'root',
    askingActor: 'root', askingActors: ['root', 'b'], question: 'QA共同确认',
    minions: [
      { id: 'root', name: '验收领队', status: 'waiting', parentId: null },
      { id: 'b', name: '成员乙', status: 'waiting', parentId: 'root' },
    ],
  } });
  const second = page.locator('[data-room="member:b"]');
  await second.click();
  await expect(second).toHaveAttribute('aria-current', 'page');
  const input = page.getByRole('textbox', { name: '回复 领队、成员乙' });
  await input.fill('统一回复');
  await page.evaluate(() => (window as any).__qa.rejectMethod = 'replyQuestion');
  await input.press('Enter');
  await expect(page.getByText('QA请求被拒绝')).toBeVisible();
  await expect(input).toHaveValue('统一回复');
  await page.evaluate(() => (window as any).__qa.rejectMethod = null);
  await input.press('Enter');
  await expect(input).toHaveValue('');
  const attempts = (await calls(page)).filter(call => call.method === 'replyQuestion');
  expect(attempts).toHaveLength(2);
  expect(attempts[1]!.params.expectedQuestion.text).toBe('QA共同确认');
});

test('recovery pending disables send and IME Enter does not submit', async ({ page }) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill('中文输入');
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, keyCode: 229 });
  expect((await calls(page)).some(c=>c.method === 'continueRun')).toBe(false);
  const snapshotsBefore = (await calls(page)).filter(c=>c.method === 'getRunSnapshot').length;
  await page.evaluate(() => (window as any).__qa.holdRestore = true);
  await exitBridge(page); await page.getByRole('button', { name: /重新连接/ }).click();
  await expect(page.locator('#reply').getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await expect.poll(async () => (await calls(page)).filter(c=>c.method === 'getRunSnapshot').length).toBeGreaterThan(snapshotsBefore);
  await page.evaluate(() => (window as any).__qa.release());
  await expect(page.locator('#reply').getByRole('button', { name: '发送', exact: true })).toBeEnabled();
});

test('new session cancels an outstanding history load without locking the composer', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await page.evaluate(() => (window as any).__qa.holdRestore = true);
  await page.locator('.session-rail .ws-run').filter({ hasText: '离线验收任务' }).click();
  await expect.poll(() => page.evaluate(() => !!(window as any).__qa.release)).toBe(true);
  await page.keyboard.press('Control+n');
  await expect(page.getByText('已开启干净的新会话')).toBeVisible();
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill('全新的任务');
  await expect(page.locator('#reply .send-pill')).toBeEnabled();
  await page.evaluate(() => (window as any).__qa.release());
  await expect(input).toHaveValue('全新的任务');
  await input.press('Enter');
  await expect.poll(async () => (await calls(page)).filter(c => c.method === 'startGoal').length).toBe(1);
});

test('bridge exit during workspace selection keeps the reconnect action available', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await activateMockRun(page);
  await page.evaluate(() => {
    const qa = (window as any).__qa;
    qa.pickedFolder = 'C:/qa-other';
    qa.exitOnMethod = 'selectWorkspace';
  });
  await page.locator('.proj-btn').click();
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill('恢复后发送');
  await expect(page.locator('#reply .send-pill')).toBeDisabled();
  await page.getByRole('button', { name: '重新连接' }).click();
  await expect(page.locator('#reply .send-pill')).toBeEnabled();
  await expect(input).toHaveValue('恢复后发送');
  await expect(page.getByRole('banner')).toContainText('离线验收任务');
});

test('a browser without the native bridge stays empty and exposes no removed demo entry', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await expect(page.getByRole('banner')).toContainText('桥接不可用');
  await expect(page.locator('body')).toContainText('当前浏览器无法连接本机桥接，请打开桌面端运行任务。');
  await expect(page.locator('.session-rail .ws-run')).toHaveCount(0);
  await expect(page.locator('.left-rail [data-room="root"], .left-rail [data-room^="member:"]')).toHaveCount(0);
  await expect(page.locator('[data-entry]')).toHaveCount(0);
  await expect(page.getByRole('group', { name: '演示阶段' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /体验演示|返回工作区/ })).toHaveCount(0);
  await expect(page.getByText('DEMO', { exact: true })).toHaveCount(0);
  await page.getByRole('textbox', { name: '输入消息', exact: true }).fill('没有桥接时不能启动任务');
  await expect(page.locator('#reply .send-pill')).toBeDisabled();
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: '命令面板' });
  await palette.getByRole('textbox').fill('/demo');
  await expect(palette.getByRole('option')).toHaveCount(0);
  await expect(palette).toContainText('没有匹配的命令');
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});
