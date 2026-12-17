import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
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
} from '../shared/update.js';

const execFileAsync = promisify(execFile);

export interface CliUpdateOptions {
  checkOnly?: boolean;
  force?: boolean;
  currentVersion?: string;
  apiUrl?: string;
  installDir?: string;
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

function escapePowerShellLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

async function extractArchive(archivePath: string, destDir: string, platform: NodeJS.Platform): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const lower = archivePath.toLowerCase();
  if (lower.endsWith('.zip')) {
    if (platform === 'win32') {
      try {
        await execFileAsync('tar', ['-xf', archivePath, '-C', destDir], { windowsHide: true, timeout: 120_000 });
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
): Promise<number> {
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
    return buf.length;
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
    return 1;
  }

  const installDir = resolveCliInstallDir(options.installDir);
  const workDir = await mkdtemp(join(tmpdir(), 'clawminions-update-'));
  try {
    const archivePath = join(workDir, basename(asset.name));
    const extractDir = join(workDir, 'extracted');

    const sizeHint = asset.size > 0 ? ` (${formatBytes(asset.size)})` : '';
    out.write(`↓ 正在下载 ${asset.name}${sizeHint}…\n`);
    const downloadedBytes = await downloadAsset(asset, archivePath, fetchFn, currentVersion);
    out.write(`✓ 下载完成 (${formatBytes(downloadedBytes)})，正在解压安装到 ${installDir}…\n`);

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
