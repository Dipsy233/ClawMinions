import { expect, test, type Locator, type Page } from '@playwright/test';
import { activateMockRun, calls, emitFrame, mockBridge } from './mockBridge';

const runId = 'qa-original-run';
const imagePath = 'C:/qa-workspace/test.png';
const filePath = 'C:/qa-workspace/docs/demo.md';
const id = `${'a'.repeat(64)}.png`;
const image = { kind: 'staged', id, uri: `attachment://${id}`, name: 'test.png', mime: 'image/png', bytes: 42 };
const fileLine = '文件：docs/demo.md';
const sends = async (page: Page) => (await calls(page)).filter(c => ['startGoal', 'continueRun', 'sendFromUser'].includes(c.method));

async function openComposer(page: Page) {
  await mockBridge(page, { rpcResults: {
    'attachment.stagePath': image,
    'attachment.stageFile': { path: 'docs/demo.md', name: 'demo.md', bytes: 123 },
  } });
  await page.goto('/');
  await activateMockRun(page);
  await emitFrame(page, { type: 'state', state: {
    runId, rootId: 'root', goal: '离线验收任务', status: 'stopped', minions: [
      { id: 'root', name: '验收领队', status: 'idle', parentId: null },
      { id: 'alice', name: '成员甲', status: 'idle', parentId: 'root' },
    ],
  } });
  await expect(page.locator('[data-room="team"]')).toBeVisible();
  const shell = page.locator('#reply .inbar.message-composer');
  const line = shell.locator('.composer-line');
  return {
    shell, input: line.getByRole('textbox', { name: '输入消息', exact: true }),
    picker: line.locator('.composer-recipient'), more: line.getByRole('button', { name: '更多操作', exact: true }),
    send: line.getByRole('button', { name: '发送', exact: true }),
  };
}

