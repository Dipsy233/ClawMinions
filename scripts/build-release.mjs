#!/usr/bin/env node
/**
 * Build standalone distributable release archives (mirrors pi-1.7.0's Form A binary distribution):
 * - Uses `bun build --compile` when Bun is available (or `--compiler=bun`), producing a single native binary.
 * - Otherwise packages a self-contained zero-dependency bundle with embedded Node runtime + native launcher
 *   so end users can unzip and run `claw` / `claw.exe` directly without installing Node.js or npm.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version ?? '0.1.0';

const args = process.argv.slice(2);
const skipArchive = args.includes('--no-archive');
const compilerFlag = args.find(a => a.startsWith('--compiler='))?.slice('--compiler='.length);

const platformName = process.platform === 'win32'
  ? 'windows'
  : process.platform === 'darwin'
    ? 'darwin'
    : 'linux';
const archName = process.arch === 'arm64' ? 'arm64' : 'x64';
const targetTag = `${platformName}-${archName}`;

const releaseRoot = resolve(rootDir, 'release');
const stageDir = join(releaseRoot, `clawminions-${targetTag}`);
const bundlePath = resolve(rootDir, 'dist', 'bundle', 'claw.mjs');

if (!existsSync(bundlePath)) {
  execFileSync(process.execPath, [resolve(rootDir, 'scripts', 'build-bundle.mjs')], { cwd: rootDir, stdio: 'inherit' });
}

rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });

function hasCommand(cmd) {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

const useBun = compilerFlag === 'bun' || (!compilerFlag && hasCommand('bun'));

if (useBun) {
  const exeName = process.platform === 'win32' ? 'claw.exe' : 'claw';
  const outExe = join(stageDir, exeName);
  execFileSync('bun', [
    'build',
    '--compile',
    '--no-compile-autoload-bunfig',
    '--no-compile-autoload-dotenv',
    '--compile-autoload-package-json',
    bundlePath,
    '--outfile',
    outExe,
  ], { cwd: rootDir, stdio: 'inherit', windowsHide: true });
  if (process.platform === 'win32') {
    copyFileSync(outExe, join(stageDir, 'clawminions.exe'));
  } else {
    chmodSync(outExe, 0o755);
    copyFileSync(outExe, join(stageDir, 'clawminions'));
    chmodSync(join(stageDir, 'clawminions'), 0o755);
  }
} else {
  const runtimeDir = join(stageDir, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const nodeBinName = process.platform === 'win32' ? 'node.exe' : 'node';
  copyFileSync(process.execPath, join(runtimeDir, nodeBinName));
  if (process.platform !== 'win32') chmodSync(join(runtimeDir, nodeBinName), 0o755);
  copyFileSync(bundlePath, join(runtimeDir, 'claw.mjs'));

  if (process.platform === 'win32') {
    // Compile a lightweight native launcher `claw.exe` via gcc when available so users get a real .exe,
    // plus fallback `.cmd` shims.
    let builtNativeLauncher = false;
    if (hasCommand('gcc')) {
      const cSource = join(releaseRoot, '_launcher.c');
      writeFileSync(cSource, `#include <windows.h>
#include <stdio.h>
#include <wchar.h>

int wmain(void) {
  wchar_t exePath[32768];
  DWORD len = GetModuleFileNameW(NULL, exePath, 32768);
  if (len == 0 || len >= 32768) return 1;
  wchar_t *slash = wcsrchr(exePath, L'\\\\');
  if (slash) *slash = L'\\0';

  wchar_t *rawCmd = GetCommandLineW();
  wchar_t *args = rawCmd;
  if (*args == L'"') {
    args++;
    while (*args && *args != L'"') args++;
    if (*args == L'"') args++;
  } else {
    while (*args && *args != L' ' && *args != L'\\t') args++;
  }

  wchar_t cmdLine[65536];
  _snwprintf(cmdLine, 65535, L"\\"%ls\\\\runtime\\\\node.exe\\" \\"%ls\\\\runtime\\\\claw.mjs\\"%ls", exePath, exePath, args);
  cmdLine[65535] = L'\\0';

  STARTUPINFOW si;
  PROCESS_INFORMATION pi;
  ZeroMemory(&si, sizeof(si));
  si.cb = sizeof(si);
  ZeroMemory(&pi, sizeof(pi));

  if (!CreateProcessW(NULL, cmdLine, NULL, NULL, TRUE, 0, NULL, NULL, &si, &pi)) {
    fwprintf(stderr, L"ClawMinions launcher failed to start runtime\\\\node.exe (err=%lu)\\n", GetLastError());
    return 1;
  }
  WaitForSingleObject(pi.hProcess, INFINITE);
  DWORD exitCode = 1;
  GetExitCodeProcess(pi.hProcess, &exitCode);
  CloseHandle(pi.hProcess);
  CloseHandle(pi.hThread);
  return (int)exitCode;
}
`, 'utf8');
      try {
        execFileSync('gcc', ['-O2', '-municode', '-s', cSource, '-o', join(stageDir, 'claw.exe')], { stdio: 'ignore', windowsHide: true });
        copyFileSync(join(stageDir, 'claw.exe'), join(stageDir, 'clawminions.exe'));
        builtNativeLauncher = true;
      } catch {
        builtNativeLauncher = false;
      } finally {
        rmSync(cSource, { force: true });
      }
    }
    if (!builtNativeLauncher) {
      const cmdShim = '@echo off\r\n"%~dp0runtime\\node.exe" "%~dp0runtime\\claw.mjs" %*\r\n';
      writeFileSync(join(stageDir, 'claw.cmd'), cmdShim, 'utf8');
      writeFileSync(join(stageDir, 'clawminions.cmd'), cmdShim, 'utf8');
    }
  } else {
    const shShim = '#!/usr/bin/env sh\nDIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nexec "$DIR/runtime/node" "$DIR/runtime/claw.mjs" "$@"\n';
    writeFileSync(join(stageDir, 'claw'), shShim, 'utf8');
    writeFileSync(join(stageDir, 'clawminions'), shShim, 'utf8');
    chmodSync(join(stageDir, 'claw'), 0o755);
    chmodSync(join(stageDir, 'clawminions'), 0o755);
  }
}

copyFileSync(join(rootDir, 'README.md'), join(stageDir, 'README.md'));
copyFileSync(join(rootDir, 'CHANGELOG.md'), join(stageDir, 'CHANGELOG.md'));

// Include ready-to-copy configuration templates
const examplesDir = join(stageDir, 'examples');
mkdirSync(join(examplesDir, 'models'), { recursive: true });
mkdirSync(join(examplesDir, 'skills', 'sample-review'), { recursive: true });
writeFileSync(join(examplesDir, 'models', 'dual-tier.json'), JSON.stringify({
  name: 'Dual-Tier Setup (Architect + Executor)',
  description: 'Strong reasoning planner paired with a fast execution model',
  defaultModel: 'architect',
  models: {
    architect: {
      model: 'your-reasoning-model',
      description: 'Requirement triage, architecture decomposition, and final verification',
      baseUrl: 'https://api.openai.com/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
      thinkingLevel: 'high',
    },
    executor: {
      model: 'your-fast-model',
      description: 'Parallel module implementation, file edits, and script execution',
      baseUrl: 'https://api.openai.com/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
    },
  },
}, null, 2) + '\n', 'utf8');
writeFileSync(join(examplesDir, 'skills', 'sample-review', 'SKILL.md'), `---
name: sample-review
description: Structured code & document review checklist. Use when asked to audit or review deliverables.
---

# Structured Review Checklist

1. Check functional correctness and boundary cases first.
2. Verify no protected or unrelated files were modified.
3. Summarize concrete findings with file paths and line numbers.
`, 'utf8');

if (!skipArchive) {
  const archiveBase = `clawminions-v${version}-${targetTag}`;
  if (process.platform === 'win32') {
    const zipPath = join(releaseRoot, `${archiveBase}.zip`);
    rmSync(zipPath, { force: true });
    execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${stageDir}\\*' -DestinationPath '${zipPath}' -Force`,
    ], { stdio: 'inherit', windowsHide: true });
    process.stdout.write(`Release archive created: ${zipPath}\n`);
  } else {
    const tarPath = join(releaseRoot, `${archiveBase}.tar.gz`);
    rmSync(tarPath, { force: true });
    execFileSync('tar', ['-czf', tarPath, '-C', releaseRoot, `clawminions-${targetTag}`], { stdio: 'inherit' });
    process.stdout.write(`Release archive created: ${tarPath}\n`);
  }
}
process.stdout.write(`Standalone build staged at: ${stageDir}\n`);
