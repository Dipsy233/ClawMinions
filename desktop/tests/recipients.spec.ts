import { test, expect, type Locator, type Page } from '@playwright/test';
import { mockBridge, activateMockRun, emitFrame, calls } from './mockBridge';

const runId = 'qa-original-run';
const state = {
  runId, rootId: 'root', goal: '离线验收任务', status: 'stopped', minions: [
    { id: 'root', name: '领队甲', status: 'idle', parentId: null },
    { id: 'alice', name: '成员甲', status: 'idle', parentId: 'root' },
    { id: 'bob', name: '成员乙', status: 'idle', parentId: 'root' },
  ],
};

async function openRoom(page: Page) {
  await mockBridge(page);
  await page.goto('/');
  await activateMockRun(page);
  await emitFrame(page, { type: 'state', state });
  await expect(page.locator('[data-room="team"]')).toBeVisible();
  const menu = page.getByRole('listbox', { name: '选择发送对象' });
  const member = (label: string) => menu.getByRole('option').filter({ hasText: label });
  return {
    menu, member, input: page.getByRole('textbox', { name: '输入消息', exact: true }),
    picker: page.locator('.composer-recipient'), send: page.locator('#reply .send-pill'),
  };
}

const sends = async (page: Page) => (await calls(page)).filter(c => ['continueRun', 'sendFromUser'].includes(c.method));

async function expectRecipientRectangle(chip: Locator, label: string) {
  await expect(chip.locator('.id-chip-label')).toHaveText(label);
  await expect(chip).toHaveCSS('border-radius', '5px');
  const avatar = chip.locator('.av.xs');
  await expect(avatar).toHaveCount(1);
  await expect(avatar).toHaveCSS('width', '17px');
  await expect(avatar).toHaveCSS('height', '17px');
  await expect(avatar).toHaveCSS('border-radius', '3px');
}

test('sent recipient shows current activity and keeps its room shortcut', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('clawminions.desktop.preferences.v1', JSON.stringify({ appearance: 'system' })));
  const { input, picker, menu } = await openRoom(page);
  await page.locator('[data-room="team"]').click();
  await emitFrame(page, { type: 'event', event: {
    type: 'mailbox.send', runId, minionId: 'user', data: { to: 'alice', content: '请核对' },
  } });
  for (const to of ['alice', 'bob']) {
    await emitFrame(page, { type: 'event', event: {
      type: 'mailbox.send', runId, minionId: 'user', data: { to, content: '请共同复核' },
    } });
  }
  await emitFrame(page, { type: 'event', event: {
    type: 'mailbox.send', runId, minionId: 'alice', data: { to: 'user', content: '> [@领队甲]: 复核要求\n\n核对完成 @成员乙' },
  } });
  const single = page.locator('.chat-msg').filter({ hasText: '请核对' });
  const chip = single.locator('.chat-msg-recipient');
  const multi = page.locator('.chat-msg').filter({ hasText: '请共同复核' });
  const report = page.locator('.chat-msg').filter({ hasText: '核对完成' });
  await expect(multi).toHaveCount(1);
  await expect(multi.locator('.chat-msg-recipient')).toHaveCount(2);
  const recipients: [Locator, string][] = [
    [chip, '成员甲'],
    [multi.locator('.chat-msg-recipient').nth(0), '成员甲'],
    [multi.locator('.chat-msg-recipient').nth(1), '成员乙'],
    [report.locator('.chat-msg-recipient.is-user'), '你'],
  ];
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute('data-appearance', colorScheme);
    for (const [recipient, label] of recipients) {
      await input.focus();
      await page.mouse.move(0, 0);
      await expectRecipientRectangle(recipient, label);
      await recipient.hover();
      await expectRecipientRectangle(recipient, label);
      if (await recipient.evaluate(element => element.tagName === 'BUTTON')) {
        await page.mouse.move(0, 0);
        await recipient.focus();
        await expect(recipient).toBeFocused();
        await expectRecipientRectangle(recipient, label);
      }
    }
    for (const [avatar, size] of [
      [single.locator('.chat-msg-av .av'), '36px'],
      [report.locator('.mention-chip .av.xs'), '16px'],
      [report.locator('.reply-quote-chip .av.xs'), '16px'],
      [picker.locator('.composer-recipient-chip .av.xs'), '16px'],
    ] as const) {
      await expect(avatar).toHaveCount(1);
      await expect(avatar).toHaveCSS('width', size);
      await expect(avatar).toHaveCSS('height', size);
      await expect(avatar).toHaveCSS('border-radius', '8px');
    }
  }
  await picker.click();
  const candidateAvatar = menu.getByRole('option').first().locator('.av.sm');
  await expect(candidateAvatar).toHaveCount(1);
  await expect(candidateAvatar).toBeVisible();
  await expect(candidateAvatar).toHaveCSS('width', '26px');
  await expect(candidateAvatar).toHaveCSS('height', '26px');
  await expect(candidateAvatar).toHaveCSS('border-radius', '8px');
  await input.press('Escape');
  await chip.hover();
  await expect(chip).toHaveAttribute('title', /成员甲 · 当前状态：.+\n进入 成员甲 私聊/);
  await emitFrame(page, { type: 'state', state: {
    ...state, status: 'running', minions: state.minions.map(m => m.id === 'alice' ? { ...m, status: 'running' } : m),
  } });
  await expect(chip).toHaveAttribute('title', /当前状态：工作中/);
  await chip.click();
  await expect(page.locator('[data-room="member:alice"]')).toHaveAttribute('aria-current', 'page');
});

