import type { Page } from '@playwright/test';
import { activateMockRun, emitFrame } from '../mockBridge';

/** Real runtime frames at the native IPC boundary; no product-side sample data. */
export async function activateTeamRun(page: Page) {
  await activateMockRun(page);
  const runId = 'qa-original-run';
  const minions = [
    { id: 'root', name: '验收领队', status: 'idle', parentId: null, initialInstructions: '组织工作台验收。' },
    { id: 'reviewer', name: '布局检查', status: 'idle', parentId: 'root', initialInstructions: '检查窗口布局与导航可达性。', writablePaths: ['src/layout.ts'] },
    { id: 'writer', name: '接口检查', status: 'idle', parentId: 'root', initialInstructions: '检查消息接口与状态更新。', writablePaths: ['src/transport.ts'] },
    { id: 'reporter', name: '结果汇总', status: 'idle', parentId: 'root', initialInstructions: '汇总回归结果。' },
  ];
  await emitFrame(page, { type: 'state', state: {
    runId, rootId: 'root', goal: '离线验收任务', status: 'stopped', minions,
  } });
  for (const { id, ...data } of minions) {
    await emitFrame(page, { type: 'event', event: { type: 'minion.spawn', runId, minionId: id, data } });
  }
  for (const [from, to, content] of [
    ['root', 'reviewer', '请检查导航与窗口边界'],
    ['reviewer', 'root', '导航检查已完成，宽窄窗口均可访问'],
    ['writer', 'user', '消息接口检查完成'],
  ]) {
    await emitFrame(page, { type: 'event', event: {
      type: 'mailbox.send', runId, minionId: from, data: { to, content },
    } });
  }
}
