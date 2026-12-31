import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { getGlobalClawDir } from '../config/index.js';
import {
  APP_VERSION,
  GITHUB_REPO_URL,
  checkForUpdates,
  mapPlatformTag,
  selectReleaseAsset,
  type ReleaseAssetInfo,
} from '../updates/index.js';

const execFileAsync = promisify(execFile);

export interface CliUpdateOptions {
  checkOnly?: boolean;
  force?: boolean;
  currentVersion?: string;
  apiUrl?: string;
  installDir?: string;
  /** Defaults to detecting a standard npm installation from the real CLI entry path. */
  channel?: 'npm' | 'archive';
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  stdout?: Pick<NodeJS.WriteStream, 'write'>;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
}

function isSameOrInside(child: string, parent: string): boolean {
  const c = resolve(child).replace(/[\\/]+$/, '');
  const p = resolve(parent).replace(/[\\/]+$/, '');
  if (process.platform === 'win32') {
    const cl = c.toLowerCase();
    const pl = p.toLowerCase();
    return cl === pl || cl.startsWith(`${pl}\\`);
  }
  return c === p || c.startsWith(`${p}/`);
}

function isInsideSourceRepo(dir: string): boolean {
  let cur = resolve(dir);
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(cur, '.git')) && existsSync(join(cur, 'package.json'))) return true;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

export function resolveCliInstallDir(explicitDir?: string): string {
  if (explicitDir) return resolve(explicitDir);

  const globalBin = join(getGlobalClawDir(), 'bin');
  const scriptPath = process.argv[1] ? resolve(process.argv[1]) : '';
  const exeDir = dirname(resolve(process.execPath));

  // Bundled standalone layout: <installDir>/runtime/clawminions.mjs
  if (scriptPath && basename(scriptPath) === 'clawminions.mjs' && basename(dirname(scriptPath)) === 'runtime') {
    const candidate = dirname(dirname(scriptPath));
    if (!isInsideSourceRepo(candidate)) return candidate;
  }

  // Installed directly inside ~/.clawminions/bin
  if (scriptPath && isSameOrInside(scriptPath, globalBin)) {
    return globalBin;
  }

  // Standalone native binary (e.g. bun --compile) outside a git checkout
  const exeBase = basename(process.execPath).toLowerCase();
  if ((exeBase === 'clawminions' || exeBase === 'clawminions.exe') && !isInsideSourceRepo(exeDir)) {
    return exeDir;
  }

  return globalBin;
}

export function resolveCliUpdateChannel(scriptPath = process.argv[1] ?? ''): 'npm' | 'archive' {
  if (!scriptPath) return 'archive';
  let entryPath = resolve(scriptPath);
  try { entryPath = realpathSync(entryPath); } catch { /* The path may no longer exist. */ }
  const normalized = entryPath.replace(/\\/g, '/');
  return /(?:^|\/)node_modules\/clawminions\/dist\/(?:bundle\/clawminions\.mjs|cli\/index\.js)$/i.test(normalized)
    ? 'npm' : 'archive';
}

/** Read exactly one checksum for this asset from the release's published sha256sum manifest. */
export function parseReleaseChecksum(manifest: string, assetName: string): string {
  const matches = manifest.split(/\r?\n/).flatMap(line => {
    const match = /^([a-fA-F0-9]{64}) [ *](.+)$/.exec(line);
    return match && (match[2] === assetName || match[2] === `./${assetName}`) ? [match[1]!.toLowerCase()] : [];
  });
  if (matches.length !== 1) {
    throw new Error(`SHA256SUMS.txt must contain exactly one valid SHA-256 checksum for ${assetName}`);
  }
  return matches[0]!;
}

function escapePowerShellLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