test('right clicks toggle in place; one resume routes the restored draft to exactly the selected members', async ({ page }) => {
  const { menu, member, input, picker, send } = await openRoom(page);
  await input.focus();
  await expect(input).toHaveCSS('outline-style', 'none');
  await expect(page.locator('.inbar:focus-within')).toBeVisible();
  await input.fill('检查草稿');
  await picker.click();
  await expect(menu).toHaveAttribute('aria-multiselectable', 'true');
  await expect(page.getByText('左键单选 · 右键多选')).toBeVisible();
  await expect(menu.getByRole('option', { selected: true })).toHaveCount(1);
  for (const label of ['成员甲', '成员乙']) {
    await member(label).click({ button: 'right' });
    await expect(member(label)).toHaveAttribute('aria-selected', 'true');
  }
  await expect(menu.getByRole('option', { selected: true })).toHaveCount(3);
  await menu.getByRole('option').first().click({ button: 'right' });
  await expect(menu.getByRole('option', { selected: true })).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await page.locator('[data-room="team"]').click();
  await expect(input).toHaveValue('');
  await page.locator('[data-room="dm"]').click();
  await expect(input).toHaveValue('检查草稿');
  await expect(picker).toContainText(/2 人.*成员甲.*成员乙/);
  await send.click();
  await expect(input).toHaveValue('');
  await expect(picker).not.toContainText('成员甲');
  const sent = await sends(page);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ method: 'continueRun', params: { runId, onlyTarget: true, targetIds: ['alice', 'bob'], followUp: '检查草稿' } });
  expect(sent[0].params).not.toHaveProperty('targetId');
});

test('live batch send retains recipients, attachments and text after RPC rejection', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('clawminions.desktop.preferences.v1', JSON.stringify({ resetDirectedTargetAfterSend: false })));
  const { member, input, picker, send } = await openRoom(page);
  await emitFrame(page, { type: 'event', event: { type: 'runtime.start', runId, minionId: 'root', data: {} } });
  const id = `${'a'.repeat(64)}.png`;
  const image = { kind: 'staged', id, uri: `attachment://${id}`, name: 'test.png', mime: 'image/png', bytes: 42 };
  await page.evaluate(image => {
    const qa = (window as any).__qa;
    qa.rpcResults['attachment.stagePath'] = image;
    qa.pickedFolder = 'C:/qa-workspace/test.png';
    qa.rejectMethod = 'sendFromUser';
  }, image);
  await page.getByRole('button', { name: '添加图片附件' }).click();
  await expect(page.locator('.composer-att-chip')).toBeVisible();
  await picker.click();
  await member('成员乙').click({ button: 'right' });
  await input.fill('@alice 这段文字不应覆盖手选收件人');
  await send.click();
  await expect(page.getByText('QA请求被拒绝')).toBeVisible();
  await expect(input).toHaveValue('@alice 这段文字不应覆盖手选收件人');
  await expect(picker).toContainText('2 人');
  await expect(page.locator('.composer-att-chip')).toBeVisible();
  await page.evaluate(() => { delete (window as any).__qa.rejectMethod; });
  await send.click();
  await expect(input).toHaveValue('');
  await expect(page.locator('.composer-att-chip')).toHaveCount(0);
  await expect(picker).toContainText('2 人');
  await page.getByRole('button', { name: '恢复默认发送对象' }).click();
  await expect(picker).not.toContainText('成员乙');
  const sent = await sends(page);
  expect(sent).toHaveLength(2);
  expect(sent[0]).toEqual(sent[1]);
  expect(sent[1]).toMatchObject({ method: 'sendFromUser', params: { runId, targetIds: ['root', 'bob'], content: '@alice 这段文字不应覆盖手选收件人', attachments: [image] } });
  expect(sent[1].params).not.toHaveProperty('targetId');
});

