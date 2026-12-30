import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import {
  APP_VERSION,
  GITHUB_REPO_URL,
  checkForUpdates,
  compareVersions,
  isNewerVersion,
  selectReleaseAsset,
  shouldAutoCheckUpdates,
} from '../../src/shared/update.js';
import { parseCliArgs } from '../../src/cli/args.js';
import { runCliUpdate } from '../../src/cli/update.js';
import { resolveSkin, Store, stripAnsi } from '../../src/tui/index.js';
import { runInlineApp } from '../../src/tui/ui/inline.js';
import type { RunSource } from '../../src/tui/source/types.js';

function createMemoryWriter(): { stream: Pick<NodeJS.WriteStream, 'write'>; read: () => string } {
  let buf = '';
  return {
    stream: {
      write(chunk: string | Uint8Array): boolean {
        buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      },
    } as Pick<NodeJS.WriteStream, 'write'>,
    read: () => buf,
  };
}

test('semver comparison, auto-check flags, and platform release asset selection', () => {
  assert.equal(compareVersions('0.2.0', '0.1.0'), 1);
  assert.equal(compareVersions('v0.1.0', '0.1.0'), 0);
  assert.equal(compareVersions('0.1.0', '0.1.1'), -1);
  assert.equal(compareVersions('1.0.0', '1.0.0-beta.2'), 1);
  assert.equal(compareVersions('1.0.0-beta.2', '1.0.0-beta.1'), 1);
  assert.equal(isNewerVersion('v0.1.1', '0.1.0'), true);
  assert.equal(isNewerVersion('0.1.0', '0.1.0'), false);

  assert.equal(shouldAutoCheckUpdates({}), true);
  assert.equal(shouldAutoCheckUpdates({ CLAWMINIONS_NO_UPDATE_CHECK: '1' }), false);
  assert.equal(shouldAutoCheckUpdates({ CI: 'true' }), false);

  const assets = [
    { name: 'clawminions-v0.2.0-windows-x64.zip', downloadUrl: 'https://example.invalid/cli-win.zip', size: 100 },
    { name: 'clawminions-v0.2.0-darwin-arm64.tar.gz', downloadUrl: 'https://example.invalid/cli-mac.tar.gz', size: 100 },
    { name: 'clawminions-v0.2.0-linux-x64.tar.gz', downloadUrl: 'https://example.invalid/cli-linux.tar.gz', size: 100 },
    { name: 'ClawMinions_0.2.0_x64-setup.exe', downloadUrl: 'https://example.invalid/desk-win-setup.exe', size: 200 },
    { name: 'clawminions-desktop-v0.2.0-windows-x64.zip', downloadUrl: 'https://example.invalid/desk-win.zip', size: 200 },
    { name: 'clawminions-desktop-v0.2.0-darwin-arm64.dmg', downloadUrl: 'https://example.invalid/desk-mac.dmg', size: 200 },
    { name: 'clawminions-desktop-v0.2.0-linux-x64.AppImage', downloadUrl: 'https://example.invalid/desk-lin.AppImage', size: 200 },
  ];
  assert.equal(selectReleaseAsset(assets, 'cli', 'win32', 'x64')?.name, 'clawminions-v0.2.0-windows-x64.zip');
  assert.equal(selectReleaseAsset(assets, 'cli', 'darwin', 'arm64')?.name, 'clawminions-v0.2.0-darwin-arm64.tar.gz');
  assert.equal(selectReleaseAsset(assets, 'cli', 'linux', 'x64')?.name, 'clawminions-v0.2.0-linux-x64.tar.gz');
  assert.equal(selectReleaseAsset(assets, 'desktop', 'win32', 'x64')?.name, 'ClawMinions_0.2.0_x64-setup.exe');
  assert.equal(selectReleaseAsset(assets, 'desktop', 'darwin', 'arm64')?.name, 'clawminions-desktop-v0.2.0-darwin-arm64.dmg');
  assert.equal(selectReleaseAsset(assets, 'desktop', 'linux', 'x64')?.name, 'clawminions-desktop-v0.2.0-linux-x64.AppImage');

  const parsed = parseCliArgs(['update', '--check', '--force']);
  assert.equal(parsed.mode, 'update');
  assert.equal(parsed.checkOnly, true);
  assert.equal(parsed.force, true);
});