async function extractArchive(archivePath: string, destDir: string, platform: NodeJS.Platform): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const lower = archivePath.toLowerCase();
  if (lower.endsWith('.zip')) {
    if (platform === 'win32') {
      try {
        // Git Bash's GNU tar can shadow the ZIP-capable system tar.
        const tar = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar.exe';
        await execFileAsync(tar, ['-xf', archivePath, '-C', destDir], { windowsHide: true, timeout: 120_000 });
      } catch {
        const cmd = `Expand-Archive -LiteralPath '${escapePowerShellLiteral(archivePath)}' -DestinationPath '${escapePowerShellLiteral(destDir)}' -Force`;
        await execFileAsync('powershell', ['-NoProfile', '-Command', cmd], { windowsHide: true, timeout: 120_000 });
      }
    } else {
      await execFileAsync('unzip', ['-o', '-q', archivePath, '-d', destDir], { timeout: 120_000 });
    }
    return;
  }
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    await execFileAsync('tar', ['-xzf', archivePath, '-C', destDir], { windowsHide: true, timeout: 120_000 });
    return;
  }
  throw new Error(`Unsupported release archive format: ${basename(archivePath)}`);
}

async function resolveExtractedRoot(extractDir: string): Promise<string> {
  const entries = await readdir(extractDir, { withFileTypes: true });
  if (entries.length === 1 && entries[0]!.isDirectory()) {
    return join(extractDir, entries[0]!.name);
  }
  return extractDir;
}

async function cleanupOldBackups(dir: string): Promise<void> {
  if (!existsSync(dir)) return;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await cleanupOldBackups(full);
    } else if (entry.name.endsWith('.old')) {
      await rm(full, { force: true }).catch(() => {});
    }
  }
}

async function copyFileReplacingLocked(src: string, dest: string, platform: NodeJS.Platform): Promise<void> {
  try {
    await copyFile(src, dest);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
    if (platform === 'win32' && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && existsSync(dest)) {
      const backup = `${dest}.old`;
      await rm(backup, { force: true }).catch(() => {});
      await rename(dest, backup);
      await copyFile(src, dest);
      return;
    }
    throw err;
  }
}

async function syncDirectoryContents(srcDir: string, destDir: string, platform: NodeJS.Platform): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    if (entry.isDirectory()) {
      await syncDirectoryContents(srcPath, destPath, platform);
    } else if (entry.isFile()) {
      await copyFileReplacingLocked(srcPath, destPath, platform);
      if (platform !== 'win32') {
        const srcStat = await stat(srcPath).catch(() => undefined);
        const isLauncher = entry.name === 'clawminions' || entry.name === 'node';
        if (isLauncher || (srcStat && (srcStat.mode & 0o111) !== 0)) {
          await chmod(destPath, 0o755).catch(() => {});
        }
      }
    }
  }
}

