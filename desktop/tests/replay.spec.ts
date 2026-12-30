import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
const events=JSON.parse(readFileSync(new URL('./fixtures/real-interleaved.json',import.meta.url),'utf8'));
import {mockBridge,activateMockRun,emitFrame} from './mockBridge';

// Sanitized 180-event contiguous slice from local real run 2026-12-16T13-15-55-605Z-53a791.
// Preserve ordering, event types, member/call identities and tool names; replace prose/arguments/results.
test('real interleaved tools model completion and member lifecycle replay stays grouped',async({page},info)=>{
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  await emitFrame(page,{type:'state',state:{runId:'qa-original-run',rootId:'minion-0',goal:'离线验收任务',status:'stopped',minions:Array.from({length:7},(_,i)=>({id:`minion-${i}`,name:`回放成员${i}`,parentId:i?'minion-0':null,status:'idle'}))}});
  await page.locator('[data-room="team"]').click();
  await page.evaluate(events=>events.forEach(event=>(window as any).__qa.frame({type:'event',event})),events);
  const groups=page.locator('.process-group');
  await expect.poll(()=>groups.count()).toBeGreaterThan(0);
  const metrics=await page.locator('.feed-entry:has(>.process-group),.feed-entry:has(>.trace-row)').evaluateAll(nodes=>nodes.map(node=>({intrinsic:getComputedStyle(node).containIntrinsicSize,margin:getComputedStyle(node).marginTop,height:node.getBoundingClientRect().height})));
  console.log('REAL REPLAY',JSON.stringify({events:events.length,groups:await groups.count(),metrics}));
  expect(metrics.length).toBeGreaterThan(0);
  expect(metrics.every(m=>m.intrinsic.startsWith('auto ') && parseFloat(m.intrinsic.slice(5)) <= 36)).toBe(true);
  await expect(groups.first().locator('.process-summary')).toHaveAttribute('aria-expanded','false');
  await page.screenshot({path:info.outputPath('real-replay-collapsed.png'),fullPage:true});
  await groups.first().locator('.process-summary').click();
  await expect(groups.first().locator('.trace-card').first()).toBeVisible();
  await page.screenshot({path:info.outputPath('real-replay-expanded.png'),fullPage:true});
});
