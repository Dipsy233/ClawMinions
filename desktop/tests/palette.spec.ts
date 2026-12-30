import { expect, test } from '@playwright/test';
import { activateMockRun, emitFrame, mockBridge } from './mockBridge';
import { activateTeamRun } from './helpers/liveWorkbench';

test('palette keeps the keyboard choice visible, respects IME and restores focus after changing scope', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await mockBridge(page);
  await page.goto('/');
  await activateTeamRun(page);
  await expect(page.locator('#chat')).toBeVisible();
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog', { name: '命令面板' });
  const field = dialog.getByRole('textbox');
  const selected = dialog.getByRole('option', { selected: true });
  await expect(field).toBeFocused();
  await field.press('ArrowUp');
  await expect(selected).toContainText('/help');
  await expect(selected).toBeInViewport({ ratio: 0.95 });
  await expect(field).toHaveAttribute('aria-activedescendant', (await selected.getAttribute('id'))!);
  expect(await selected.evaluate(el => getComputedStyle(el, '::before').animationName)).toBe('none');
  await field.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(dialog).toBeVisible();
  await field.fill('@');
  await expect(dialog.getByRole('button', { name: /成员房间/ })).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', { name: /命令/ }).click();
  await expect(field).toBeFocused();
  await expect(selected).toContainText('/model');
  await field.fill('#missing-file');
  await expect(dialog).toContainText('没有匹配的变更文件');
  await expect(field).not.toHaveAttribute('aria-activedescendant');
});

test('unified search switches rooms and passes a query into the current chat', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await activateTeamRun(page);
  const dialog = page.getByRole('dialog', { name: '命令面板' });
  const field = dialog.getByRole('textbox');
  const chat = page.locator('#chat');
  await expect(chat).toBeVisible();
  await page.keyboard.press('Control+k');
  await field.fill('@布局检查');
  await field.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('@布局检查');
  await field.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(chat).toHaveAttribute('aria-label', '布局检查');
  await page.locator('[data-room="team"]').click();
  await page.keyboard.press('Control+k');
  await expect(field).toHaveValue('');
  await field.fill('导航');
  await dialog.getByRole('button', { name: /聊天记录/ }).click();
  await expect(dialog).toHaveCount(0);
  const search = page.getByRole('searchbox', { name: '搜索聊天记录' });
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('导航');
  await expect(chat.locator('[data-entry][aria-current]')).toHaveCount(1);
  await search.press('Escape');
  await expect(search).toHaveCount(0);
});

test('session search finds a historical run by workspace or run ID and opens it', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await expect(page.locator('.session-rail .ws-run')).toBeVisible();
  await page.keyboard.press('Control+Shift+f');
  const dialog = page.getByRole('dialog', { name: '搜索工作区会话' });
  const field = dialog.getByRole('textbox');
  await field.fill('missing project');
  await expect(dialog).toContainText('没有匹配的会话');
  await field.fill('QA-WORKSPACE');
  await expect(dialog.getByRole('option')).toContainText('离线验收任务');
  await field.fill('qa-original-run');
  await field.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('banner')).toContainText('离线验收任务');
  await expect(page.locator('.session-rail .ws-run')).toHaveAttribute('aria-current', 'page');
});

test('selecting another file while loading a diff page releases the pager and ignores the old response', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await activateMockRun(page);
  await emitFrame(page, { type: 'git_updated', gitFiles: ['one.ts', 'two.ts'].map(path => ({ path, op: 'M' })) });
  await page.evaluate(() => {
    const w = window as any;
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd !== 'bridge_send' || args.message.method !== 'getFileDiff') return invoke(cmd, args);
      const { id, params: { path, offset } } = args.message;
      const reply = () => w.__qa.frame({ type: 'response', id, ok: true, result: {
        path, op: 'M', isDiff: true, lines: [`+${path} part ${offset ?? 0}`], truncated: !offset, nextOffset: offset ? undefined : 1,
      } });
      if (offset && path === 'one.ts') w.__qa.release = reply;
      else reply();
    };
  });
  const open = async (path: string) => {
    await page.keyboard.press('Control+k');
    const field = page.getByRole('textbox', { name: '命令面板' });
    await field.fill(`#${path}`);
    await field.press('Enter');
    await expect(page.locator('#work')).toContainText(`${path} part 0`);
  };
  const more = page.getByRole('button', { name: /加载剩余/ });
  await open('one.ts');
  await more.click();
  await expect(page.getByRole('button', { name: '正在加载…' })).toBeDisabled();
  await open('two.ts');
  await more.click();
  await expect(page.locator('#work')).toContainText('two.ts part 1');
  await page.evaluate(() => (window as any).__qa.release());
  await expect(page.locator('#work')).not.toContainText('one.ts part 1');
});

test('a delayed Git refresh cannot overwrite a newer bridge push', async ({ page }) => {
  await mockBridge(page);
  await page.goto('/');
  await page.getByRole('button', { name: '历史会话与工作区', exact: true }).waitFor();
  await page.evaluate(() => {
    const w = window as any;
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd !== 'bridge_send' || args.message.method !== 'listGitChangedFiles') return invoke(cmd, args);
      w.__qa.release = () => w.__qa.frame({ type: 'response', id: args.message.id, ok: true, result: [{ path: 'stale.ts', op: 'M' }] });
    };
  });
  await activateMockRun(page);
  await page.waitForFunction(() => Boolean((window as any).__qa.release));
  await emitFrame(page, { type: 'git_updated', gitFiles: [{ path: 'latest.ts', op: 'M' }] });
  await page.evaluate(() => (window as any).__qa.release());
  await page.keyboard.press('Control+k');
  await page.getByRole('textbox', { name: '命令面板' }).fill('#');
  await expect(page.getByRole('option')).toHaveText([/latest\.ts/]);
});
