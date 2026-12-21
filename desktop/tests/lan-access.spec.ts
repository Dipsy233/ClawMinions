import { test, expect } from '@playwright/test';
import { mockBridge, activateMockRun } from './mockBridge';

test('phone dialog distinguishes a temporary port, retains stopped grants and revokes while offline', async ({ page }) => {
  const host = '192.168.10.8';
  const saved = {
    enabled: false, addresses: [], interfaces: [{ name: 'Wi-Fi', address: host }],
    endpoints: [{ id: 'endpoint-1', host, port: 43125, addresses: [] }],
    clients: [{ id: 'phone', name: 'QA phone', pairedAt: Date.now(), expiresAt: null }],
  };
  const active = {
    ...saved, enabled: true, addresses: [`http://${host}:53500`],
    endpoints: [{ id: 'endpoint-1', host, port: 53500, preferredPort: 43125,
      addresses: [`http://${host}:53500`], pairing: { code: '1234', expiresAt: Date.now() + 300000 } }],
  };
  await mockBridge(page, { rpcResults: {
    getLanStatus: active, stopLan: saved, revokeLanClient: { ...saved, clients: [] },
  } });
  await page.goto('/');
  await activateMockRun(page);
  await page.getByRole('button', { name: '手机连接', exact: true }).click();
  const panel = page.locator('.lan-access-dialog');
  await expect(panel.getByText(/端口 43125 被占用/)).toBeVisible();
  await expect(panel.getByText(/长期授权/)).toBeVisible();
  await panel.getByRole('button', { name: '关闭局域网访问' }).click();
  await expect(panel.getByRole('combobox')).toHaveValue(host);
  await expect(panel.getByLabel('端口', { exact: true })).toHaveValue('43125');
  await expect(panel.getByLabel('配对码', { exact: true })).toHaveValue('');
  await expect(panel.getByText('QA phone')).toBeVisible();
  await panel.getByRole('button', { name: '撤销配对' }).click();
  await panel.getByRole('button', { name: '确认撤销' }).click();
  await expect(panel.getByText('QA phone')).toHaveCount(0);
});
