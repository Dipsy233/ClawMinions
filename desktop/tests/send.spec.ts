import {test,expect} from '@playwright/test';
import {mockBridge,activateMockRun,emitFrame,calls} from './mockBridge';

test('inbox locks the live recipient when new messages arrive',async({page})=>{
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  const state={runId:'qa-original-run',rootId:'root',goal:'离线验收任务',status:'stopped',minions:[
    {id:'root',name:'领队甲',status:'idle',parentId:null},
    {id:'alice',name:'成员甲',status:'idle',parentId:'root'},
    {id:'bob',name:'成员乙',status:'idle',parentId:'root'},
  ]};
  await emitFrame(page,{type:'state',state});
  await expect(page.locator('body')).toContainText('成员乙');
  const direct=async(minionId:string,content:string)=>emitFrame(page,{type:'event',event:{type:'mailbox.send',runId:'qa-original-run',minionId,data:{to:'user',content}}});
  await direct('alice','Alice 的第一条消息');
  await expect(page.locator('body')).toContainText('Alice 的第一条消息');
  const input=page.getByRole('textbox',{name:'输入消息',exact:true});
  await input.fill('回复 Alice 的草稿');
  await direct('bob','Bob 的新消息');
  await expect(page.locator('.composer-recipient')).toHaveAccessibleName('发给 成员甲');
  await expect(page.locator('.composer-recipient .id-chip-label')).toHaveText('@成员甲');
  await page.locator('#reply').getByRole('button',{name:'发送',exact:true}).click();
  await expect.poll(async()=>(await calls(page)).some(c=>c.method==='continueRun')).toBe(true);
  expect((await calls(page)).find(c=>c.method==='continueRun')?.params.targetId).toBe('alice');
});

test('a retired locked recipient requires an explicit new selection',async({page})=>{
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  const state={runId:'qa-original-run',rootId:'root',goal:'离线验收任务',status:'stopped',minions:[
    {id:'root',name:'领队甲',status:'idle',parentId:null},
    {id:'alice',name:'成员甲',status:'idle',parentId:'root'},
    {id:'bob',name:'成员乙',status:'idle',parentId:'root'},
  ]};
  await emitFrame(page,{type:'state',state});
  await emitFrame(page,{type:'event',event:{type:'mailbox.send',runId:'qa-original-run',minionId:'alice',data:{to:'user',content:'Alice 发来消息'}}});
  await expect(page.locator('body')).toContainText('Alice 发来消息');
  const input=page.getByRole('textbox',{name:'输入消息',exact:true});
  await input.fill('发给 Alice 的草稿');
  await emitFrame(page,{type:'state',state:{...state,minions:state.minions.map(member=>member.id==='alice'?{...member,status:'retired'}:member)}});
  await expect(page.locator('.composer-recipient')).toContainText('成员已离开，请重选');
  await expect(page.locator('#reply').getByRole('button',{name:'发送',exact:true})).toBeDisabled();
  await page.locator('.composer-recipient').click();
  await page.getByRole('option').filter({hasText:'成员乙'}).click();
  await expect(page.locator('.composer-recipient')).toHaveAccessibleName('发给 成员乙');
  await expect(page.locator('.composer-recipient .id-chip-label')).toHaveText('@成员乙');
  await expect(page.locator('#reply').getByRole('button',{name:'发送',exact:true})).toBeEnabled();
});

test('successful send trace with mailbox evidence is omitted while unmatched and failed sends remain',async({page})=>{
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  await emitFrame(page,{type:'state',state:{runId:'qa-original-run',rootId:'root',goal:'离线验收任务',status:'stopped',minions:[{id:'root',name:'领队甲',status:'idle',parentId:null},{id:'bob',name:'成员乙',status:'idle',parentId:'root'}]}});
  await page.locator('[data-room="team"]').click();
  const event=async(type:string,data:any)=>emitFrame(page,{type:'event',event:{type,runId:'qa-original-run',minionId:'root',data}});
  const send={name:'send',toolCallId:'sent',arguments:JSON.stringify({to:'bob',content:'真实消息正文验收'}),target:'bob'};
  // Real run ordering: tool.start -> mailbox.send -> tool.complete (user target additionally emits user.message).
  await event('tool.start',send);
  await event('mailbox.send',{to:'bob',content:'真实消息正文验收',messageId:'qa-sent'});
  await event('tool.complete',{...send,resultPreview:'{"queued":true}'});
  await expect(page.locator('.chat-bubble').getByText('真实消息正文验收',{exact:true})).toBeVisible();
  await expect(page.locator('[data-entry] .trace-card')).toHaveCount(0);
  await page.keyboard.press('Control+f');
  const search=page.getByRole('searchbox',{name:'搜索聊天记录'});
  await search.fill('真实消息正文验收');
  await expect(page.locator('[data-entry] .trace-card')).toHaveCount(0);
  await expect(page.locator('.chat-bubble').getByText('真实消息正文验收',{exact:true})).toBeVisible();
  await search.press('Escape');
  const unmatched={name:'org.send',toolCallId:'unmatched',arguments:JSON.stringify({to:'bob',content:'没有对应消息证据'}),target:'bob'};
  await event('tool.start',unmatched); await event('tool.complete',unmatched);
  await expect(page.locator('[data-entry] .trace-card')).toHaveCount(1);
  const failed={name:'send',toolCallId:'failed',arguments:JSON.stringify({to:'bob',content:'失败消息'}),target:'bob'};
  await event('tool.start',failed); await event('tool.error',{...failed,error:'QA发送失败'});
  await expect(page.locator('[data-entry] .trace-card')).toHaveCount(2);
  await expect(page.locator('[data-entry] .trace-card').filter({hasText:'QA发送失败'})).toHaveCount(0); // output remains collapsed
  await page.locator('[data-entry] .trace-card').last().locator('.trace-head').click();
  await expect(page.locator('[data-entry] .trace-card').last()).toContainText('QA发送失败');
});

