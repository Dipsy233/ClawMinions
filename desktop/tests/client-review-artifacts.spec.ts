import { test, expect, type Page } from '@playwright/test';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './helpers/bundle.mjs';

type FileRow = { path: string; op?: 'A' | 'M' | 'D'; additions?: number; deletions?: number };
declare global {
  interface Window {
    __artifactReview: {
      requests: Array<{ resolve(rows: FileRow[]): void; reject(error: Error): void }>;
      readPaths: string[];
      refresh(): void;
    };
  }
}

let fixture: string;
test.beforeAll(async () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  // Bundle only the component in memory: no mobile/dist writes or LAN/server timing.
  const result = await build({
    absWorkingDir: root,
    stdin: {
      resolveDir: root,
      sourcefile: 'client-review-artifacts.tsx',
      loader: 'tsx',
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { initialView } from './src/presentation/view/index.ts';
        import { ArtifactsPanel } from './mobile/src/components/ArtifactsPanel.tsx';
        let view = initialView();
        const requests = [];
        const readPaths = [];
        const listFiles = () => new Promise((resolve, reject) => requests.push({ resolve, reject }));
        const readFile = async path => {
          readPaths.push(path);
          return { path, size: 15, content: 'preview content' };
        };
        const root = createRoot(document.getElementById('root'));
        const render = () => root.render(<ArtifactsPanel view={view} listFiles={listFiles}
          readFile={readFile} onBack={() => {}} />);
        window.__artifactReview = { requests, readPaths, refresh() {
          view = { ...view, seq: view.seq + 1 };
          render();
        } };
        render();
      `,
    },
    alias: {
      '@claw-view': resolve(root, 'src/presentation/view/index.ts'),
      '@claw-web': resolve(root, 'src/presentation/web'),
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  fixture = result.outputFiles![0].text;
});

async function mount(page: Page) {
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: fixture });
  await expect.poll(() => page.evaluate(() => window.__artifactReview.requests.length)).toBe(1);
}

async function succeed(page: Page, index: number, rows: FileRow[]) {
  await page.evaluate(({ index, rows }) => window.__artifactReview.requests[index].resolve(rows), { index, rows });
}

async function fail(page: Page, index: number, message: string) {
  await page.evaluate(({ index, message }) => window.__artifactReview.requests[index].reject(new Error(message)), { index, message });
}

async function refresh(page: Page, count: number) {
  await page.evaluate(() => window.__artifactReview.refresh());
  await expect.poll(() => page.evaluate(() => window.__artifactReview.requests.length)).toBe(count);
}

test('mobile artifacts distinguish directory loading and failure from a successful empty list', async ({ page }) => {
  await mount(page);
  await expect(page.getByRole('status')).toHaveText('正在加载文件列表…');
  await expect(page.getByText('暂无变更文件', { exact: true })).toHaveCount(0);
  await fail(page, 0, '目录连接中断');
  await expect(page.getByRole('alert')).toContainText('加载文件列表失败：目录连接中断');
  await expect(page.getByRole('status')).toHaveCount(0);
  await expect(page.getByText('暂无变更文件', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: '重试加载文件列表' }).click();
  await expect.poll(() => page.evaluate(() => window.__artifactReview.requests.length)).toBe(2);
  await expect(page.getByRole('status')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await succeed(page, 1, []);
  await expect(page.getByText('暂无变更文件', { exact: true })).toBeVisible();
  await expect(page.getByRole('status')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('mobile artifacts retain a visibly incomplete old list and keep preview errors independent', async ({ page }) => {
  await mount(page);
  await succeed(page, 0, [{ path: 'src/previous.ts', op: 'M', additions: 2 }]);
  const previous = page.getByRole('button').filter({ hasText: 'previous.ts' });
  await expect(previous).toBeVisible();
  await refresh(page, 2);
  await fail(page, 1, '目录暂时不可用');
  await expect(page.getByRole('alert')).toContainText('当前列表可能不完整');
  await expect(previous).toBeVisible();

  await previous.click();
  await expect(page.locator('.preview-code')).toHaveText('preview content');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__artifactReview.readPaths)).toEqual(['src/previous.ts']);
  await page.getByRole('button', { name: '返回', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('目录暂时不可用');
  await page.getByRole('button', { name: '重试加载文件列表' }).click();
  await expect.poll(() => page.evaluate(() => window.__artifactReview.requests.length)).toBe(3);
  await succeed(page, 2, [{ path: 'src/current.ts', op: 'A' }]);
  await expect(page.getByRole('button').filter({ hasText: 'current.ts' })).toBeVisible();
  await expect(previous).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('mobile artifacts ignore stale directory successes and failures after a newer refresh', async ({ page }) => {
  await mount(page);
  await refresh(page, 2);
  await succeed(page, 1, [{ path: 'newest.ts' }]);
  const newest = page.getByRole('button').filter({ hasText: 'newest.ts' });
  await expect(newest).toBeVisible();
  await fail(page, 0, '过期目录错误');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(newest).toBeVisible();

  await refresh(page, 3);
  await refresh(page, 4);
  await succeed(page, 3, [{ path: 'newest.ts' }]);
  await expect(page.getByRole('status')).toHaveCount(0);
  await succeed(page, 2, [{ path: 'obsolete.ts' }]);
  await expect(newest).toBeVisible();
  await expect(page.getByRole('button').filter({ hasText: 'obsolete.ts' })).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
});