test('keyboard multi-select, empty list, retired member and left-click replacement', async ({ page }) => {
  const { menu, member, input, picker, send } = await openRoom(page);
  await input.fill('不可静默改投');
  await picker.focus();
  await picker.press('Enter');
  await expect(input).toBeFocused();
  await input.press('Space');
  await expect(send).toBeDisabled();
  await expect(picker).toContainText('请选择收件人');
  for (const label of ['成员甲', '成员乙']) {
    await input.press('ArrowDown');
    await input.press('Space');
    await expect(member(label)).toHaveAttribute('aria-selected', 'true');
  }
  await input.press('Escape');
  await expect(send).toBeEnabled();
  await emitFrame(page, { type: 'state', state: { ...state, minions: state.minions.map(m => m.id === 'alice' ? { ...m, status: 'retired' } : m) } });
  await expect(picker).toContainText('成员已离开，请重选');
  await expect(send).toBeDisabled();
  await input.press('Enter');
  expect(await sends(page)).toHaveLength(0);
  await picker.click();
  await member('成员乙').click();
  await expect(menu).toBeHidden();
  await send.click();
  await expect(input).toHaveValue('');
  const sent = await sends(page);
  expect(sent).toHaveLength(1);
  expect(sent[0].params).toMatchObject({ targetId: 'bob', followUp: '不可静默改投' });
  expect(sent[0].params).not.toHaveProperty('targetIds');
});

test('@ completion can add a recipient and quoting a sender switches back to single selection', async ({ page }) => {
  const { menu, member, input, picker } = await openRoom(page);
  await input.fill('检查 @bo');
  await member('成员乙').click({ button: 'right' });
  await expect(input).toHaveValue('检查 ');
  await expect(menu.getByRole('option', { selected: true })).toHaveCount(2);
  await input.press('Escape');
  await emitFrame(page, { type: 'event', event: { type: 'user.notify', runId, minionId: 'alice', data: { message: '来自甲的消息' } } });
  await expect(picker).toContainText('2 人');
  await page.locator('.chat-bubble').filter({ hasText: '来自甲的消息' }).hover();
  await page.getByRole('button', { name: '引用回复 @成员甲' }).click();
  await expect(picker).toContainText('成员甲');
  await expect(picker).not.toContainText('成员乙');
  await expect(input).toHaveValue('检查 ');
});

test('leading mentions visibly address the draft; the checkbox adds or removes without replacing others', async ({ page }) => {
  const { menu, member, picker, input, send } = await openRoom(page);
  await input.fill('@alice 审核本次修改');
  await expect(picker).toContainText('成员甲');
  await expect(input).toHaveValue('审核本次修改');
  await expect(page.locator('.composer-route-note')).toContainText('发送后，对方可直接回复你');
  await picker.click();
  await member('成员乙').locator('.recipient-check').click();
  await expect(menu.getByRole('option', { selected: true })).toHaveCount(2);
  await member('成员甲').locator('.recipient-check').click();
  await expect(member('成员乙')).toHaveAttribute('aria-selected', 'true');
  await input.press('Escape');
  await send.click();
  await expect(input).toHaveValue('');
  expect((await sends(page))[0].params).toMatchObject({ targetId: 'bob', followUp: '审核本次修改' });
});

test('waiting peers receive ordinary mail, with a warning for both direct and multi-select drafts', async ({ page }) => {
  const { member, picker, input } = await openRoom(page);
  await emitFrame(page, { type: 'state', state: {
    ...state,
    minions: state.minions.map(m => m.id === 'alice' ? { ...m, status: 'waiting' } : m),
    waitStates: { alice: { waitingFor: ['bob'], waitTargets: ['bob'], waitMode: 'all' } },
  } });
  await picker.click();
  await member('成员甲').locator('.recipient-check').click();
  await input.press('Escape');
  const note = page.locator('.composer-route-note');
  await expect(note).toContainText('1 位收件人正在等待队友');
  await page.locator('[data-room="member:alice"]').click();
  await expect(note).toContainText('消息只入邮箱，不解除等待');
  await expect(picker).toHaveCount(0);
  await input.fill('@bob 只是消息内容');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  expect((await sends(page))[0].params).toMatchObject({ targetId: 'alice', followUp: '@bob 只是消息内容' });
});

