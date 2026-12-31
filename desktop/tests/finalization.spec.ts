import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { mockBridge, activateMockRun, emitFrame } from './mockBridge';

async function mockBinaryDesktopMedia(page: Page) {
  await page.route('**/image?uri=**', async route => {
    const dataUrl = await page.evaluate(() => (window as any).__qa.mediaImage as string);
    await route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from(dataUrl.split(',')[1]!, 'base64') });
  });
}

async function expectViewportPreview(page: Page, selector: string, bodySelector: string) {
  await expect.poll(() => page.locator(selector).evaluate((overlay, bodySelector) => {
    const body = overlay.querySelector<HTMLElement>(bodySelector)!;
    const image = body.querySelector('img')!;
    const rect = overlay.getBoundingClientRect();
    const bounds = body.getBoundingClientRect();
    const picture = image.getBoundingClientRect();
    const padding = getComputedStyle(body);
    return {
      portal: overlay.parentElement === document.body,
      viewport: Math.abs(rect.x) < 1 && Math.abs(rect.y) < 1 && Math.abs(rect.width - innerWidth) < 1 && Math.abs(rect.height - innerHeight) < 1,
      decoded: image.complete && image.naturalWidth > 0,
      fitted: picture.width > 0 && picture.height > 0
        && picture.left >= bounds.left + parseFloat(padding.paddingLeft) - 1
        && picture.right <= bounds.right - parseFloat(padding.paddingRight) + 1
        && picture.top >= bounds.top + parseFloat(padding.paddingTop) - 1
        && picture.bottom <= bounds.bottom - parseFloat(padding.paddingBottom) + 1,
      proportional: Math.abs(picture.width / picture.height - image.naturalWidth / image.naturalHeight) < 0.01,
      noScroll: body.scrollWidth <= body.clientWidth + 1 && body.scrollHeight <= body.clientHeight + 1,
    };
  }, bodySelector)).toEqual({ portal: true, viewport: true, decoded: true, fitted: true, proportional: true, noScroll: true });
}

test('desktop renders GFM, quoted replies and dimensioned image previews', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  await mockBinaryDesktopMedia(page);
  await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 360;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#25344c'; context.fillRect(0, 0, 640, 360);
    context.fillStyle = '#ffca54'; context.font = '32px sans-serif'; context.fillText('Attachment integration', 40, 190);
    (window as any).__qa.mediaImage = canvas.toDataURL('image/png');
    (window as any).__qa.rpcResults['attachment.read'] = { origin: location.origin, token: 'test-media', uri: 'image.png', mime: 'image/png' };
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
  await page.locator('#feed').getByRole('button', { name: '引用文字', exact: true }).click();
  await expect(page.locator('.composer-reply-bar')).toContainText(/@领队.*Image UI.*Ready.*integration\.png/);
  await expect(page.locator('.composer-att-chip')).toHaveCount(0);
  await page.getByRole('textbox', { name: '输入消息', exact: true }).fill('请继续核对');
  await page.screenshot({ path: info.outputPath('desktop-gfm-quote.png') });
  expect(errors).toEqual([]);
});

