import { test, expect } from '@playwright/test';
import { mockBridge, activateMockRun, emitFrame } from './mockBridge';

for (const width of [820, 1600]) test(`team alternates members in compact completed groups and preserves search and boundaries at ${width}`, async ({page}, info) => {
  await page.setViewportSize({width,height:800});
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  await emitFrame(page, {type:'state', state:{runId:'qa-original-run',rootId:'root',goal:'离线验收任务',status:'stopped',minions:[{id:'root',name:'验收领队',status:'idle',parentId:null},{id:'alice',name:'甲成员',status:'idle',parentId:'root'},{id:'bob',name:'乙成员',status:'idle',parentId:'root'}]}});
  if (width === 820) {
    await expect(page.getByRole('button', { name: '历史会话与工作区', exact: true })).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.team-bar')).toBeVisible();
  }
  await page.locator('[data-room="team"]').click();
  let n=0;
  const event = async (type:string, minionId:string, data:any) => emitFrame(page,{type:'event',event:{type,runId:'qa-original-run',minionId,data}});
  const command = async (member:string, label:string, status='done') => {
    const data={name:'workspace.shell', toolCallId:`qa-${n++}`, arguments:JSON.stringify({command:`echo ${label}`})};
    await event('tool.start',member,data);
    if(status!=='running') await event(status==='error'?'tool.error':'tool.complete',member,{...data,result:'recorded output',exitCode:status==='error'?1:0,error:status==='error'?'QA明确失败':undefined});
  };
  for(let i=0;i<6;i++) await command(i%2?'bob':'alice',`aggregate-${i}`);
  const groups=page.locator('.process-group');
  await expect(groups).toHaveCount(1);
  const summary=groups.first().locator('.process-summary');
  await expect(summary).toContainText('6');
  await expect(summary).toContainText('甲成员'); await expect(summary).toContainText('乙成员');
  await expect(summary).toHaveAttribute('aria-expanded','false');
  expect((await summary.boundingBox())!.height).toBeLessThanOrEqual(88);
  console.log('GROUP COLLAPSED',width,await groups.first().boundingBox());
  await page.screenshot({path:info.outputPath(`team-collapsed-${width}.png`),fullPage:true});
  await summary.click(); await expect(groups.locator('.trace-card')).toHaveCount(6);
  console.log('GROUP EXPANDED',width,await groups.first().boundingBox());
  await page.screenshot({path:info.outputPath(`team-expanded-${width}.png`),fullPage:true});
  await expect(groups.locator('.trace-agent').filter({hasText:'甲成员'}).first()).toBeVisible();
  await page.keyboard.press('Control+f');
  const search=page.getByRole('searchbox',{name:'搜索聊天记录'});
  await search.fill('aggregate-');
  await expect(groups).toHaveCount(0); await expect(page.locator('.trace-card')).toHaveCount(6);
  await search.press('Escape'); await expect(groups).toHaveCount(1);
  await expect(summary).toHaveAttribute('aria-expanded','true');
  await summary.click();
  await event('mailbox.send','alice',{to:'bob',content:'QA普通消息边界'});
  await command('bob','after-message'); await command('alice','after-message-2');
  await event('user.message','alice',{content:'QA交付分隔边界'});
  await command('bob','after-delivery'); await command('alice','after-delivery-2');
  await command('bob','failed-command','error');
  await command('alice','after-error'); await command('bob','after-error-2');
  await command('alice','pending-command','running');
  await expect(groups).toHaveCount(4);
  await expect(page.locator('.chat-bubble').getByText('QA普通消息边界',{exact:true})).toBeVisible();
  await expect(page.locator('.chat-bubble').getByText('QA交付分隔边界',{exact:true})).toBeVisible();
  await expect(page.locator('.trace-card').filter({hasText:'failed-command'})).toBeVisible();
  const running=page.locator('.trace-card').filter({hasText:'pending-command'});
  await expect(running).toBeVisible(); expect((await running.boundingBox())!.height).toBeLessThanOrEqual(88);
  await page.screenshot({path:info.outputPath(`team-boundaries-${width}.png`),fullPage:true});
});

test('a nonzero command exit remains visible outside the completed group without becoming a tool error', async ({ page }) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  await page.keyboard.press('Alt+3');
  for (const [index, exitCode] of [0, 0, 2, 0, 0].entries()) {
    const data = {
      name: 'workspace.shell', toolCallId: `qa-${index}`, arguments: JSON.stringify({ command: `check-${index}` }),
      resultPreview: '命令输出', exitCode,
    };
    await emitFrame(page, { type: 'event', event: { type: 'tool.complete', runId: 'qa-original-run', minionId: 'root', data } });
  }
  await expect(page.locator('.process-group')).toHaveCount(2);
  await expect(page.locator('.trace-card.is-error')).toHaveCount(0);
  const command = page.locator('.trace-card.is-nonzero');
  await expect(command.locator('.trace-head')).toContainText('exit 2');
  await command.locator('.trace-head').click();
  await expect(command).toContainText('命令输出');

  const model = (type: string, data: object) => emitFrame(page, { type: 'event', event: {
    type, runId: 'qa-original-run', minionId: 'root', data,
  } });
  const phase = page.locator('.trace-card.is-think.is-running .trace-head');
  await model('model.start', { requestId: 'compact', purpose: 'compact' });
  await expect(phase).toContainText('压缩上下文');
  await expect(phase.locator('.trace-preview')).toBeEmpty();
  await model('model.complete', { requestId: 'compact', purpose: 'compact' });
  const requestId = 'qa-request';
  await model('model.start', { requestId });
  await expect(phase).toContainText('请求模型');
  for (const [kind, label] of [['text', '生成文本'], ['tool', '准备调用工具']]) {
    await model('model.delta', { requestId, kind, delta: 'QA' });
    await expect(phase).toContainText(label);
    await expect(phase).not.toContainText('思考');
  }
  await model('model.delta', { requestId, kind: 'thinking', delta: 'QA思考正文' });
  await expect(phase).toBeEnabled();
  await expect(phase.locator('.trace-preview')).toHaveText('QA思考正文');
});
