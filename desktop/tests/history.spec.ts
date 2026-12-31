import { test, expect } from '@playwright/test';
import { mockBridge, activateMockRun, emitFrame } from './mockBridge';

test('attention jump loads the old page, confirms visibility, and returns to the prior position', async ({ page }) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  await emitFrame(page, {type:'state',state:{runId:'qa-original-run',rootId:'root',goal:'离线验收任务',status:'stopped',minions:[
    {id:'root',name:'验收领队',status:'idle',parentId:null},
    {id:'alice',name:'成员甲',status:'failed',parentId:'root'},
    {id:'bob',name:'成员乙',status:'idle',parentId:'root'},
  ]}});
  await page.locator('[data-room="team"]').click();
  const event=(type:string,minionId:string,data:any)=>emitFrame(page,{type:'event',event:{type,runId:'qa-original-run',minionId,data}});
  await event('minion.error','alice',{error:'QA最早异常'});
  await page.evaluate(() => {
    const frame=(window as any).__qa.frame;
    for(let i=0;i<180;i++) {
      const minionId=i%2?'bob':'root';
      frame({type:'event',event:{type:'user.notify',runId:'qa-original-run',minionId,data:{message:`QA历史消息 ${i}`}}});
    }
  });
  await expect(page.getByRole('button',{name:'定位异常消息'})).toBeVisible();
  await expect(page.locator('.feed-entry').filter({hasText:'QA最早异常'})).toHaveCount(0);
  await expect(page.locator('.load-history')).toContainText('加载更早的 60 条消息');
  await page.getByRole('button',{name:'定位异常消息'}).click();
  const target=page.locator('.feed-entry').filter({hasText:'QA最早异常'});
  await expect(target).toBeInViewport();
  await expect(target).toHaveClass(/is-attention-pulse/);
  await expect(page.getByRole('button',{name:'定位异常消息'})).toHaveCount(0);
  const returnButton=page.getByRole('button',{name:'返回刚才位置'});
  await expect(returnButton).toBeVisible();
  await returnButton.click();
  await expect(page.getByRole('button',{name:'返回刚才位置'})).toHaveCount(0);
  await expect.poll(()=>page.locator('#feed').evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight)).toBeLessThan(3);
});

test('a message hidden by chat search stays unread across room changes until returning to the feed', async ({ page }) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  const dm = page.locator('[data-room="dm"]');
  const leader = page.locator('[data-room="root"]');
  await expect(dm).toHaveAttribute('aria-current', 'page');
  await page.keyboard.press('Control+f');
  const search = page.getByRole('searchbox', { name: '搜索聊天记录' });
  await search.fill('只搜索旧记录');
  await emitFrame(page, { type: 'event', event: {
    type: 'user.notify', runId: 'qa-original-run', minionId: 'root', data: { message: '新来的验收消息' },
  } });
  await expect(leader.locator('.unread')).toHaveText('1');
  await leader.click();
  await expect(dm.locator('.unread')).toHaveText('1');
  await dm.click();
  await expect(search).toHaveValue('只搜索旧记录');
  await search.press('Escape');
  await expect(page.locator('#feed')).toContainText('新来的验收消息');
  await leader.click();
  await expect(dm.locator('.unread')).toHaveCount(0);
});