test('desktop image preview escapes chat clipping and fits large landscape and portrait images on resize', async ({ page }, info) => {
  await mockBridge(page); await page.goto('/'); await activateMockRun(page);
  await mockBinaryDesktopMedia(page);
  for (const [index, [width, height]] of [[1800, 900], [900, 1800]].entries()) {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.evaluate(({ width, height }) => {
      const canvas = document.createElement('canvas');
      canvas.width = width!; canvas.height = height!;
      const context = canvas.getContext('2d')!;
      context.fillStyle = '#3c82d6'; context.fillRect(0, 0, canvas.width, canvas.height);
      (window as any).__qa.mediaImage = canvas.toDataURL('image/png');
      (window as any).__qa.rpcResults['attachment.read'] = { origin: location.origin, token: 'test-media', uri: 'image.png', mime: 'image/png' };
      // Model the containment introduced by chat history and message entrance animations.
      const feed = document.querySelector<HTMLElement>('#feed')!;
      feed.style.transform = 'translateZ(0)';
      feed.style.contain = 'paint';
    }, { width, height });
    const name = `large-${index}.png`;
    await emitFrame(page, { type: 'event', event: { type: 'mailbox.send', runId: 'qa-original-run', minionId: 'root', data: {
      to: 'user', content: name,
      attachments: [{ kind: 'staged', id: `${String(index + 1).repeat(64)}.png`, uri: `attachment://${String(index + 1).repeat(64)}.png`, mime: 'image/png', bytes: 100, width, height, name,
        caption: 'Image caption stays outside the fitted image area. '.repeat(12) }],
    } } });
    await page.locator('#feed .msg-att-card').filter({ hasText: name }).click();
    for (const viewport of [{ width: 820, height: 560 }, { width: 1600, height: 1000 }, { width: 1024, height: 400 }]) {
      await page.setViewportSize(viewport);
      await expectViewportPreview(page, '.att-lightbox-backdrop', '.att-lightbox-body');
    }
    await page.getByRole('button', { name: '放大图片', exact: true }).click();
    await page.getByRole('button', { name: '适应窗口', exact: true }).click();
    await expectViewportPreview(page, '.att-lightbox-backdrop', '.att-lightbox-body');
    await page.screenshot({ path: info.outputPath(`desktop-fitted-${index}.png`) });
    await page.getByRole('button', { name: '关闭预览', exact: true }).click();
    await expect(page.locator('.att-lightbox-backdrop')).toHaveCount(0);
  }
});

