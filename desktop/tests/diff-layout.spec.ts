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
  test(`inline and drawer diffs keep one visual row per source line (${appearance}, ${width}px)`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 800 });
    await mockBridge(page);
    await page.goto('/');
    if (appearance === 'light') {
      await page.getByRole('button', { name: '偏好与提示音' }).click();
      await page.getByRole('radio', { name: '浅色', exact: true }).click();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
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
    const work = page.locator('#work');
    const code = work.locator('.sheet .diff-viewer-pre');
    await checkDiff(code);
    await code.evaluate(el => { el.scrollLeft = 100; });
    await work.getByRole('button', { name: '专注阅读' }).click();
    await expect(work.getByRole('button', { name: '还原侧栏' })).toBeVisible();
    const list = work.locator('.file-browser');
    await expect(list.getByTitle(path)).toHaveAttribute('aria-current', 'true');
    if (width === 1600) {
      const files = (await list.boundingBox())!;
      const diff = (await code.boundingBox())!;
      expect(files.x + files.width).toBeLessThanOrEqual(diff.x + 1);
    }
    await page.screenshot({ path: info.outputPath(`reading-diff-${width}.png`) });
    await work.getByRole('button', { name: '收起文件列表' }).click();
    await expect(list).toBeHidden();
    await work.getByRole('button', { name: '还原侧栏' }).click();
    expect(await code.evaluate(el => el.scrollLeft)).toBe(100);
    await work.getByRole('button', { name: '展开文件列表' }).click();
    await expect(list).toBeVisible();

    await page.evaluate(file => { (window as any).__qa.rpcResults.readWorkspaceFile = file; }, {
      path, mime: 'text/plain', content: Array.from({ length: 90 }, (_, i) => `export const actor${i} = { actorId: '${i}' };`).join('\n'),
    });
    await work.getByRole('button', { name: '预览文件', exact: true }).click();
    const source = work.locator('.source-preview pre');
    await expect(source).toContainText('actor89');
    await source.evaluate(el => { el.scrollTop = 350; });
    await work.getByRole('button', { name: '专注阅读' }).click();
    await expect(work.getByRole('combobox', { name: '选择预览文件' })).toHaveValue(path);
    expect(await source.evaluate(el => el.scrollTop)).toBe(350);
    await page.screenshot({ path: info.outputPath(`reading-preview-${width}.png`) });
    await page.keyboard.press('Escape');
    await expect(work.getByRole('button', { name: '专注阅读' })).toBeFocused();
    expect(await source.evaluate(el => el.scrollTop)).toBe(350);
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
