import { test, expect } from '@playwright/test';
import { DESKTOP_APP_VERSION } from '../src/features/settings/updateCheck';
import { mockBridge } from './mockBridge';

test('model draft survives nested Escape and focus stays in top dialog', async ({ page }) => {
  await mockBridge(page); await page.goto('/');
  await page.locator('.nav-dock').getByRole('button', { name: '模型配置', exact: true }).click();
  await page.getByRole('button', { name: /添加配置/ }).click();
  const name = page.getByPlaceholder('例如：OpenAI 主力 / DeepSeek / 自建中转');
  await name.fill('QA保留草稿');
  await page.keyboard.press('Escape');
  const confirm = page.getByRole('dialog', { name: '保留未保存修改' });
  await expect(confirm).toBeVisible();
  await expect(confirm.getByRole('button', { name: '继续编辑' })).toBeFocused();
  for (let i=0;i<5;i++) { await page.keyboard.press('Tab'); expect(await confirm.evaluate(el=>el.contains(document.activeElement))).toBe(true); }
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(name).toHaveValue('QA保留草稿');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '放弃修改' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('sidebar version button checks for updates on startup and opens AboutModal', async ({ page }) => {
  await mockBridge(page);
  await page.addInitScript((ver) => {
    const w = window as any;
    w.__qa.updateResult = {
      status: 'update-available',
      currentVersion: ver,
      latestVersion: '9.9.0',
      updateAvailable: true,
      releaseName: 'v9.9.0',
      releaseNotes: '## 新特性\n- 启动自动更新检测',
      releaseUrl: 'https://github.com/Dipsy233/ClawMinions/releases/tag/v9.9.0',
      publishedAt: '2026-12-17T00:00:00Z',
      assets: [
        {
          name: 'ClawMinions_9.9.0_x64-setup.exe',
          downloadUrl: 'https://github.com/Dipsy233/ClawMinions/releases/download/v9.9.0/ClawMinions_9.9.0_x64-setup.exe',
          size: 15 * 1024 * 1024,
        },
      ],
      checkedAt: '2026-12-17T00:00:00Z',
    };
  }, DESKTOP_APP_VERSION);
  await page.goto('/');
  const versionBtn = page.locator('.nav-dock').getByRole('button', { name: /发现新版本 v9\.9\.0/ });
  await expect(versionBtn).toBeVisible();
  await expect(versionBtn.locator('.dock-dot')).toBeVisible();
  await versionBtn.click();

  const dialog = page.getByRole('dialog', { name: '版本信息与更新' });
  await expect(dialog).toBeVisible();
  const brandFlag = dialog.locator('.about-brand-icon .brand-flag-img');
  await expect(brandFlag).toHaveAttribute('src', /brand-flag[^"\s]*\.png/);
  await expect.poll(() => brandFlag.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
  await expect(dialog).toContainText(`v${DESKTOP_APP_VERSION}`);
  await expect(dialog).toContainText('发现新版本 v9.9.0');
  await expect(dialog).toContainText('启动自动更新检测');
  await expect(dialog).toContainText('clawminions update');
  await expect(dialog).toContainText('Dipsy233/ClawMinions');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});