test('LAN mobile web pairs from QR URL and retains attachment, quote and recipient across room navigation', async ({ page }, info) => {
  test.setTimeout(45000);
  execFileSync(process.execPath, [resolve('../mobile/node_modules/vite/bin/vite.js'), 'build'], { cwd: resolve('../mobile'), stdio: 'pipe' });
  const modulePath = '../bridge/lan/index.mjs';
  const { createLanServer } = await import(modulePath);
  // A long session may have dropped both spawn events and replay a peer first.
  const events = [
    { seq: 4001, type: 'mailbox.send', runId: 'ui-run', minionId: 'peer', data: { to: 'user', content: 'Review anchor' } },
  ];
  const state = {
    type: 'session_snapshot', runId: 'ui-run', rootId: 'owner', status: 'stopped',
    members: [{ id: 'peer', name: 'Reviewer', status: 'idle' }, { id: 'owner', name: 'orchestrator', status: 'idle' }],
  };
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
    getRunSnapshot: () => ({ runId: 'ui-run', state, events, running: false }),
  });
  const status = await lan.start({ host: '127.0.0.1', port: 0, pairingCode: '1234' });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`http://127.0.0.1:${status.port}/?pair=1234`);
    await expect(page.locator('.qr-prefill-strip')).toBeVisible();
    const brandImage = page.locator('.connect-logo-img');
    await expect(brandImage).toHaveAttribute('src', /^\/assets\/brand-flag-[a-zA-Z0-9_-]+\.png$/);
    await expect.poll(() => brandImage.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
    await page.screenshot({ path: info.outputPath('mobile-qr-pairing.png') });
    await page.locator('button[type="submit"]').click();
    await expect(page.locator('.session-card-main').filter({ hasText: 'Mobile integration' }).first()).toBeVisible();
    await expect(page.locator('.brand-ship-icon')).toHaveCSS('mask-image', /^url\(".*\/assets\/brand-ship-[a-zA-Z0-9_-]+\.png"\)$/);
    await page.screenshot({ path: info.outputPath('mobile-history-brand.png') });
    lan.rotatePairing();
    await page.reload();
    await page.locator('.session-card-main').filter({ hasText: 'Mobile integration' }).first().click();
    expect(lan.status().clients).toHaveLength(1);
    await expect(page.locator('.im-row-name')).toHaveText(['我的消息', '团队群聊', '领队', 'Reviewer']);
    await page.locator('.im-row').filter({ hasText: '我的消息' }).first().click();
    await page.getByRole('textbox', { name: '输入消息' }).fill('Retained room draft');
    const images = await page.evaluate(() => [[320, 180], [180, 1600]].map(([width, height]) => {
      const canvas = document.createElement('canvas');
      canvas.width = width!; canvas.height = height!;
      const context = canvas.getContext('2d')!;
      context.fillStyle = '#3c82d6'; context.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png').split(',')[1]!;
    }));
    await page.locator('input[type="file"]').setInputFiles(images.map((png, index) => ({
      name: index === 0 ? 'draft-image.png' : 'portrait.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64'),
    })));
    await expect(page.locator('.mobile-att-chip')).toHaveCount(2);
    await expect(page.locator('.mobile-att-chip').first()).toContainText('draft-image.png');
    const thumbnail = page.locator('.mobile-att-thumb img').first();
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
    await expect(page.locator('.mobile-att-chip')).toHaveCount(2);
    await expect(page.locator('.mobile-att-chip').first()).toContainText('draft-image.png');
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
    expect(sent[0]!.attachments).toMatchObject([
      { width: 320, height: 180, uri: expect.stringMatching(/^attachment:\/\/[a-f0-9]{64}\.png$/) },
      { width: 180, height: 1600, uri: expect.stringMatching(/^attachment:\/\/[a-f0-9]{64}\.png$/) },
    ]);
    expect(JSON.stringify(sent)).not.toContain('data:image');
    const deliveredImage = page.locator('.mobile-msg-att-card img').first();
    await expect.poll(() => deliveredImage.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth === 320)).toBe(true);
    expect(await page.evaluate(async url => { try { await fetch(url!); return false; } catch { return true; } }, previewUrl)).toBe(true);
    await page.screenshot({ path: info.outputPath('mobile-sent-attachment.png') });
    await page.evaluate(() => {
      const stage = document.querySelector<HTMLElement>('.screen-stage')!;
      stage.style.maxWidth = '280px';
      stage.style.maxHeight = '400px';
      const root = document.documentElement;
      root.style.setProperty('--safe-top', '24px');
      root.style.setProperty('--safe-bottom', '20px');
      root.style.setProperty('--safe-left', '30px');
      root.style.setProperty('--safe-right', '30px');
    });
    await page.locator('.mobile-msg-att-card').first().click();
    await expect(page.getByRole('button', { name: '关闭预览', exact: true })).toBeFocused();
    for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(viewport);
      await expectViewportPreview(page, '.mobile-att-lightbox', '.mobile-att-lightbox-body');
      await page.getByRole('button', { name: '下一张图片', exact: true }).click();
      await expect.poll(() => page.locator('.mobile-att-lightbox-body img').evaluate((image: HTMLImageElement) => image.naturalHeight)).toBe(1600);
      await expectViewportPreview(page, '.mobile-att-lightbox', '.mobile-att-lightbox-body');
      await page.screenshot({ path: info.outputPath(`mobile-portrait-preview-${viewport.width}.png`) });
      await page.getByRole('button', { name: '上一张图片', exact: true }).click();
    }
    await page.screenshot({ path: info.outputPath('mobile-window-image-preview.png') });
    await page.getByRole('button', { name: '关闭预览', exact: true }).click();
    await expect(page.locator('.mobile-att-lightbox')).toHaveCount(0);
    await page.getByRole('button', { name: '返回成员列表' }).click();
    await page.locator('.im-row-name').filter({ hasText: /^领队$/ }).click();
    await page.getByRole('textbox', { name: '输入消息' }).fill('Only the leader');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect.poll(() => sent[1]).toMatchObject({ targetId: 'owner', onlyTarget: true, followUp: 'Only the leader' });
    expect(errors).toEqual([]);
  } finally {
    await page.goto('about:blank').catch(() => {});
    await lan.stop();
    await rm(workspace, { recursive: true, force: true });
  }
});
