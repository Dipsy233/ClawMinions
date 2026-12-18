#!/usr/bin/env node
/**
 * One-command automated build & release pipeline for ClawMinions.
 *
 * Stages:
 *   1. Typecheck + unit tests (`npm run check`, skippable with --skip-check)
 *   2. Clean + TypeScript compile (`dist/`) + prompt assets + single-file bundle (`dist/bundle/clawminions.mjs`)
 *   3. Standalone platform release staging & archive (`release/clawminions-<platform>-<arch>` + `.zip`/`.tar.gz`)
 *   4. Smoke verification of built bundle & staged executable (`--version`, `--help`, `watch mock --dump inline`)
 *   5. SHA-256 manifest (`release/SHA256SUMS.txt`) + optional local install (`--install` -> `~/.clawminions/bin`)
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeInputsHash, isCacheHit, writeCacheStamp } from './build-cache.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version ?? '0.1.0';
const isWin = process.platform === 'win32';
const tscBin = join(rootDir, 'node_modules', 'typescript', 'bin', 'tsc');
const tsxBin = join(rootDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(`ClawMinions automated build & release pipeline

Usage:
  node scripts/package/dist.mjs [options]
  npm run dist [-- options]

Options:
  --skip-check         Skip typecheck & unit tests (faster local rebuild)
  --skip-smoke         Skip post-build CLI smoke verification
  --no-archive         Stage release folder without creating .zip / .tar.gz
  --compiler=bun|node  Force release compiler backend (default: auto)
  --out=<dir>          Output directory for release artifacts (default: release)
  --install            Also install freshly built CLI into ~/.clawminions/bin
  --force              Bypass incremental build cache and rebuild from scratch
  --help, -h           Show this help
`);
  process.exit(0);
}

const skipCheck = args.includes('--skip-check');
const skipSmoke = args.includes('--skip-smoke');
const noArchive = args.includes('--no-archive');
const doInstall = args.includes('--install');
const forceBuild = args.includes('--force');
const compilerArg = args.find(a => a.startsWith('--compiler='));
const outFlag = args.find(a => a.startsWith('--out='))?.slice('--out='.length);

const platformName = isWin ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux';
const archName = process.arch === 'arm64' ? 'arm64' : 'x64';
const targetTag = `${platformName}-${archName}`;

const totalStart = performance.now();

function runStep(label, cmd, cmdArgs, options = {}) {
  const t0 = performance.now();
  process.stdout.write(`\n==> ${label}\n`);
  try {
    execFileSync(cmd, cmdArgs, {
      cwd: rootDir,
      stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      windowsHide: true,
      encoding: 'utf8',
    });
  } catch (err) {
    if (err && typeof err === 'object' && typeof err.status === 'number' && err.status !== 0) {
      process.exit(err.status);
    }
    throw err;
  }
  const sec = ((performance.now() - t0) / 1000).toFixed(1);
  process.stdout.write(`    done (${sec}s)\n`);
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// 1. Quality gate
if (!skipCheck) {
  const tCheck = performance.now();
  process.stdout.write('\n==> [1/5] Typecheck & unit tests\n');
  const collectTests = dir =>
    readdirSync(dir, { withFileTypes: true })
      .flatMap(entry => {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) return collectTests(full);
        return entry.name.endsWith('.test.ts') ? [full] : [];
      })
      .sort();
  const testFiles = collectTests(join(rootDir, 'tests')).map(f => relative(rootDir, f));
  try {
    execFileSync(process.execPath, [tscBin, '--noEmit', '-p', 'tsconfig.json'], {
      cwd: rootDir,
      stdio: 'inherit',
      windowsHide: true,
    });
    execFileSync(process.execPath, [tsxBin, '--test', ...testFiles], {
      cwd: rootDir,
      stdio: 'inherit',
      windowsHide: true,
    });
  } catch (err) {
    if (err && typeof err === 'object' && typeof err.status === 'number' && err.status !== 0) {
      process.exit(err.status);
    }
    throw err;
  }
  process.stdout.write(`    done (${((performance.now() - tCheck) / 1000).toFixed(1)}s)\n`);
} else {
  process.stdout.write('\n==> [1/5] Typecheck & unit tests (skipped via --skip-check)\n');
}

// 2. Clean, compile TypeScript, copy assets, build single-file bundle
const cliStamp = join(rootDir, '.clawminions-cache', 'cli.json');
const cliHash = computeInputsHash(rootDir, ['src', 'package.json', 'tsconfig.json', 'scripts/build']);
const bundlePath = join(rootDir, 'dist', 'bundle', 'clawminions.mjs');
const cliOutputs = [join(rootDir, 'dist', 'index.js'), bundlePath];

if (!forceBuild && isCacheHit(cliStamp, cliHash, cliOutputs)) {
  process.stdout.write('\n==> [2/5] Compile TypeScript, copy prompts & pack single-file bundle (cache hit, skipped)\n');
} else {
  const tBuild = performance.now();
  process.stdout.write('\n==> [2/5] Compile TypeScript, copy prompts & pack single-file bundle\n');
  rmSync(join(rootDir, 'dist'), { recursive: true, force: true });
  execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.json'], {
    cwd: rootDir,
    stdio: 'inherit',
    windowsHide: true,
  });
  execFileSync(process.execPath, [join(rootDir, 'scripts', 'build', 'copy-assets.mjs')], {
    cwd: rootDir,
    stdio: 'inherit',
    windowsHide: true,
  });
  execFileSync(process.execPath, [join(rootDir, 'scripts', 'build', 'build-bundle.mjs')], {
    cwd: rootDir,
    stdio: 'inherit',
    windowsHide: true,
  });
  writeCacheStamp(cliStamp, cliHash, { target: 'cli' });
  process.stdout.write(`    done (${((performance.now() - tBuild) / 1000).toFixed(1)}s)\n`);
}

// 3. Build standalone release directory & archive
const releaseDir = outFlag ? resolve(rootDir, outFlag) : join(rootDir, 'release');
const stageDir = join(releaseDir, `clawminions-${targetTag}`);
const resolveStagedExe = () => (isWin
  ? (existsSync(join(stageDir, 'clawminions.exe')) ? join(stageDir, 'clawminions.exe') : join(stageDir, 'clawminions.cmd'))
  : join(stageDir, 'clawminions'));
let stagedExe = resolveStagedExe();
const archiveExt = isWin ? 'zip' : 'tar.gz';
const archivePath = join(releaseDir, `clawminions-v${version}-${targetTag}.${archiveExt}`);

const releaseStamp = join(rootDir, '.clawminions-cache', `release-${targetTag}.json`);
const releaseHash = computeInputsHash(
  rootDir,
  ['dist/bundle/clawminions.mjs', 'scripts/package/build-release.mjs'],
  [version, targetTag, compilerArg ?? 'auto', String(noArchive), outFlag ?? 'release'],
);
const releaseOutputs = [stagedExe, ...(noArchive ? [] : [archivePath])];

if (!forceBuild && isCacheHit(releaseStamp, releaseHash, releaseOutputs)) {
  process.stdout.write(`\n==> [3/5] Stage standalone release (${targetTag}) (cache hit, skipped)\n`);
} else {
  const releaseArgs = [join(rootDir, 'scripts', 'package', 'build-release.mjs')];
  if (noArchive) releaseArgs.push('--no-archive');
  if (compilerArg) releaseArgs.push(compilerArg);
  if (outFlag) releaseArgs.push(`--out=${outFlag}`);
  runStep(`[3/5] Stage standalone release (${targetTag})`, process.execPath, releaseArgs);
  stagedExe = resolveStagedExe();
  if (existsSync(stagedExe)) {
    writeCacheStamp(releaseStamp, releaseHash, { target: 'release', targetTag });
  }
}

// 4. Smoke test built bundle & staged release binary
if (!skipSmoke) {
  const tSmoke = performance.now();
  process.stdout.write('\n==> [4/5] Smoke-verify built bundle & standalone binary\n');
  const bundleVer = execFileSync(process.execPath, [bundlePath, '--version'], { cwd: rootDir, encoding: 'utf8', windowsHide: true }).trim();
  if (!bundleVer.includes(version)) {
    throw new Error(`Unexpected bundle --version output: "${bundleVer}"`);
  }
  const dumpOut = execFileSync(process.execPath, [bundlePath, 'watch', 'mock', '--dump', 'inline'], {
    cwd: rootDir,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (!dumpOut.trim()) throw new Error('Bundle watch mock --dump inline produced empty output');

  if (existsSync(stagedExe)) {
    const exeVer = (isWin && stagedExe.endsWith('.cmd')
      ? execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', stagedExe, '--version'], {
          cwd: stageDir,
          encoding: 'utf8',
          windowsHide: true,
        })
      : execFileSync(stagedExe, ['--version'], {
          cwd: stageDir,
          encoding: 'utf8',
          windowsHide: true,
        })).trim();
    if (!exeVer.includes(version)) {
      throw new Error(`Unexpected staged executable --version output: "${exeVer}"`);
    }
  }
  process.stdout.write(`    verified: ${bundleVer} (${((performance.now() - tSmoke) / 1000).toFixed(1)}s)\n`);
} else {
  process.stdout.write('\n==> [4/5] Smoke verification (skipped via --skip-smoke)\n');
}

// 5. Generate SHA-256 manifest + optional install
process.stdout.write('\n==> [5/5] Write SHA256SUMS.txt & artifact summary\n');
const artifacts = [bundlePath, stagedExe, ...(existsSync(archivePath) ? [archivePath] : [])].filter(p => existsSync(p));
const sumLines = artifacts.map(p => `${sha256File(p)}  ${relative(rootDir, p).replace(/\\/g, '/')}`);
const sumsPath = join(releaseDir, 'SHA256SUMS.txt');
writeFileSync(sumsPath, `${sumLines.join('\n')}\n`, 'utf8');

if (doInstall) {
  if (isWin) {
    const ps = existsSync('C:\\Program Files\\PowerShell\\7\\pwsh.exe') ? 'pwsh' : 'powershell';
    runStep('[+] Install to ~/.clawminions/bin', ps, [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      join(rootDir, 'scripts', 'install', 'install.ps1'),
      '-StageDir',
      stageDir,
    ]);
  } else {
    runStep('[+] Install to ~/.clawminions/bin', 'sh', [join(rootDir, 'scripts', 'install', 'install.sh'), '--stage-dir', stageDir]);
  }
}

const totalSec = ((performance.now() - totalStart) / 1000).toFixed(1);
process.stdout.write(`\nBuild complete in ${totalSec}s (v${version}, ${targetTag}):\n`);
for (const file of artifacts) {
  const rel = relative(rootDir, file).replace(/\\/g, '/');
  const size = formatBytes(statSync(file).size);
  process.stdout.write(`  - ${rel} (${size})\n`);
}
process.stdout.write(`  - ${relative(rootDir, stageDir).replace(/\\/g, '/')}/ (standalone dir)\n`);
process.stdout.write(`  - ${relative(rootDir, sumsPath).replace(/\\/g, '/')}\n`);