test('checkForUpdates handles 404 not-published, up-to-date, update-available, and errors gracefully', async () => {
  const notPub = await checkForUpdates({
    currentVersion: '0.1.0',
    fetchImpl: async () => new Response('Not Found', { status: 404, statusText: 'Not Found' }),
  });
  assert.equal(notPub.status, 'not-published');
  assert.equal(notPub.updateAvailable, false);
  assert.equal(notPub.releaseUrl, `${GITHUB_REPO_URL}/releases`);

  const upToDate = await checkForUpdates({
    currentVersion: '0.1.0',
    fetchImpl: async () => new Response(JSON.stringify({ tag_name: 'v0.1.0', html_url: `${GITHUB_REPO_URL}/releases/tag/v0.1.0`, assets: [] }), { status: 200 }),
  });
  assert.equal(upToDate.status, 'up-to-date');
  assert.equal(upToDate.updateAvailable, false);
  assert.equal(upToDate.latestVersion, '0.1.0');

  const avail = await checkForUpdates({
    currentVersion: '0.1.0',
    fetchImpl: async () => new Response(JSON.stringify({
      tag_name: 'v0.2.0',
      name: 'Release v0.2.0',
      body: '## Highlights\n- Added auto update',
      html_url: `${GITHUB_REPO_URL}/releases/tag/v0.2.0`,
      published_at: '2026-12-17T00:00:00Z',
      assets: [{ name: 'clawminions-v0.2.0-windows-x64.zip', browser_download_url: 'https://example.invalid/a.zip', size: 1234 }],
    }), { status: 200 }),
  });
  assert.equal(avail.status, 'update-available');
  assert.equal(avail.updateAvailable, true);
  assert.equal(avail.latestVersion, '0.2.0');
  assert.equal(avail.assets.length, 1);

  const failed = await checkForUpdates({
    currentVersion: '0.1.0',
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(failed.status, 'error');
  assert.equal(failed.updateAvailable, false);
  assert.match(failed.error ?? '', /ECONNREFUSED/);
});

test('runCliUpdate handles not-published, --check, and full archive download + install via local HTTP server', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'claw-update-test-')));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Not published yet (404)
  const out404 = createMemoryWriter();
  const err404 = createMemoryWriter();
  const code404 = await runCliUpdate({
    currentVersion: '0.1.0',
    fetchImpl: async () => new Response('Not Found', { status: 404 }),
    stdout: out404.stream,
    stderr: err404.stream,
  });
  assert.equal(code404, 0);
  assert.match(out404.read(), /Dipsy233\/ClawMinions/);
  assert.equal(err404.read(), '');

  // 2. Build a real platform archive to serve from a local HTTP server
  const stageDir = join(dir, 'stage');
  await mkdir(join(stageDir, 'runtime'), { recursive: true });
  await writeFile(join(stageDir, 'runtime', 'clawminions.mjs'), 'console.log("updated-v0.2.0");\n', 'utf8');
  await writeFile(join(stageDir, 'README.md'), '# Updated v0.2.0\n', 'utf8');

  const isWin = process.platform === 'win32';
  const platTag = isWin ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux';
  const archTag = process.arch === 'arm64' ? 'arm64' : 'x64';
  const archiveName = `clawminions-v0.2.0-${platTag}-${archTag}.${isWin ? 'zip' : 'tar.gz'}`;
  const archiveFile = join(dir, archiveName);

  if (isWin) {
    try {
      execFileSync('tar', ['-a', '-cf', archiveFile, '-C', stageDir, '.'], { windowsHide: true });
    } catch {
      execFileSync('powershell', [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${stageDir}\\*' -DestinationPath '${archiveFile}' -Force`,
      ], { windowsHide: true });
    }
  } else {
    execFileSync('tar', ['-czf', archiveFile, '-C', stageDir, '.']);
  }
  const archiveBytes = await readFile(archiveFile);
  const checksumText = `${createHash('sha256').update(archiveBytes).digest('hex')}  ${archiveName}\n`;

  const server = createServer((req, res) => {
    const addr = server.address();
    const port = addr && typeof addr !== 'string' ? addr.port : 0;
    if (req.url === '/releases/latest') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        tag_name: 'v0.2.0',
        name: 'v0.2.0',
        body: '- Self-update support',
        html_url: `${GITHUB_REPO_URL}/releases/tag/v0.2.0`,
        assets: [
          {
            name: 'SHA256SUMS.txt',
            browser_download_url: `http://127.0.0.1:${port}/assets/SHA256SUMS.txt`,
            size: Buffer.byteLength(checksumText),
          },
          {
            name: archiveName,
            browser_download_url: `http://127.0.0.1:${port}/assets/${archiveName}`,
            size: archiveBytes.length,
          },
        ],
      }));
      return;
    }
    if (req.url === '/assets/SHA256SUMS.txt') {
      res.end(checksumText);
      return;
    }
    if (req.url === `/assets/${archiveName}`) {
      res.setHeader('content-type', 'application/octet-stream');
      res.end(archiveBytes);
      return;
    }
    res.statusCode = 404;
    res.end('Not found');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const apiUrl = `http://127.0.0.1:${address.port}/releases/latest`;

  // 2a. --check mode reports update without installing
  const installDir = join(dir, 'installed-bin');
  const outCheck = createMemoryWriter();
  const errCheck = createMemoryWriter();
  const codeCheck = await runCliUpdate({
    checkOnly: true,
    currentVersion: '0.1.0',
    apiUrl,
    installDir,
    stdout: outCheck.stream,
    stderr: errCheck.stream,
  });
  assert.equal(codeCheck, 0, errCheck.read());
  assert.match(outCheck.read(), /v0\.1\.0 → v0\.2\.0/);
  assert.match(outCheck.read(), /clawminions update/);

  // 2b. Full update downloads, extracts, and installs files
  const outInstall = createMemoryWriter();
  const errInstall = createMemoryWriter();
  const codeInstall = await runCliUpdate({
    currentVersion: '0.1.0',
    apiUrl,
    installDir,
    stdout: outInstall.stream,
    stderr: errInstall.stream,
  });
  assert.equal(codeInstall, 0, errInstall.read());
  assert.match(outInstall.read(), /已更新至 v0\.2\.0/);
  assert.equal(await readFile(join(installDir, 'runtime', 'clawminions.mjs'), 'utf8'), 'console.log("updated-v0.2.0");\n');
  assert.equal(await readFile(join(installDir, 'README.md'), 'utf8'), '# Updated v0.2.0\n');
});

