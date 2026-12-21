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