test('one-line editor grows to half the window, scrolls internally and shrinks for a narrow-window send', async ({ page }) => {
  const { shell, input, picker, more, send } = await openComposer(page);
  await expect(input).toHaveAttribute('rows', '1');
  await expect(shell.locator('.composer-target-lock, .composer-hint')).toHaveCount(0);
  await expect(picker).toHaveAccessibleName('发给 领队');
  await expect(more).toBeVisible();
  await expect(send).toBeDisabled();
  const lineHeight = await input.evaluate(el => parseFloat(getComputedStyle(el).lineHeight));
  const height = () => input.evaluate(el => el.clientHeight);
  await expect.poll(async () => Math.abs(await height() - lineHeight)).toBeLessThanOrEqual(1);
  const boxes = await Promise.all([picker, input, more, send].map(el => el.boundingBox()));
  for (const [index, box] of boxes.entries()) {
    expect(Math.abs(box!.y + box!.height / 2 - boxes[0]!.y - boxes[0]!.height / 2)).toBeLessThan(2);
    if (index) expect(box!.x).toBeGreaterThanOrEqual(boxes[index - 1]!.x + boxes[index - 1]!.width);
  }
  await input.fill('第一行\n第二行\n第三行');
  await expect.poll(height).toBeGreaterThan(lineHeight * 2);
  await input.fill('长文核对\n'.repeat(80));
  const halfWindowGap = () => shell.evaluate(el => Math.abs(innerHeight / 2 - el.getBoundingClientRect().height));
  await expect.poll(halfWindowGap).toBeLessThanOrEqual(1);
  await input.press('Control+Home');
  await input.press('Control+End');
  await expect.poll(() => input.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.setViewportSize({ width: 820, height: 560 });
  await expect.poll(halfWindowGap).toBeLessThanOrEqual(1);
  await expect(send).toBeInViewport({ ratio: 1 });
  await input.fill('短稿');
  await expect.poll(async () => Math.abs(await height() - lineHeight)).toBeLessThanOrEqual(1);
  await emitFrame(page, { type: 'event', event: { type: 'runtime.start', runId, minionId: 'root', data: {} } });
  const stop = shell.getByRole('button', { name: '停止', exact: true });
  for (const control of [more, stop, send]) {
    await expect(control.locator('svg')).toBeVisible();
    await expect(control).toHaveText('');
    await expect(control).toBeInViewport({ ratio: 1 });
  }
  await send.click();
  await expect(input).toHaveValue('');
  expect(await sends(page)).toMatchObject([{ method: 'sendFromUser', params: { runId, targetId: 'root', content: '短稿' } }]);
});

test('more actions, commands and the @ recipient picker preserve the draft and Escape restores editing', async ({ page }) => {
  const { shell, input, picker, more } = await openComposer(page);
  const actions = shell.locator('.composer-actions');
  await input.fill('尚未发送的草稿');
  await more.click();
  await expect(actions.getByRole('button', { name: '添加图片附件', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(actions).toBeHidden();
  await expect(input).toBeFocused();
  await more.click();
  await actions.getByRole('button', { name: '命令', exact: true }).click();
  await expect(shell.getByRole('listbox', { name: '斜杠命令候选' })).toBeVisible();
  await expect(actions).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('尚未发送的草稿');
  await picker.click();
  await shell.getByRole('option').filter({ hasText: '成员甲' }).click();
  await expect(picker).toHaveAccessibleName('发给 成员甲');
  await expect(input).toHaveValue('尚未发送的草稿');
  expect(await sends(page)).toHaveLength(0);
});

// Tauri reports physical pixels for the entire webview. Only retry enter (the listener
// loads asynchronously), never drop: a duplicate delivery must fail the RPC counts.
async function nativeDrop(shell: Locator, paths: string[], hint: string, outside = false) {
  const position = await shell.evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x: Math.round((x + width / 2) * devicePixelRatio), y: Math.round((y + height / 2) * devicePixelRatio) };
  });
  const emit = (event: string) => shell.page().evaluate(({ event, paths, position }) => {
    (window as any).__qa.emit(event, { paths, position });
  }, { event, paths, position });
  await expect.poll(async () => {
    await emit('tauri://drag-enter');
    return shell.evaluate(el => el.classList.contains('is-dragover'));
  }).toBe(true);
  const overlay = shell.locator('.composer-drop-hint');
  await expect(overlay).toHaveText(hint);
  await expect(overlay).toBeVisible();
  if (outside) position.y = 0;
  await emit('tauri://drag-drop');
  await expect(shell).not.toHaveClass(/is-dragover/);
  await expect(overlay).toBeHidden();
}

// Hold just this file RPC, then let mockBridge deliver its normal response.
async function pauseStaging(page: Page, method: string, trigger: () => Promise<void>) {
  await page.evaluate(method => {
    const { __TAURI_INTERNALS__: bridge, __qa: qa } = window as any;
    const invoke = bridge.invoke;
    bridge.invoke = async (cmd: string, args: any) => {
      if (cmd === 'bridge_send' && args.message.method === method) {
        bridge.invoke = invoke;
        await new Promise<void>(resume => { qa.releaseFile = resume; });
      }
      return invoke(cmd, args);
    };
  }, method);
  await trigger();
  await page.waitForFunction(() => Boolean((window as any).__qa.releaseFile));
  return async () => {
    await page.evaluate(() => (window as any).__qa.releaseFile());
    await expect.poll(async () => (await calls(page)).filter(c => c.method === method)).toHaveLength(1);
  };
}

function pauseFileDrop(shell: Locator) {
  return pauseStaging(shell.page(), 'attachment.stageFile', () => nativeDrop(shell, [filePath], '松开发送给 领队'));
}

test('answer staging preserves edits made while the image is being prepared', async ({ page }) => {
  await openComposer(page);
  await page.evaluate(path => { (window as any).__qa.pickedFolder = path; }, imagePath);
  await emitFrame(page, { type: 'state', state: {
    runId, rootId: 'root', status: 'waiting', askingActor: 'root', question: '确认图片',
    minions: [{ id: 'root', name: '验收领队', status: 'waiting', parentId: null }],
  } });
  const answer = page.getByRole('textbox', { name: '回复 领队' });
  await answer.fill('准备中');
  const release = await pauseStaging(page, 'attachment.stagePath', () => page.getByTitle('添加图片附件（也可粘贴图片）').click());
  await answer.fill('确认最新版');
  await expect(page.locator('.answer-send')).toBeDisabled();
  await release();
  await expect(page.locator('.composer-att-chip')).toHaveCount(1);
  await expect(answer).toHaveValue('确认最新版');
  await answer.press('Enter');
  await expect(answer).toHaveValue('');
  expect((await calls(page)).find(c => c.method === 'replyQuestion')?.params).toMatchObject({ answer: '确认最新版', attachments: [image] });
});

test('text snapshots are searchable, retry on demand and forward once to the chosen recipient', async ({ page }) => {
  const { shell, input, picker, send } = await openComposer(page);
  const sha256 = 'c'.repeat(64);
  const file = { id: `${sha256}.txt`, kind: 'staged', uri: `attachment://${sha256}.txt`, name: 'notes.md', mime: 'text/plain', bytes: 13, sha256 };
  const requests: URL[] = [];
  await page.route('**/image?uri=**', async route => {
    requests.push(new URL(route.request().url()));
    await route.fulfill({ status: requests.length === 1 ? 404 : 200, contentType: 'text/plain', body: '<b>literal</b>' });
  });
  await page.evaluate(file => {
    (window as any).__qa.rpcResults['attachment.read'] = { ...file, origin: location.origin, token: 'mock-media' };
  }, file);
  const message = { to: 'user', messageId: 'reply-file', content: '待核对' };
  const feed = page.locator('#feed');
  const card = feed.locator('.msg-att-card');
  // The earlier message can gain its attachments after a later message froze the feed prefix.
  for (const data of [message, { to: 'user', content: '无附件对照' }]) {
    await emitFrame(page, { type: 'event', event: { type: 'mailbox.send', runId, minionId: 'root', data } });
  }
  await expect(feed).toContainText('无附件对照');
  await expect(card).toHaveCount(0);
  await emitFrame(page, { type: 'event', event: { type: 'user.message', runId, minionId: 'root', data: { ...message, attachments: [file] } } });
  await expect(card).toContainText(file.name);
  await expect(feed.getByText('待核对', { exact: true })).toHaveCount(1);
  await page.keyboard.press('Control+f');
  await page.getByLabel('按消息类型筛选').selectOption('attachment');
  await expect(feed).not.toContainText('无附件对照');
  const search = page.getByRole('searchbox', { name: '搜索聊天记录' });
  await search.fill(file.name);
  await expect(card).toContainText(file.name);
  await search.press('Escape');
  expect((await calls(page)).filter(c => c.method === 'attachment.read')).toHaveLength(0);
  await card.click();
  const preview = page.getByRole('dialog', { name: /预览文本文件/ });
  await preview.getByRole('button', { name: '重试' }).click();
  await expect(preview.locator('pre')).toHaveText('<b>literal</b>');
  expect(requests.map(url => url.searchParams.get('sha256'))).toEqual([sha256, sha256]);
  expect((await calls(page)).find(c => c.method === 'attachment.read')?.params).toMatchObject({ idOrUri: file.uri, sha256 });
  await page.keyboard.press('Escape');
  await input.fill('单独检查');
  await picker.click();
  await shell.getByRole('option').filter({ hasText: '成员甲' }).click();
  const forward = feed.getByRole('button', { name: '转发附件', exact: true });
  await card.hover();
  await forward.click();
  await card.hover();
  await forward.click();
  await expect(shell.locator('.composer-att-chip')).toHaveCount(1);
  await expect(shell.locator('.composer-reply-bar')).toHaveCount(0);
  await expect(input).toHaveValue('单独检查');
  await expect(picker).toHaveAccessibleName('发给 成员甲');
  expect(await sends(page)).toHaveLength(0);
  await send.click();
  await expect(input).toHaveValue('');
  const sent = await sends(page);
  expect(sent).toMatchObject([{ method: 'continueRun', params: { followUp: '单独检查', targetId: 'alice' } }]);
  expect(sent[0]!.params.attachments).toEqual([file]);
  await card.hover();
  await forward.click();
  await expect(shell.locator('.composer-att-chip')).toHaveCount(1);
  expect(await sends(page)).toHaveLength(1);
  await send.click();
  await expect(shell.locator('.composer-att-chip')).toHaveCount(0);
  expect((await sends(page))[1]?.params).toMatchObject({ followUp: '[Attachments]', attachments: [file] });
});

test.describe('native file drops', () => {
  test.use({ deviceScaleFactor: 2 });

  test('outside release is inert; empty directed draft sends once and can retry both file types after rejection', async ({ page }) => {
    const { shell, picker, input, send } = await openComposer(page);
    await nativeDrop(shell, [imagePath, filePath], '松开发送给 领队', true);
    expect((await calls(page)).filter(c => c.method.startsWith('attachment.stage'))).toHaveLength(0);
    expect(await sends(page)).toHaveLength(0);
    await picker.click();
    await shell.getByRole('option').filter({ hasText: '成员甲' }).click();
    await page.evaluate(() => { (window as any).__qa.rejectMethod = 'continueRun'; });
    await nativeDrop(shell, [imagePath, filePath], '松开发送给 成员甲');
    await expect(page.getByText('QA请求被拒绝')).toBeVisible();
    await expect(input).toHaveValue(fileLine);
    await expect(shell.locator('.composer-att-chip')).toContainText(image.name);
    await expect(picker).toHaveAccessibleName('发给 成员甲');
    const attempts = await sends(page);
    expect(attempts).toMatchObject([{ method: 'continueRun', params: {
      runId, targetId: 'alice', onlyTarget: true, followUp: fileLine, attachments: [image],
    } }]);
    await page.evaluate(() => { delete (window as any).__qa.rejectMethod; });
    await send.click();
    await expect(input).toHaveValue('');
    await expect(shell.locator('.composer-att-chip')).toHaveCount(0);
    expect(await sends(page)).toEqual([attempts[0], attempts[0]]);
    const staged = (await calls(page)).filter(c => c.method.startsWith('attachment.stage'));
    expect(staged).toHaveLength(2);
    expect(staged.find(c => c.method === 'attachment.stagePath')?.params.path).toBe(imagePath);
    expect(staged.find(c => c.method === 'attachment.stageFile')?.params.path).toBe(filePath);
  });

  test('typing during a pending drop keeps the new draft and prevents automatic delivery', async ({ page }) => {
    const { shell, input, send } = await openComposer(page);
    const release = await pauseFileDrop(shell);
    await input.fill('暂存期间写入');
    await expect(send).toBeDisabled();
    await release();
    await expect(input).toHaveValue(`暂存期间写入\n${fileLine}`);
    await expect(send).toBeEnabled();
    expect(await sends(page)).toHaveLength(0);
  });

  test('a late stage response after changing rooms neither sends nor contaminates either draft', async ({ page }) => {
    const { shell, input } = await openComposer(page);
    const release = await pauseFileDrop(shell);
    await page.locator('[data-room="team"]').click();
    await expect(page.locator('[data-room="team"]')).toHaveAttribute('aria-current', 'page');
    await input.fill('新房间正文');
    await release();
    await expect(input).toHaveValue('新房间正文');
    await page.locator('[data-room="dm"]').click();
    await expect(input).toHaveValue('');
    expect(await sends(page)).toHaveLength(0);
  });

  test('existing text, image-only and quote-only drafts stage drops without sending', async ({ page }) => {
    const { shell, input } = await openComposer(page);
    await input.fill('已写正文');
    await nativeDrop(shell, [filePath, imagePath], '松开加入草稿');
    await expect(input).toHaveValue(`已写正文\n${fileLine}`);
    await expect(shell.locator('.composer-att-chip')).toContainText(image.name);
    await input.clear();
    await nativeDrop(shell, [filePath], '松开加入草稿');
    await expect(input).toHaveValue(fileLine);
    await shell.getByRole('button', { name: `移除附件 ${image.name}` }).click();
    await input.clear();
    await emitFrame(page, { type: 'event', event: { type: 'user.notify', runId, minionId: 'alice', data: { message: '请补充说明' } } });
    await page.locator('.chat-bubble').filter({ hasText: '请补充说明' }).hover();
    await page.getByRole('button', { name: '引用回复 @成员甲' }).click();
    await expect(input).toHaveValue('');
    await nativeDrop(shell, [filePath], '松开加入草稿');
    await expect(input).toHaveValue(fileLine);
    await expect(shell.locator('.composer-reply-bar')).toContainText('请补充说明');
    expect(await sends(page)).toHaveLength(0);
  });
});