test('non-asker rooms guide to the inbox; answer drafts follow the exact pending question, not the room', async ({ page }) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  const state = {
    runId: 'qa-original-run', rootId: 'root', status: 'waiting', askingActor: 'alice', askingActors: ['alice'],
    question: '确认第一项', minions: [
      { id: 'root', name: '验收领队', status: 'idle', parentId: null },
      { id: 'alice', name: '成员甲', status: 'waiting', parentId: 'root' },
    ],
  };
  await emitFrame(page, { type: 'state', state });
  const answer = page.getByRole('textbox', { name: '回复 成员甲' });
  await answer.fill('第一项回复');
  await page.keyboard.press('Alt+3');
  await expect(answer).toHaveCount(0);
  await page.getByRole('button', { name: /前往回答/ }).click();
  await expect(page.locator('[data-room="dm"]')).toHaveAttribute('aria-current', 'page');
  await expect(answer).toHaveValue('第一项回复');
  await page.locator('[data-room="member:alice"]').click();
  await expect(answer).toHaveValue('第一项回复');
  await emitFrame(page, { type: 'state', state: { ...state, question: '确认第二项' } });
  await expect(answer).toHaveValue('');
  expect((await calls(page)).some(call => call.method === 'replyQuestion')).toBe(false);
});

test('a pending answer cannot be sent to a changed question before the next paint', async ({ page }) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  const state = {
    runId: 'qa-original-run', rootId: 'root', status: 'waiting', askingActor: 'root', question: '确认第一项',
    minions: [{ id: 'root', name: '验收领队', status: 'waiting', parentId: null }],
  };
  await emitFrame(page, { type: 'state', state });
  const input = page.getByRole('textbox', { name: '回复 领队' });
  await input.fill('只同意第一项');
  await page.locator('.answer-send').evaluate((button, next) => {
    // The bridge mutates the view immediately; the displayed composer still belongs to the old question.
    (window as any).__qa.frame({ type: 'state', state: next });
    (button as HTMLButtonElement).click();
  }, { ...state, question: '确认第二项' });
  await expect(input).toHaveValue('');
  expect((await calls(page)).filter(c => c.method === 'replyQuestion')).toHaveLength(0);
  await input.fill('第二项稍后');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  expect((await calls(page)).find(c => c.method === 'replyQuestion')?.params).toMatchObject({
    answer: '第二项稍后', expectedQuestion: { text: '确认第二项' },
  });
});

test('obsolete wording preferences do not affect quote author identity or reply target', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('clawminions.desktop.preferences.v1', JSON.stringify({ wordStyle: 'ship' })));
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  const runId = 'qa-original-run';
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  for (const [sender, to, handle, label, content] of [
    ['root', 'user', '验收领队', '领队', '首条报告'], ['user', 'root', 'user', '你', '我的备注'],
  ] as const) {
    await emitFrame(page, { type: 'event', event: {
      type: 'mailbox.send', runId, minionId: sender, data: { to, content },
    } });
    const bubble = page.locator('.chat-msg').filter({ hasText: content });
    await bubble.hover();
    await bubble.getByRole('button', { name: /引用回复/ }).click();
    await expect(page.locator('.composer-reply-bar')).toContainText(label);
    await input.fill('继续');
    await input.press('Enter');
    await expect(input).toHaveValue('');
    const sent = (await calls(page)).filter(c => c.method === 'continueRun').at(-1)!;
    expect(sent.params.targetId).toBe('root');
    expect(sent.params.followUp).toMatch(new RegExp(`^> \\[@${handle} #\\d+\\]: ${content}\\n\\n继续$`));
    await emitFrame(page, { type: 'event', event: {
      type: 'mailbox.send', runId, minionId: 'user', data: { to: 'root', content: sent.params.followUp },
    } });
    await expect(page.locator('.chat-reply-quote').filter({ hasText: content })).toContainText(label);
  }
});