test('inline TUI shows startup update notice and responds to /update command without network access', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-tui-update-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let checkCalls = 0;
  const source: RunSource = {
    label: 'test',
    workspace: dir,
    appVersion: APP_VERSION,
    start: async () => {},
    stop: () => {},
    checkForUpdates: async () => {
      checkCalls++;
      return {
        status: 'update-available',
        currentVersion: APP_VERSION,
        latestVersion: '0.9.0',
        updateAvailable: true,
        releaseUrl: `${GITHUB_REPO_URL}/releases/tag/v0.9.0`,
        assets: [],
        checkedAt: new Date().toISOString(),
      };
    },
  };

  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  let captured = '';
  const stdout = new Writable({
    write(chunk, _enc, cb) {
      captured += chunk.toString();
      cb();
    },
  }) as unknown as NodeJS.WriteStream;
  Object.defineProperty(stdout, 'columns', { value: 100, configurable: true });
  Object.defineProperty(stdout, 'rows', { value: 30, configurable: true });

  const prevNoUpdate = process.env.CLAWMINIONS_NO_UPDATE_CHECK;
  const prevCi = process.env.CI;
  delete process.env.CLAWMINIONS_NO_UPDATE_CHECK;
  delete process.env.CI;
  t.after(() => {
    if (prevNoUpdate !== undefined) process.env.CLAWMINIONS_NO_UPDATE_CHECK = prevNoUpdate;
    if (prevCi !== undefined) process.env.CI = prevCi;
  });

  const skin = resolveSkin({ language: 'zh', style: 'plain', theme: 'reef' }, { WT_SESSION: '1' });
  const store = new Store({}, 10);
  const runPromise = runInlineApp({ store, source, initialSkin: skin, persist: false, io: { stdin, stdout } });

  await new Promise(r => setTimeout(r, 40));
  stdin.emit('data', Buffer.from('/update\r'));
  await new Promise(r => setTimeout(r, 40));
  stdin.emit('data', Buffer.from('/exit\r'));
  await runPromise;

  const plain = stripAnsi(captured);
  assert.ok(checkCalls >= 2, `expected startup check + /update check, got ${checkCalls}`);
  const escapedVersion = APP_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(plain, new RegExp(`v${escapedVersion}`));
  assert.match(plain, /发现新版本 v0\.9\.0/);
  assert.match(plain, /clawminions update/);
});
