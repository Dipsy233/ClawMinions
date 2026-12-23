import { expect, test, type Locator } from '@playwright/test';
import { activateMockRun, emitFrame, mockBridge } from './mockBridge';

const before = '  actorId: number,';
const after = '  actorId: string,';
const longLine = `  // ${'a long comment with spaces '.repeat(10)}end`;

async function checkDiff(pre: Locator) {
  const added = pre.locator('.diff-row.is-add').first();
  await expect(added.locator('.diff-word-add .token')).toHaveText('string');
  await expect(added.locator('.diff-ln-new')).toHaveText('10');
  await expect(pre.locator('.is-del .diff-ln-old')).toHaveText('10');
  expect(await pre.locator('.diff-code').allTextContents()).toEqual([before, after, longLine]);

  // Text alone passes even if Prism's nested spans stack vertically inside the drawer.
  const layout = await pre.evaluate(el => {
    const rows = [...el.querySelectorAll<HTMLElement>('.diff-row:not(.is-hunk)')];
    const tokens = [...el.querySelectorAll<HTMLElement>('.is-add .diff-code span')];
    const lineHeight = parseFloat(getComputedStyle(el).lineHeight);
    el.scrollLeft = el.scrollWidth;
    return {
      inline: tokens.every(token => getComputedStyle(token).display === 'inline'),
      oneLine: rows.every(row => row.clientHeight <= Math.ceil(lineHeight) + 1),
      scrollable: el.scrollLeft > 0 && rows.every(row => row.clientWidth >= el.scrollWidth - 1),
      contained: el.parentElement!.scrollWidth <= el.parentElement!.clientWidth,
    };
  });
  expect(layout).toEqual({ inline: true, oneLine: true, scrollable: true, contained: true });
}

for (const [appearance, width] of [['light', 820], ['dark', 1600]] as const) {
  test(`inline and drawer diffs keep one visual row per source line (${appearance}, ${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await mockBridge(page);
    await page.goto('/');
    if (appearance === 'light') {
      await page.getByRole('button', { name: '切换配色主题' }).click();
      await page.getByRole('menuitemradio', { name: '浅色', exact: true }).click();
    }
    await expect(page.locator('html')).toHaveAttribute('data-appearance', appearance);
    await activateMockRun(page);
    await page.keyboard.press('Alt+3'); // Root member's tool activity
    const path = 'src/actor.ts';
    await page.evaluate(diff => { (window as any).__qa.rpcResults.getFileDiff = diff; }, {
      path, op: 'M', isDiff: true, lines: ['@@ -10,1 +10,2 @@', `-${before}`, `+${after}`, `+${longLine}`],
    });
    const data = {
      name: 'workspace.edit', toolCallId: 'edit-qa', artifactPath: path,
      arguments: JSON.stringify({ path, startLine: 10, oldText: before, newText: `${after}\n${longLine}` }),
    };
    for (const type of ['tool.start', 'tool.complete']) {
      await emitFrame(page, { type: 'event', event: { type, runId: 'qa-original-run', minionId: 'root', data } });
    }
    await page.locator('.trace-head').click();
    await checkDiff(page.locator('.trace-inline-diff .diff-viewer-pre'));
    await page.locator('.trace-title .trace-diff-chip').click();
    await checkDiff(page.locator('.sheet .diff-viewer-pre'));
  });
}

test('expanding one operation stays inline; only the workspace action shows other authors and Git changes', async ({ page }) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  const runId = 'qa-original-run';
  const path = 'src/shared.ts';
  await emitFrame(page, { type: 'state', state: {
    runId, rootId: 'root', status: 'stopped', touchedByMinion: { bob: [path] },
    minions: [
      { id: 'root', name: '验收领队', status: 'idle', parentId: null },
      { id: 'bob', name: '成员乙', status: 'idle', parentId: 'root' },
    ],
  } });
  await page.keyboard.press('Alt+3');
  await page.evaluate(diff => { (window as any).__qa.rpcResults.getFileDiff = diff; }, {
    path, op: 'M', isDiff: true, lines: ['@@ -1 +1 @@', '-old', '+工作区已有修改'],
  });
  const content = Array.from({ length: 32 }, (_, i) => `line${i}`).join('\n');
  await emitFrame(page, { type: 'event', event: { type: 'tool.complete', runId, minionId: 'root', data: {
    name: 'workspace.write', toolCallId: 'qa-write', artifactPath: path, arguments: JSON.stringify({ path, content }),
  } } });
  await page.locator('.trace-head').click();
  const preview = page.locator('.trace-inline-diff');
  await expect(preview).not.toContainText('line31');
  await preview.getByRole('button', { name: /展开剩余.*行预览/ }).click();
  await expect(preview).toContainText('line31');
  await expect(page.locator('.sheet .diff-viewer')).toHaveCount(0);
  await page.locator('.trace-diff-chip').click();
  await expect(page.locator('.diff-file-toolbar')).toContainText('操作记录：领队、成员乙');
  const workspace = page.locator('.sheet .diff-viewer');
  await expect(workspace).toContainText('工作区已有修改');
  await expect(workspace).not.toContainText('line31');
});

test('failed edits are proposals; opening an unlisted path does not substitute the first touched file', async ({ page }) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  const runId = 'qa-original-run';
  const path = 'src/not-written.ts';
  await emitFrame(page, { type: 'state', state: {
    runId, rootId: 'root', status: 'stopped', touchedByMinion: { root: ['another.ts'] },
    minions: [{ id: 'root', name: '验收领队', status: 'idle', parentId: null }],
  } });
  await page.keyboard.press('Alt+3');
  await page.evaluate(diff => { (window as any).__qa.rpcResults.getFileDiff = diff; }, {
    path, op: 'M', isDiff: false, lines: ['原文件内容'], truncated: true,
  });
  const data = {
    name: 'workspace.edit', toolCallId: 'qa-rejected', error: 'QA写入失败',
    arguments: JSON.stringify({ path, oldText: 'old', newText: 'new' }),
  };
  for (const type of ['tool.start', 'tool.error']) {
    await emitFrame(page, { type: 'event', event: { type, runId, minionId: 'root', data } });
  }
  await page.locator('.trace-head').click();
  await expect(page.locator('.trace-inline-diff')).toContainText('拟议修改 · 操作失败');
  await page.locator('.trace-diff-chip').click();
  await expect(page.locator('.diff-file-toolbar')).toContainText(path);
  await expect(page.locator('.diff-file-toolbar')).not.toContainText('操作记录');
  await expect(page.locator('.file-tree')).toContainText('another.ts');
  await expect(page.locator('.sheet .diff-viewer')).toContainText('原文件内容');
  await expect(page.getByRole('button', { name: /加载剩余 Hunk/ })).toHaveCount(0);
});