test('project history sorts independently of pins and paginates past the first bridge batch', async ({ page }) => {
  const workspace = 'C:/qa-workspace';
  const runs = Array.from({ length: 16 }, (_, i) => ({
    runId: i === 0 ? 'qa-original-run' : `run-${i + 1}`, directory: `run-${i + 1}`,
    goal: i === 0 ? '离线验收任务' : `会话 ${i + 1}`, status: 'completed',
    updatedAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  }));
  const groups = [
    { workspace: 'C:/empty', name: 'empty', runs: [] },
    { workspace: 'C:/older', name: 'older', runs: [runs[2]] },
    { workspace, name: 'qa-workspace', runs: runs.slice(-12), hasMore: true },
  ];
  await mockBridge(page, { rpcResults: { listWorkspacesRuns: groups } });
  await page.goto('/');
  const rail = page.locator('.session-rail');
  const project = rail.locator('.ws-group').first();
  const titles = project.locator('.ws-run-title');
  const more = project.getByRole('button', { name: '显示更多' });
  await expect(rail.locator('.ws-group-name')).toHaveText(['qa-workspace', 'older', 'empty']);
  await expect(titles).toHaveText(['会话 16', '会话 15', '会话 14', '会话 13', '会话 12']);
  await more.click();
  await expect(titles).toHaveCount(10);
  await page.evaluate(({ workspace, runs }) => {
    const results = (window as any).__qa.rpcResults;
    results.listWorkspacesRuns = results.listWorkspacesRuns.map((g: any) =>
      g.workspace === workspace ? { ...g, runs, hasMore: false } : g);
  }, { workspace, runs });
  await more.click();
  await expect(titles).toHaveCount(15);
  const limit = await page.evaluate(ws => (window as any).__qa.calls.filter((c: any) => c.method === 'listWorkspacesRuns').at(-1).params.limits[ws], workspace);
  expect(limit).toBeGreaterThan(12);
  await more.click();
  await expect(titles).toHaveCount(16);
  await expect(more).toHaveCount(0);
  const old = project.locator(".ws-run-row").filter({ has: page.getByText("会话 3", { exact: true }) });
  await old.hover();
  await old.getByRole('button', { name: '置顶此会话' }).click();
  await expect(titles.first()).toHaveText('会话 3');
  await activateMockRun(page);
  await project.getByRole('button', { name: '收起', exact: true }).click();
  await expect(titles).toHaveCount(6);
  await expect(project.locator('[aria-current="page"]')).toContainText('离线验收任务');
  await project.locator('.ws-group-toggle').click();
  await expect(titles).toHaveCount(0);
  await project.locator('.ws-group-toggle').click();
  await expect(titles).toHaveCount(6);
  await emitFrame(page, { type: 'background_runs', runningRunIds: ['run-6'] });
  await expect(project.locator('.ws-run-row').filter({ hasText: '后台运行' })).toContainText('会话 6');
  await expect(titles).toHaveCount(7);
  await more.click();
  await expect(titles).toHaveCount(12);
  await project.getByRole('button', { name: '收起', exact: true }).click();
  await expect(titles).toHaveCount(7);
});

const historyRuns = Array.from({ length: 16 }, (_, i) => ({
  runId: `r${i}`, goal: `存档 ${i}`, directory: `r${i}`, status: 'completed',
  updatedAt: new Date(Date.UTC(2026, 0, 25 - i)).toISOString(),
}));
const firstPage = { workspace: '/project/Dev', name: 'Dev', workspaceKey: 'first', runs: historyRuns.slice(0, 12), hasMore: true };

test('a late lifecycle refresh cannot overwrite newer /resume suggestions', async ({ page }) => {
  await mockBridge(page, { readyOverrides: { workspaceKey: 'first' } });
  await page.goto('/');
  await activateMockRun(page);
  await page.evaluate(() => {
    const w = window as any;
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === 'bridge_send' && args.message.method === 'listRecentRuns') {
        w.__TAURI_INTERNALS__.invoke = invoke;
        w.__qa.release = () => invoke(cmd, args);
        return;
      }
      return invoke(cmd, args);
    };
  });
  const complete = { type: 'event', workspaceKey: 'first', event: { type: 'runtime.complete', runId: 'background', data: {} } };
  await emitFrame(page, complete);
  await page.waitForFunction(() => Boolean((window as any).__qa.release));
  await emitFrame(page, { type: 'runs_updated', workspaceKey: 'first', recentRuns: [historyRuns[0]] });
  await page.evaluate(() => (window as any).__qa.release());
  await page.getByRole('textbox', { name: '输入消息', exact: true }).fill('/resume ');
  const suggestions = page.locator('#chat-suggestions .cmd-name');
  await expect(suggestions).toHaveText(['r0']);
  await emitFrame(page, complete);
  await expect(suggestions).toHaveText(['qa-original-run']);
});

