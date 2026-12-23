import { test, expect } from '@playwright/test';
import { mockBridge, activateMockRun, emitFrame } from './mockBridge';

test('attention jump loads the old page, confirms visibility, and returns to the prior position', async ({ page }) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  await emitFrame(page, {type:'state',state:{runId:'qa-original-run',rootId:'root',goal:'离线验收任务',status:'stopped',minions:[
    {id:'root',name:'验收领队',status:'idle',parentId:null},
    {id:'alice',name:'成员甲',status:'failed',parentId:'root'},
    {id:'bob',name:'成员乙',status:'idle',parentId:'root'},
  ]}});
  await page.getByTitle('团队群聊',{exact:true}).click();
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
