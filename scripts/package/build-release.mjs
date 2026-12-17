#!/usr/bin/env node
/**
 * Build standalone distributable release archives (standalone native executable or bundled-runtime distribution):
 * - Uses `bun build --compile` when Bun is available (or `--compiler=bun`), producing a single native `clawminions.exe` / `clawminions`.
 * - Otherwise packages a self-contained zero-dependency bundle with embedded Node runtime + native `clawminions.exe` launcher
 *   so end users can unzip and run `clawminions` directly without installing Node.js or npm.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version ?? '0.1.0';

const args = process.argv.slice(2);
const skipArchive = args.includes('--no-archive');
const compilerFlag = args.find(a => a.startsWith('--compiler='))?.slice('--compiler='.length);
const outFlag = args.find(a => a.startsWith('--out='))?.slice('--out='.length);

const platformName = process.platform === 'win32'
  ? 'windows'
  : process.platform === 'darwin'
    ? 'darwin'
    : 'linux';
const archName = process.arch === 'arm64' ? 'arm64' : 'x64';
const targetTag = `${platformName}-${archName}`;

const releaseRoot = outFlag ? resolve(rootDir, outFlag) : resolve(rootDir, 'release');
const stageDir = join(releaseRoot, `clawminions-${targetTag}`);
const bundlePath = resolve(rootDir, 'dist', 'bundle', 'clawminions.mjs');

if (!existsSync(bundlePath)) {
  execFileSync(process.execPath, [resolve(rootDir, 'scripts', 'build', 'build-bundle.mjs')], { cwd: rootDir, stdio: 'inherit' });
}

try {
  rmSync(stageDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
} catch (err) {
  const code = err && typeof err === 'object' ? err.code : '';
  if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && existsSync(stageDir)) {
    // Folder itself may be open in Explorer or a shell cwd; clean children in-place instead.
    try {
      for (const name of readdirSync(stageDir)) {
        rmSync(join(stageDir, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
      }
    } catch (childErr) {
      const childCode = childErr && typeof childErr === 'object' ? childErr.code : '';
      if (childCode === 'EPERM' || childCode === 'EBUSY' || childCode === 'EACCES') {
        process.stderr.write(
          `Error: Cannot overwrite "${stageDir}" because a file inside it is locked by a running process (e.g. clawminions.exe).\n` +
          `Close the running clawminions.exe instance, or pass --out=<dir> to write to another directory.\n`,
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
  const exeName = process.platform === 'win32' ? 'clawminions.exe' : 'clawminions';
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
  if (process.platform !== 'win32') {
    chmodSync(outExe, 0o755);
  }
} else {
  const runtimeDir = join(stageDir, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const nodeBinName = process.platform === 'win32' ? 'node.exe' : 'node';
  copyFileSync(process.execPath, join(runtimeDir, nodeBinName));
  if (process.platform !== 'win32') chmodSync(join(runtimeDir, nodeBinName), 0o755);
  copyFileSync(bundlePath, join(runtimeDir, 'clawminions.mjs'));

  if (process.platform === 'win32') {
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
  _snwprintf(cmdLine, 65535, L"\\"%ls\\\\runtime\\\\node.exe\\" \\"%ls\\\\runtime\\\\clawminions.mjs\\"%ls", exePath, exePath, args);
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
        execFileSync('gcc', ['-O2', '-municode', '-s', cSource, '-o', join(stageDir, 'clawminions.exe')], { stdio: 'ignore', windowsHide: true });
        builtNativeLauncher = true;
      } catch {
        builtNativeLauncher = false;
      } finally {
        rmSync(cSource, { force: true });
      }
    }
    if (!builtNativeLauncher) {
      const cmdShim = '@echo off\r\n"%~dp0runtime\\node.exe" "%~dp0runtime\\clawminions.mjs" %*\r\n';
      writeFileSync(join(stageDir, 'clawminions.cmd'), cmdShim, 'utf8');
    }
  } else {
    const shShim = '#!/usr/bin/env sh\nDIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nexec "$DIR/runtime/node" "$DIR/runtime/clawminions.mjs" "$@"\n';
    writeFileSync(join(stageDir, 'clawminions'), shShim, 'utf8');
    chmodSync(join(stageDir, 'clawminions'), 0o755);
  }
}

copyFileSync(join(rootDir, 'README.md'), join(stageDir, 'README.md'));
if (existsSync(join(rootDir, 'README.zh-CN.md'))) {
  copyFileSync(join(rootDir, 'README.zh-CN.md'), join(stageDir, 'README.zh-CN.md'));
}
if (existsSync(join(rootDir, 'LICENSE'))) {
  copyFileSync(join(rootDir, 'LICENSE'), join(stageDir, 'LICENSE'));
}
copyFileSync(join(rootDir, 'CHANGELOG.md'), join(stageDir, 'CHANGELOG.md'));

// Include ready-to-copy configuration templates
const examplesDir = join(stageDir, 'examples');
mkdirSync(join(examplesDir, 'models'), { recursive: true });
mkdirSync(join(examplesDir, 'skills', 'sample-review'), { recursive: true });
writeFileSync(join(examplesDir, 'models', 'dual-tier.json'), `{
  // 双档模型示例（支持 // 与 /* */ 注释；顶部为文件全局默认，下方单模型按需局部覆盖）
  // Dual-tier profile example (supports // and /* */ comments; global defaults at top, per-model overrides below)
  "name": "Dual-Tier Setup (Architect + Executor)",
  "description": "Strong reasoning planner paired with a fast execution model",

  // 全局请求协议 / Global request protocol: "openai-chat" | "openai-responses" | "anthropic-messages" | "google-gemini"
  "protocol": "openai-chat",
  // 全局接口基址（不写则按协议使用官方默认地址）/ Global API base URL (omit for official default)
  "baseUrl": "https://api.openai.com/v1",
  // 全局 API Key（明文直填；CI 可改用 "apiKeyEnv": "OPENAI_API_KEY"）/ Plaintext API key (or use apiKeyEnv for CI)
  "apiKey": "",
  // 全局默认模型 ID（下方未写 model 时自动继承）/ Global default model ID (inherited when omitted locally)
  "model": "your-fast-model",
  // 最大输入上下文 / 单次最大输出 / SSE 流式 | Context window / Max output tokens / SSE streaming
  "contextWindowTokens": 128000,
  "maxTokens": 16384,
  "stream": true,
  // 全局自定义请求头（取消注释生效，单模型可按 key 补充或覆盖）/ Global custom HTTP headers (merged per key)
  // "headers": {
  //   "X-Title": "ClawMinions"
  // },

  "defaultModel": "architect",
  "models": {
    "architect": {
      "model": "your-reasoning-model",
      "description": "Requirement triage, architecture decomposition, and final verification",
      "thinkingLevel": "high",
      "maxTokens": 16384
    },
    "executor": {
      // 未写 model / baseUrl / apiKey / protocol，自动继承文件顶部全局配置 / Inherits global defaults above
      "description": "Parallel module implementation, file edits, and script execution",
      "maxTokens": 8192
    }
  }
}
`, 'utf8');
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
    try {
      execFileSync('tar', ['-a', '-cf', zipPath, '-C', stageDir, '.'], { stdio: 'inherit', windowsHide: true });
    } catch {
      execFileSync('powershell', [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${stageDir}\\*' -DestinationPath '${zipPath}' -Force`,
      ], { stdio: 'inherit', windowsHide: true });
    }
    process.stdout.write(`Release archive created: ${zipPath}\n`);
  } else {
    const tarPath = join(releaseRoot, `${archiveBase}.tar.gz`);
    rmSync(tarPath, { force: true });
    execFileSync('tar', ['-czf', tarPath, '-C', releaseRoot, `clawminions-${targetTag}`], { stdio: 'inherit' });
    process.stdout.write(`Release archive created: ${tarPath}\n`);
  }
}
process.stdout.write(`Standalone build staged at: ${stageDir}\n`);
