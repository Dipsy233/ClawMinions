import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { mockBridge, activateMockRun, emitFrame } from './mockBridge';

test('desktop renders GFM, quoted replies and dimensioned image previews', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 360;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#25344c'; context.fillRect(0, 0, 640, 360);
    context.fillStyle = '#ffca54'; context.font = '32px sans-serif'; context.fillText('Attachment integration', 40, 190);
    (window as any).__qa.rpcResults['attachment.read'] = { dataUrl: canvas.toDataURL('image/png') };
  });
  await emitFrame(page, { type: 'event', event: { type: 'mailbox.send', runId: 'qa-original-run', minionId: 'root', data: {
    to: 'user', content: '| Item | State |\n| --- | --- |\n| Image UI | Ready |\n\n- [x] Screenshot ready',
    attachments: [{ kind: 'staged', id: `${'a'.repeat(64)}.png`, uri: `attachment://${'a'.repeat(64)}.png`, mime: 'image/png', bytes: 100, width: 640, height: 360, name: 'integration.png' }],
  } } });
  await expect(page.locator('#feed table')).toContainText('Image UI');
  await expect(page.locator('#feed input[type="checkbox"]')).toBeChecked();
  const image = page.locator('#feed .msg-att-thumb img');
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true);
  await page.locator('#feed .msg-att-card').click();
  await expect(page.getByRole('dialog', { name: /预览图片/ })).toBeVisible();
  await page.screenshot({ path: info.outputPath('desktop-image-preview.png') });
  await page.keyboard.press('Escape');
  await page.locator('#feed').getByRole('button', { name: /引用回复/ }).click();
  await expect(page.locator('.composer-reply-bar')).toContainText('回复');
  await page.getByRole('textbox', { name: '输入消息', exact: true }).fill('请继续核对');
  await page.screenshot({ path: info.outputPath('desktop-gfm-quote.png') });
  expect(errors).toEqual([]);
});

test('LAN mobile web pairs from QR URL and retains attachment, quote and recipient across room navigation', async ({ page }, info) => {
  test.setTimeout(45000);
  execFileSync(process.execPath, [resolve('../mobile/node_modules/vite/bin/vite.js'), 'build'], { cwd: resolve('../mobile'), stdio: 'pipe' });
  const modulePath = '../bridge/lan/index.mjs';
  const { createLanServer } = await import(modulePath);
  const events = [
    { seq: 1, type: 'runtime.start', runId: 'ui-run', data: { goal: 'Mobile integration' } },
    { seq: 2, type: 'minion.spawn', runId: 'ui-run', minionId: 'root', data: { name: 'orchestrator', parentId: null } },
    { seq: 3, type: 'minion.spawn', runId: 'ui-run', minionId: 'peer', data: { name: 'Reviewer', parentId: 'root' } },
    { seq: 4, type: 'mailbox.send', runId: 'ui-run', minionId: 'peer', data: { to: 'user', content: 'Review anchor' } },
  ];
  const workspace = await mkdtemp(join(tmpdir(), 'claw-mobile-e2e-'));
  const sent: Record<string, any>[] = [];
  const lan = createLanServer({
    workspace,
    getSnapshot: () => [], getSessionId: () => '', dispatch: async (method: string, params: Record<string, any>) => {
      if (method === 'continueRun') {
        sent.push(params);
        lan.publish({ type: 'event', event: { type: 'mailbox.send', runId: 'ui-run', minionId: 'user', data: {
          to: params.targetId, content: params.followUp, attachments: params.attachments,
        } } });
      }
      return { ok: true };
    },
    getRunsMeta: () => ({ recentRuns: [{ runId: 'ui-run', goal: 'Mobile integration', status: 'stopped', updatedAt: new Date().toISOString() }], runningRunIds: [], projectName: 'Integration' }),
    getRunSnapshot: () => ({ runId: 'ui-run', state: { type: 'session_snapshot', runId: 'ui-run', status: 'stopped', members: [{ id: 'root', name: 'orchestrator', status: 'idle' }, { id: 'peer', name: 'Reviewer', status: 'idle' }] }, events, running: false }),
  });
  const status = await lan.start({ host: '127.0.0.1', port: 0, pairingCode: '1234' });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`http://127.0.0.1:${status.port}/?pair=1234`);
    await expect(page.locator('.qr-prefill-strip')).toBeVisible();
    await page.screenshot({ path: info.outputPath('mobile-qr-pairing.png') });
    await page.locator('button[type="submit"]').click();
    await page.locator('.session-card-main').filter({ hasText: 'Mobile integration' }).first().click();
    await page.locator('.im-row').filter({ hasText: '我的消息' }).first().click();
    await page.getByRole('textbox', { name: '输入消息' }).fill('Retained room draft');
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 320; canvas.height = 180;
      const context = canvas.getContext('2d')!;
      context.fillStyle = '#3c82d6'; context.fillRect(0, 0, 320, 180);
      return canvas.toDataURL('image/png').split(',')[1]!;
    });
    await page.locator('input[type="file"]').setInputFiles({ name: 'draft-image.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    await expect(page.locator('.mobile-att-chip')).toContainText('draft-image.png');
    const thumbnail = page.locator('.mobile-att-thumb img');
    await expect.poll(() => thumbnail.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth === 320)).toBe(true);
    await page.locator('article').filter({ hasText: 'Review anchor' }).getByRole('button', { name: '引用回复此消息', exact: true }).click();
    await expect(page.locator('.mobile-reply-preview')).toBeVisible();
    await page.getByRole('button', { name: /返回/ }).first().click();
    await page.locator('.im-row').filter({ hasText: '团队群聊' }).first().click();
    await expect(page.getByRole('textbox', { name: '输入消息' })).toHaveValue('');
    await expect(page.locator('.mobile-att-chip')).toHaveCount(0);
    await page.getByRole('button', { name: /返回/ }).first().click();
    await page.locator('.im-row').filter({ hasText: '我的消息' }).first().click();
    await expect(page.getByRole('textbox', { name: '输入消息' })).toHaveValue('Retained room draft');
    await expect(page.locator('.mobile-att-chip')).toContainText('draft-image.png');
    await expect.poll(() => thumbnail.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth === 320)).toBe(true);
    await expect(page.locator('.mobile-reply-preview')).toBeVisible();
    await expect(page.locator('.mobile-mention-chip.is-on')).toContainText('Reviewer');
    await page.screenshot({ path: info.outputPath('mobile-retained-attachment-quote.png') });
    const previewUrl = await thumbnail.getAttribute('src');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.locator('.mobile-att-chip')).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: '输入消息' })).toHaveValue('');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.targetId).toBe('peer');
    expect(sent[0]!.followUp).toContain('> [@Reviewer');
    expect(sent[0]!.attachments).toMatchObject([{ width: 320, height: 180, uri: expect.stringMatching(/^attachment:\/\/[a-f0-9]{64}\.png$/) }]);
    expect(JSON.stringify(sent)).not.toContain('data:image');
    const deliveredImage = page.locator('.mobile-msg-att-card img');
    await expect.poll(() => deliveredImage.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth === 320)).toBe(true);
    expect(await page.evaluate(async url => { try { await fetch(url!); return false; } catch { return true; } }, previewUrl)).toBe(true);
    await page.screenshot({ path: info.outputPath('mobile-sent-attachment.png') });
    expect(errors).toEqual([]);
  } finally {
    await page.goto('about:blank').catch(() => {});
    await lan.stop();
    await rm(workspace, { recursive: true, force: true });
  }
});
