import { expect, test, type Page } from '@playwright/test';
import { activateMockRun, calls, emitFrame, mockBridge } from './mockBridge';

function image(index: number) {
  const sha256 = index.toString(16).repeat(64);
  const id = `${sha256}.png`;
  return { kind: 'staged', id, uri: `attachment://${id}`, sha256, name: `capture-${index}.png`,
    mime: 'image/png', width: 90, height: 180, bytes: 1024 };
}

async function deliver(page: Page, attachments: unknown[], content = '[Attachments]') {
  await emitFrame(page, { type: 'event', event: { type: 'mailbox.send', runId: 'qa-original-run',
    minionId: 'root', data: { to: 'user', content, attachments } } });
}

async function setup(page: Page) {
  await mockBridge(page);
  await page.goto('/');
  await activateMockRun(page);
  const png = await page.evaluate(() => {
    const qa = (window as any).__qa;
    qa.rpcResults['attachment.read'] = { origin: location.origin, token: 'media-ticket', uri: 'snapshot' };
    qa.revoked = [];
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = url => { qa.revoked.push(url); revoke(url); };
    const canvas = document.createElement('canvas');
    canvas.width = 90;
    canvas.height = 180;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#3177bd'; ctx.fillRect(0, 0, 90, 180);
    ctx.fillStyle = '#ffca54'; ctx.fillRect(8, 8, 74, 164);
    return canvas.toDataURL('image/png').split(',')[1]!;
  });
  return { contentType: 'image/png', body: Buffer.from(png, 'base64') };
}

test('attachment-only mix preserves names, captions and repeated versions; text waits for selection', async ({ page }, info) => {
  const png = await setup(page);
  const sha256 = 'f'.repeat(64);
  const name = `notes-${'2026-03-14-'.repeat(14)}附录.md`;
  const caption = '交付说明\n' + '版本核对'.repeat(85);
  const text = '<b>literal</b>\n' + 'x'.repeat(270000);
  const file = { kind: 'staged', id: `${sha256}.txt`, sha256, uri: `attachment://${sha256}.txt`, name, caption,
    mime: 'text/plain', bytes: text.length };
  const requests: string[] = [];
  await page.route('**/image?uri=**', route => {
    const hash = new URL(route.request().url()).searchParams.get('sha256')!;
    requests.push(hash);
    return route.fulfill(hash === sha256 ? { contentType: 'text/plain', body: text } : png);
  });
  const photo = image(1);
  await deliver(page, [file, photo, { ...photo, name: 'same-version.png', caption: '第二次使用' }]);
  const group = page.locator('#feed .msg-att-grid');
  const cards = group.locator('.msg-att-card');
  await expect(cards).toHaveCount(3);
  await expect(page.locator('#feed')).not.toContainText('[Attachments]');
  await expect(cards.first().locator('.msg-att-name')).toHaveText(name);
  await expect(cards.first().locator('.msg-att-caption')).toHaveText(caption);
  await expect(cards.nth(1)).toContainText('90×180 · 1 KB');
  await expect(cards.nth(1).locator('img')).toBeVisible();
  expect(requests).toEqual([photo.sha256]);
  await page.screenshot({ path: info.outputPath('mixed.png') });
  await cards.first().click();
  const dialog = page.locator('.att-lightbox-backdrop');
  await expect(dialog.locator('.att-lightbox-title')).toContainText(name);
  await expect(dialog.locator('.att-lightbox-caption')).toHaveText(caption);
  await expect(dialog.getByRole('note')).toContainText('256 KiB');
  await expect(dialog.locator('pre b')).toHaveCount(0);
  expect(await dialog.locator('pre').evaluate(node => node.textContent!.length)).toBe(256 * 1024);
  await page.setViewportSize({ width: 820, height: 480 });
  expect(await dialog.locator('.att-text-body').evaluate(node =>
    node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight > node.clientHeight)).toBe(true);
  await page.keyboard.press('ArrowLeft');
  await expect(dialog.locator('.att-lightbox-title')).toContainText('same-version.png');
  await expect(dialog.locator('.att-lightbox-caption')).toHaveText('第二次使用');
  await page.keyboard.press('ArrowLeft');
  await expect(dialog.locator('.att-lightbox-title')).toContainText(photo.name);
  await expect(dialog.locator('.att-lightbox-caption')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(cards.first()).toBeFocused();
  expect(requests).toEqual([photo.sha256, sha256]);
  expect(await group.evaluate(grid => grid.scrollWidth <= grid.clientWidth + 1)).toBe(true);
});

test('clipped thumbnails do not request bytes; leaving the viewport releases URLs and returning reuses the Blob', async ({ page }) => {
  const png = await setup(page);
  await page.setViewportSize({ width: 980, height: 530 });
  const photos = Array.from({ length: 12 }, (_, i) => image(i + 1));
  await page.route('**/image?uri=**', route => route.fulfill(png));
  await deliver(page, photos, '分批核对截图');
  const feed = page.locator('#feed');
  const cards = feed.locator('.msg-att-card');
  const reads = async () => (await calls(page)).filter(c => c.method === 'attachment.read').map(c => c.params.idOrUri);
  await expect(cards).toHaveCount(12);
  const first = cards.first().locator('img');
  await expect(first).toBeVisible();
  await expect(cards.last()).not.toBeInViewport();
  await expect(cards.last().locator('img')).toHaveCount(0);
  expect(await reads()).not.toContain(photos.at(-1)!.uri);
  const url = await first.getAttribute('src');
  // A visible preview in a collapsed gallery must open on the very first click.
  await cards.first().click();
  await expect(page.getByRole('dialog', { name: /预览图片/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await feed.getByRole('button', { name: '展开全文' }).click();
  await cards.last().scrollIntoViewIfNeeded();
  await expect(cards.last().locator('img')).toBeVisible();
  await expect(first).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__qa.revoked)).toContain(url);
  await cards.first().scrollIntoViewIfNeeded();
  await expect(first).toBeVisible();
  expect(await first.getAttribute('src')).not.toBe(url);
  expect((await reads()).filter(uri => uri === photos[0]!.uri)).toHaveLength(1);
});

test('failed image decode has an explicit retry, unsupported versions never request bytes', async ({ page }) => {
  const png = await setup(page);
  let attempts = 0;
  await page.route('**/image?uri=**', route => route.fulfill(++attempts === 1
    ? { contentType: 'image/png', body: 'broken' } : png));
  const old = { ...image(2), kind: 'workspace', uri: 'old.png', sha256: undefined };
  await deliver(page, [image(1), old]);
  const cards = page.locator('#feed .msg-att-card');
  await expect(cards.last()).toBeDisabled();
  await expect(cards.first()).toContainText('点击重试');
  await cards.first().click();
  await expect.poll(() => cards.first().locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(90);
  await cards.first().click();
  await expect(page.getByRole('dialog', { name: /预览图片/ })).toBeVisible();
  expect(attempts).toBe(2);
});