test('failed project page and RPC rejection preserve rows and retry at the same depth', async ({ page }) => {
  await mockBridge(page, { rpcResults: { listWorkspacesRuns: [firstPage] } });
  await page.goto('/');
  const project = page.locator('.ws-group');
  const more = project.getByRole('button', { name: '显示更多' });
  const retry = project.getByRole('button', { name: '加载失败，重试' });
  const rows = project.locator('.ws-run');
  await more.click();
  await expect(rows).toHaveCount(10);
  await page.evaluate(group => {
    (window as any).__qa.rpcResults.listWorkspacesRuns = [{ ...group, workspace: '/alias', runs: [], hasMore: false, historyError: true }];
  }, firstPage);
  await more.click();
  await expect(retry).toBeVisible();
  await expect(rows).toHaveCount(10);
  await expect(project.locator('.ws-group-count')).toHaveText('12+');
  await page.evaluate(() => { (window as any).__qa.rejectMethod = 'listWorkspacesRuns'; });
  await retry.click();
  await expect(retry).toBeEnabled();
  await expect(rows).toHaveCount(10);
  await page.evaluate(group => {
    const qa = (window as any).__qa;
    qa.rejectMethod = null;
    qa.rpcResults.listWorkspacesRuns = [group];
  }, { ...firstPage, runs: historyRuns, hasMore: false });
  await retry.click();
  await expect(rows).toHaveCount(15);
  await expect(retry).toHaveCount(0);
  const limits = await page.evaluate(ws => (window as any).__qa.calls.filter((c: any) => c.method === 'listWorkspacesRuns').slice(-3).map((c: any) => c.params.limits[ws]), firstPage.workspace);
  expect(limits).toEqual([22, 22, 22]);
});

test('palette can continue searching beyond twelve runs without losing the query', async ({ page }) => {
  await mockBridge(page, { rpcResults: { listWorkspacesRuns: [firstPage] } });
  await page.goto('/');
  await expect(page.locator('.ws-group')).toBeVisible();
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog', { name: '命令面板' });
  await dialog.getByRole('button', { name: /跨工作区会话/ }).click();
  const field = dialog.getByRole('textbox');
  await field.fill('存档 14');
  await expect(dialog.getByRole('option')).toHaveCount(0);
  await page.evaluate(group => { (window as any).__qa.rpcResults.listWorkspacesRuns = [group]; },
    { ...firstPage, runs: historyRuns, hasMore: false });
  await dialog.getByRole('button', { name: '继续搜索更多会话' }).click();
  await expect(dialog.getByRole('option')).toContainText('存档 14');
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('存档 14');
  await expect(dialog.getByRole('button', { name: '继续搜索更多会话' })).toHaveCount(0);
});

test('host identity isolates current session and deletion despite same run id and conflicting paths', async ({ page }) => {
  const run = { ...historyRuns[0], runId: 'qa-original-run', goal: '离线验收任务' };
  const here = { ...firstPage, workspace: '/alias', runs: [run], hasMore: false };
  const other = { workspace: firstPage.workspace, workspaceKey: 'second', name: 'Other', runs: [{ ...run, goal: '同名会话' }] };
  await mockBridge(page, { readyOverrides: firstPage, rpcResults: { listWorkspacesRuns: [here, other] } });
  await page.goto('/');
  await expect(page.locator('.ws-group-head.current')).toContainText('Dev');
  await activateMockRun(page);
  const row = page.locator('.ws-run-row').filter({ hasText: '同名会话' });
  await emitFrame(page, { type: 'run_deleted', workspaceKey: 'second', runId: run.runId });
  await expect(page.locator('.ws-run-row.on')).toContainText('离线验收任务');
  await page.evaluate(() => { (window as any).__qa.rejectMethod = 'listWorkspacesRuns'; });
  await row.hover();
  await row.getByRole('button', { name: '删除此会话', exact: true }).click();
  await row.getByRole('button', { name: '确认删除此会话' }).click();
  await expect(row).toHaveCount(0);
  await expect(page.locator('.ws-run-row.on')).toContainText('离线验收任务');
  const params = await page.evaluate(() => (window as any).__qa.calls.find((c: any) => c.method === 'deleteRun').params);
  expect(params.workspaceKey).toBe('second');
});