test('live recipient choices omit role tags while retaining identity, activity, routing and profile model', async ({ page }) => {
  const { menu, member, input, picker, send } = await openRoom(page);
  await emitFrame(page, { type: 'state', state: {
    ...state, minions: [
      { ...state.minions[0], name: '领队', model: 'qa-primary', contacts: ['user'] },
      { ...state.minions[1], model: 'qa-peer', contacts: ['root'] },
      { ...state.minions[2], model: 'qa-direct', contacts: ['root', 'user'] },
    ],
  } });
  await picker.click();
  await expect(menu.getByRole('option')).toHaveCount(3);
  await expect(member('领队').locator('.mention-pick-chip')).toHaveText('@领队');
  await expect(menu.locator('.chat-role-badge')).toHaveCount(0);
  await expect(menu.locator('.av')).toHaveCount(3);
  for (const label of ['领队', '成员甲', '成员乙']) {
    await expect(member(label).locator('.cmd-desc')).not.toBeEmpty();
  }
  await member('成员乙').click();
  await expect(page.locator('.composer-route-note')).toHaveCount(0);
  await picker.click();
  await member('成员甲').click();
  await expect(page.locator('.composer-route-note')).toHaveText('发送后，对方可直接回复你');
  await input.fill('正文保留领队、直连、内部邮箱与协作');
  await send.click();
  await expect(input).toHaveValue('');
  expect((await sends(page))[0]).toMatchObject({ method: 'continueRun', params: {
    runId, targetId: 'alice', followUp: '正文保留领队、直连、内部邮箱与协作',
  } });
  await page.locator('[data-room="root"]').click();
  await page.getByTitle('成员资料', { exact: true }).click();
  const profile = page.getByRole('dialog', { name: '成员资料' });
  await expect(profile.getByRole('heading', { name: '领队', exact: true })).toBeVisible();
  await expect(profile.locator('.directory-identity > div > span')).toHaveText('qa-primary');
  await expect(profile.getByText('直连对象', { exact: true })).toBeVisible();
});

test('demo recipient choices and profiles omit role tags without changing directed messages', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('group', { name: '演示阶段' }).getByRole('button', { name: '⑥ 交付' }).click();
  await page.locator('[data-room="dm"]').click();
  const picker = page.locator('.composer-recipient');
  const menu = page.getByRole('listbox', { name: '选择发送对象' });
  await picker.click();
  await expect(menu.getByRole('option')).toHaveCount(4);
  await expect(menu.locator('.chat-role-badge')).toHaveCount(0);
  await expect(menu.locator('.av')).toHaveCount(4);
  await expect(menu.locator('.mention-pick-chip').first()).toHaveText('@领队');
  await menu.getByRole('option').filter({ hasText: 'nav' }).click();
  await expect(page.locator('.composer-route-note')).toHaveCount(0);
  await picker.click();
  const theme = menu.getByRole('option').filter({ hasText: '@theme' });
  await expect(theme.locator('.cmd-desc')).toHaveText('在 tokens.css 定义亮/暗主题变量并实现切换组件');
  await theme.click();
  await expect(page.locator('.composer-route-note')).toHaveText('发送后，对方可直接回复你');
  const text = '演示正文保留协作、直连和内部邮箱';
  await page.getByRole('textbox', { name: '输入消息', exact: true }).fill(text);
  await page.locator('#reply .send-pill').click();
  const message = page.locator('.chat-msg.is-user').filter({ hasText: text });
  await expect(message.locator('.chat-bubble')).toHaveText(text);
  await expectRecipientRectangle(message.locator('.chat-msg-recipient'), 'theme');
  await page.locator('[data-room="2"]').click();
  await page.getByTitle('成员资料', { exact: true }).click();
  const profile = page.getByRole('dialog', { name: '成员资料' });
  await expect(profile.getByRole('heading', { name: 'nav', exact: true })).toBeVisible();
  await expect(profile.locator('.directory-identity > div > span')).toHaveText('flash');
});