async function downloadAsset(
  asset: ReleaseAssetInfo,
  destPath: string,
  fetchFn: typeof fetch,
  currentVersion: string,
): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180_000);
  try {
    const res = await fetchFn(asset.downloadUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': `ClawMinions/${currentVersion}`,
        Accept: 'application/octet-stream',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Download failed: HTTP ${res.status} ${res.statusText || ''}`.trim());
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) {
      throw new Error(`Downloaded asset "${asset.name}" is empty`);
    }
    await writeFile(destPath, buf);
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function runCliUpdate(options: CliUpdateOptions = {}): Promise<number> {
  const out = options.stdout ?? process.stdout;
  const errOut = options.stderr ?? process.stderr;
  const currentVersion = options.currentVersion ?? APP_VERSION;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const channel = options.channel ?? resolveCliUpdateChannel();

  if (channel === 'npm') {
    out.write(`ClawMinions v${currentVersion} — 当前使用 npm 安装渠道；不会覆盖为免安装归档。\n`);
    out.write('检查 npm 版本: npm view clawminions version\n');
    out.write('全局安装请运行: npm install -g clawminions@latest\n');
    out.write('项目本地安装请省略 -g；npx 用户可运行 npx clawminions@latest。\n');
    return 0;
  }

  out.write(`ClawMinions v${currentVersion} — 正在检查更新…\n`);

  const check = await checkForUpdates({
    currentVersion,
    apiUrl: options.apiUrl,
    fetchImpl: fetchFn,
    timeoutMs: 10_000,
  });

  if (check.status === 'not-published') {
    out.write(`当前版本: v${check.currentVersion}\n`);
    out.write(`GitHub 仓库 (${GITHUB_REPO_URL}) 尚未发布正式 Release 版本。\n`);
    return 0;
  }

  if (check.status === 'error') {
    errOut.write(`✗ 检查更新失败: ${check.error ?? '未知错误'}\n`);
    errOut.write(`  请检查网络连接，或手动访问: ${check.releaseUrl}\n`);
    return 1;
  }

  const latestVersion = check.latestVersion ?? check.currentVersion;
  if (!check.updateAvailable && !options.force) {
    out.write(`✓ 当前已是最新版本 (v${check.currentVersion})\n`);
    return 0;
  }

  if (check.updateAvailable) {
    out.write(`↑ 发现新版本: v${check.currentVersion} → v${latestVersion}\n`);
  } else {
    out.write(`↻ 强制重新安装版本: v${latestVersion}\n`);
  }
  out.write(`  发布页: ${check.releaseUrl}\n`);

  if (check.releaseNotes) {
    const snippet = check.releaseNotes.split(/\r?\n/).slice(0, 8).join('\n');
    out.write(`\n更新说明:\n${snippet}\n\n`);
  }

  if (options.checkOnly) {
    if (check.updateAvailable) {
      out.write(`运行 "clawminions update" 即可自动更新。\n`);
    }
    return 0;
  }

  const asset = selectReleaseAsset(check.assets, 'cli', platform, arch);
  if (!asset) {
    const { targetTag } = mapPlatformTag(platform, arch);
    errOut.write(`! 未在 v${latestVersion} 的 Release 资产中找到适用于 ${targetTag} 的 CLI 安装包。\n`);
    errOut.write(`  请前往发布页手动下载: ${check.releaseUrl}\n`);
    errOut.write('  或另选 npm 渠道: npm install -g clawminions@latest（本命令不会自动切换渠道）。\n');
    return 1;
  }

  const checksumAsset = check.assets.find(candidate => candidate.name === 'SHA256SUMS.txt');
  if (!checksumAsset) {
    errOut.write(`✗ Release 缺少 SHA256SUMS.txt，拒绝安装未校验的归档。请访问: ${check.releaseUrl}\n`);
    return 1;
  }

  const installDir = resolveCliInstallDir(options.installDir);
  const workDir = await mkdtemp(join(tmpdir(), 'clawminions-update-'));
  try {
    const archivePath = join(workDir, basename(asset.name));
    const extractDir = join(workDir, 'extracted');

    const sizeHint = asset.size > 0 ? ` (${formatBytes(asset.size)})` : '';
    const checksumBytes = await downloadAsset(checksumAsset, join(workDir, 'SHA256SUMS.txt'), fetchFn, currentVersion);
    const expectedChecksum = parseReleaseChecksum(checksumBytes.toString('utf8'), asset.name);
    out.write(`↓ 正在下载 ${asset.name}${sizeHint}…\n`);
    const archiveBytes = await downloadAsset(asset, archivePath, fetchFn, currentVersion);
    const actualChecksum = createHash('sha256').update(archiveBytes).digest('hex');
    if (actualChecksum !== expectedChecksum) {
      throw new Error(`SHA-256 checksum mismatch for ${asset.name}; refusing to install`);
    }
    out.write(`✓ SHA-256 校验通过 (${formatBytes(archiveBytes.length)})，正在解压安装到 ${installDir}…\n`);

    await extractArchive(archivePath, extractDir, platform);
    const extractedRoot = await resolveExtractedRoot(extractDir);

    await cleanupOldBackups(installDir);
    await syncDirectoryContents(extractedRoot, installDir, platform);

    out.write(`✓ ClawMinions 已更新至 v${latestVersion} (${installDir})\n`);
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errOut.write(`✗ 自动更新失败: ${message}\n`);
    errOut.write(`  请尝试手动下载更新: ${check.releaseUrl}\n`);
    return 1;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
