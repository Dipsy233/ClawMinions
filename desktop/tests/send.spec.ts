import {test,expect} from '@playwright/test';
import {mockBridge,emitFrame} from './mockBridge';

test('successful send trace with mailbox evidence is omitted while unmatched and failed sends remain',async({page})=>{
  await mockBridge(page); await page.goto('/'); await expect(page.locator('body')).toContainText('离线验收任务');
  await emitFrame(page,{type:'state',state:{runId:'qa-original-run',rootId:'root',goal:'离线验收任务',status:'stopped',minions:[{id:'root',name:'领队甲',status:'idle',parentId:null},{id:'bob',name:'成员乙',status:'idle',parentId:'root'}]}});
  await page.getByTitle('团队群聊',{exact:true}).click();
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
