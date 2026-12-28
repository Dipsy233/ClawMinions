#!/usr/bin/env node
/**
 * One-command packaging script for ClawMinions Desktop (Tauri v2).
 *
 * Usage:
 *   node desktop/scripts/package/build-desktop.mjs                  # Portable folder + ZIP (embeds Node runtime)
 *   node desktop/scripts/package/build-desktop.mjs --no-embed-node  # Slim portable build (~10MB, uses system node)
 *   node desktop/scripts/package/build-desktop.mjs --installer      # Also build OS installer (NSIS on Windows)
 *   node desktop/scripts/package/build-desktop.mjs --no-archive     # Skip creating .zip / .tar.gz archive
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeInputsHash, isCacheHit, writeCacheStamp } from '../../../scripts/package/build-cache.mjs';

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoRoot = resolve(desktopDir, '..');
const pkg = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf8'));
const version = pkg.version || '0.1.0';

const args = process.argv.slice(2);
const embedNode = !args.includes('--no-embed-node');
const buildInstaller = args.includes('--installer') || args.includes('--all');
const skipArchive = args.includes('--no-archive');
const forceBuild = args.includes('--force');

const platformName =
  process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux';
const archName = process.arch === 'arm64' ? 'arm64' : 'x64';
const targetTag = `${platformName}-${archName}`;

const releaseRoot = join(repoRoot, 'release');
const stageDir = join(releaseRoot, `clawminions-desktop-${targetTag}`);
const resDir = join(desktopDir, 'src-tauri', 'resources');
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function runStep(title, cmd, cmdArgs, cwd = desktopDir) {
  process.stdout.write(`\n==> ${title}\n`);
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
  const res = isWinCmd
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', cmd, ...cmdArgs], { cwd, stdio: 'inherit' })
    : spawnSync(cmd, cmdArgs, { cwd, stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`Step failed (${title}) with exit code ${res.status ?? 'unknown'}`);
  }
}

// 1. Ensure desktop dependencies are installed
if (!existsSync(join(desktopDir, 'node_modules'))) {
  runStep('安装 desktop 前端依赖', npmCmd, ['install'], desktopDir);
}

// 2. Stage bundled runtime resources (clawminions-sdk.mjs + bridge/server.mjs + optional node.exe)
runStep(
  `打包运行时资源 (embedNode=${embedNode})`,
  process.execPath,
  [
    join(desktopDir, 'scripts', 'build', 'prepare-resources.mjs'),
    ...(embedNode ? [] : ['--no-embed-node']),
    ...(forceBuild ? ['--force'] : []),
  ],
  desktopDir,
);

// 3. Smoke-test the staged standalone bridge before compiling Rust
process.stdout.write('\n==> 验证打包后的独立桥接运行正常\n');
const stagedNode = embedNode
  ? join(resDir, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node')
  : process.execPath;
const stagedBridge = join(resDir, 'bridge', 'server.mjs');
const smokeScript = `
const { spawn } = require('node:child_process');
const child = spawn(${JSON.stringify(stagedNode)}, [${JSON.stringify(stagedBridge)}, '--workspace', ${JSON.stringify(repoRoot)}], {
  stdio: ['pipe', 'pipe', 'pipe'],
});
let buf = '';
let errBuf = '';
let ok = false;
child.stderr.on('data', d => { errBuf += d.toString(); });
child.stdout.on('data', d => {
  buf += d.toString();
  const lines = buf.split('\\n');
  buf = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'ready') {
      ok = true;
      child.stdin.write(JSON.stringify({ id: '1', method: 'shutdown' }) + '\\n');
    }
  }
});
child.on('exit', code => {
  if (!ok || code !== 0) {
    if (errBuf.trim()) process.stderr.write(errBuf);
    process.exit(1);
  }
  process.exit(0);
});
setTimeout(() => {
  if (errBuf.trim()) process.stderr.write(errBuf);
  child.kill();
  process.exit(1);
}, 8000);
`;
const smoke = spawnSync(process.execPath, ['-e', smokeScript], { stdio: 'inherit' });
if (smoke.status !== 0) {
  throw new Error('Staged desktop bridge smoke test failed');
}
process.stdout.write('   ✓ 独立桥接烟测通过\n');

// 4. Build production frontend (tsc + vite build, cache-aware)
runStep(
  '构建前端生产产物 (Vite)',
  process.execPath,
  [join(desktopDir, 'scripts', 'build', 'build-frontend.mjs'), ...(forceBuild ? ['--force'] : [])],
  desktopDir,
);

const finalExeName = process.platform === 'win32' ? 'ClawMinions.exe' : 'ClawMinions';
const archiveBase = `clawminions-desktop-v${version}-${targetTag}${embedNode ? '' : '-slim'}`;
const expectedArchivePath = skipArchive
  ? ''
  : join(releaseRoot, `${archiveBase}.${process.platform === 'win32' ? 'zip' : 'tar.gz'}`);

const desktopStamp = join(repoRoot, '.clawminions-cache', `desktop-${targetTag}.json`);
const desktopHash = computeInputsHash(
  repoRoot,
  [
    'desktop/src',
    'desktop/src-tauri/src',
    'desktop/src-tauri/Cargo.toml',
    'desktop/src-tauri/Cargo.lock',
    'desktop/src-tauri/tauri.conf.json',
    'desktop/src-tauri/build.rs',
    'desktop/src-tauri/icons',
    'desktop/src-tauri/capabilities',
    'desktop/src-tauri/resources/clawminions-sdk.mjs',
    'desktop/src-tauri/resources/bridge',
    'desktop/src-tauri/resources/runtime',
    'desktop/dist',
    'desktop/package-lock.json',
    'desktop/scripts/package/build-desktop.mjs',
  ],
  [version, targetTag, String(embedNode), String(buildInstaller), String(skipArchive)],
);
const desktopOutputs = [
  join(stageDir, finalExeName),
  ...(expectedArchivePath ? [expectedArchivePath] : []),
];

if (!forceBuild && !buildInstaller && isCacheHit(desktopStamp, desktopHash, desktopOutputs)) {
  process.stdout.write('\n============================================\n');
  process.stdout.write(`✅ [cache hit] ClawMinions Desktop v${version} 未变更，跳过 Tauri 编译与归档。\n`);
  process.stdout.write(`   绿色桌面目录: ${stageDir}\n`);
  process.stdout.write(`   主程序路径:   ${join(stageDir, finalExeName)}\n`);
  if (expectedArchivePath) {
    process.stdout.write(`   压缩发行包:   ${expectedArchivePath}\n`);
  }
  process.stdout.write('============================================\n');
  process.exit(0);
}

// 5. Build Tauri release binary (and optionally OS installer)
if (buildInstaller) {
  const bundles = process.platform === 'win32'
    ? ['--bundles', 'nsis']
    : process.platform === 'darwin'
      ? ['--bundles', 'dmg']
      : ['--bundles', 'deb,appimage'];
  runStep('构建 Tauri 桌面端与系统安装包', npmCmd, ['run', 'tauri', '--', 'build', ...bundles], desktopDir);
} else {
  runStep('构建 Tauri Release 桌面可执行文件', npmCmd, ['run', 'tauri', '--', 'build', '--no-bundle'], desktopDir);
}

// 6. Stage portable desktop distribution folder
process.stdout.write(`\n==> 整理桌面端发行目录: ${stageDir}\n`);
try {
  rmSync(stageDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
} catch (err) {
  const code = err && typeof err === 'object' ? err.code : '';
  if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && existsSync(stageDir)) {
    try {
      for (const name of readdirSync(stageDir)) {
        rmSync(join(stageDir, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
      }
    } catch (childErr) {
      const childCode = childErr && typeof childErr === 'object' ? childErr.code : '';
      if (childCode === 'EPERM' || childCode === 'EBUSY' || childCode === 'EACCES') {
        process.stderr.write(
          `\n错误：无法覆盖 "${stageDir}"，因为其中的 ClawMinions.exe 正在运行中。\n` +
            `请先关闭已打开的 ClawMinions 桌面窗口后重新执行打包。\n`,
        );
        process.exit(1);
      }
      throw childErr;
    }
  } else {
    throw err;
  }
}
mkdirSync(stageDir, { recursive: true });

const releaseBinDir = join(desktopDir, 'src-tauri', 'target', 'release');
const builtExe = join(releaseBinDir, process.platform === 'win32' ? 'clawminions-desktop.exe' : 'clawminions-desktop');
if (!existsSync(builtExe)) {
  throw new Error(`Built executable not found at ${builtExe}`);
}

copyFileSync(builtExe, join(stageDir, finalExeName));
cpSync(resDir, join(stageDir, 'resources'), { recursive: true });

// Include WebView2Loader.dll if emitted beside binary (for older Windows 10 systems)
const webview2Dll = join(releaseBinDir, 'WebView2Loader.dll');
if (existsSync(webview2Dll)) {
  copyFileSync(webview2Dll, join(stageDir, 'WebView2Loader.dll'));
}

writeFileSync(
  join(stageDir, '使用说明.txt'),
  `ClawMinions Desktop v${version} (${targetTag})
============================================

1. 直接双击运行 ${finalExeName} 即可启动桌面端。
2. 首次使用：
   - 点击右上角「模型配置」→「添加配置」，填写接口地址与 API Key，点击「获取模型列表」在下拉框中选择模型并保存启用。
   - 点击左上角工作区名称可切换任意本地项目目录。
   - 底部状态栏可随时切换模型方案、查看历史运行、调整预算或体验内置 Demo。
3. 配置文件存放位置：
   - 全局配置：%USERPROFILE%\\.clawminions\\models\\*.json
   - 项目配置：<工作区>\\.clawminions\\models\\*.json
`,
  'utf8',
);

// Copy OS installers to release/ if built
const copiedInstallers = [];
if (buildInstaller) {
  const bundleRoots = [
    { dir: join(releaseBinDir, 'bundle', 'nsis'), exts: ['.exe'] },
    { dir: join(releaseBinDir, 'bundle', 'dmg'), exts: ['.dmg'] },
    { dir: join(releaseBinDir, 'bundle', 'appimage'), exts: ['.AppImage'] },
    { dir: join(releaseBinDir, 'bundle', 'deb'), exts: ['.deb'] },
  ];
  for (const { dir, exts } of bundleRoots) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (exts.some(ext => file.endsWith(ext))) {
        const dest = join(releaseRoot, file);
        copyFileSync(join(dir, file), dest);
        copiedInstallers.push(dest);
      }
    }
  }
}

// 7. Create portable archive
let archivePath = '';
if (!skipArchive) {
  if (process.platform === 'win32') {
    archivePath = join(releaseRoot, `${archiveBase}.zip`);
    rmSync(archivePath, { force: true });
    try {
      execFileSync('tar', ['-a', '-cf', archivePath, '-C', stageDir, '.'], { stdio: 'inherit', windowsHide: true });
    } catch {
      execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Compress-Archive -Path '${stageDir}\\*' -DestinationPath '${archivePath}' -Force`,
        ],
        { stdio: 'inherit', windowsHide: true },
      );
    }
  } else {
    archivePath = join(releaseRoot, `${archiveBase}.tar.gz`);
    rmSync(archivePath, { force: true });
    execFileSync('tar', ['-czf', archivePath, '-C', releaseRoot, `clawminions-desktop-${targetTag}`], {
      stdio: 'inherit',
    });
  }
}

writeCacheStamp(desktopStamp, desktopHash, { target: 'desktop', targetTag, embedNode, buildInstaller });

process.stdout.write('\n============================================\n');
process.stdout.write(`✅ ClawMinions Desktop v${version} 打包完成！\n`);
process.stdout.write(`   绿色桌面目录: ${stageDir}\n`);
process.stdout.write(`   主程序路径:   ${join(stageDir, finalExeName)}\n`);
if (archivePath) {
  process.stdout.write(`   压缩发行包:   ${archivePath}\n`);
}
for (const inst of copiedInstallers) {
  process.stdout.write(`   系统安装包:   ${inst}\n`);
}
process.stdout.write('============================================\n');
