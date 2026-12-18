#!/usr/bin/env node
/**
 * Unified packaging entry point for every ClawMinions artifact.
 *
 * This is a thin router: each target delegates to the existing specialized script
 * so there is exactly one place to discover "how do I build X".
 *
 *   npm run pack -- --target=cli       # CLI library + single-file bundle (dist/)
 *   npm run pack -- --target=release   # Standalone CLI archives (release/)
 *   npm run pack -- --target=desktop   # Tauri desktop portable build (release/)
 *   npm run pack -- --target=android   # Capacitor Android APK (mobile/artifacts/ + release/)
 *   npm run pack -- --target=all       # release + desktop + android
 *   npm run pack -- --list             # Show targets and their commands
 *
 * Extra flags after the target are forwarded verbatim to the underlying script,
 * e.g. `npm run pack -- --target=desktop --installer`.
 * Pass `--force` to bypass incremental build caches and rebuild from scratch.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeInputsHash, isCacheHit, writeCacheStamp } from './build-cache.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const TARGETS = {
  cli: {
    label: 'CLI library + single-file bundle',
    script: 'build',
    args: [],
    output: 'dist/',
  },
  release: {
    label: 'Standalone CLI archives (native or embedded runtime)',
    script: join('scripts', 'package', 'dist.mjs'),
    args: [],
    output: 'release/clawminions-<platform>-<arch>',
  },
  desktop: {
    label: 'Tauri desktop portable build + archive',
    script: join('desktop', 'scripts', 'package', 'build-desktop.mjs'),
    args: [],
    output: 'release/clawminions-desktop-<platform>-<arch>',
  },
  android: {
    label: 'Capacitor Android APK',
    script: join('mobile', 'scripts', 'build-android.mjs'),
    args: [],
    output: 'mobile/artifacts/clawminions-debug.apk & release/',
  },
};

const argv = process.argv.slice(2);

if (argv.includes('--help') || argv.includes('-h') || argv.includes('--list') || argv.length === 0) {
  const rows = Object.entries(TARGETS)
    .map(([name, t]) => `  --target=${name.padEnd(8)} ${t.label}\n${' '.repeat(20)}-> ${t.output}`)
    .join('\n');
  process.stdout.write(`ClawMinions unified packaging entry

Usage:
  npm run pack -- --target=<cli|release|desktop|android|all> [forwarded flags]

Targets:
${rows}

Options:
  --force            Bypass incremental build caches and rebuild from scratch
  --skip-android     Exclude android when running --target=all

Examples:
  npm run pack -- --target=cli
  npm run pack -- --target=desktop --installer
  npm run pack -- --target=android
  npm run pack -- --target=all --skip-check
`);
  process.exit(0);
}

const targetFlag = argv.find(a => a.startsWith('--target='));
if (!targetFlag) {
  process.stderr.write('Missing --target=<cli|release|desktop|android|all>. Run with --list for available targets.\n');
  process.exit(2);
}

const targetName = targetFlag.slice('--target='.length);
const forceBuild = argv.includes('--force');
const skipAndroid = argv.includes('--skip-android');
const forwarded = argv.filter(a => !a.startsWith('--target=') && a !== '--skip-android');

const allTargets = skipAndroid ? ['release', 'desktop'] : ['release', 'desktop', 'android'];
const selected = targetName === 'all' ? allTargets : [targetName];
for (const name of selected) {
  if (!TARGETS[name]) {
    process.stderr.write(`Unknown target "${name}". Available: ${Object.keys(TARGETS).join(', ')}, all\n`);
    process.exit(2);
  }
}

function run(script, args) {
  const isNpmScript = !script.includes('/') && !script.includes('\\');
  const cmd = isNpmScript ? npmCmd : process.execPath;
  const cmdArgs = isNpmScript ? ['run', script, ...args] : [join(rootDir, script), ...args];
  const useShell = process.platform === 'win32' && isNpmScript;
  const res = useShell
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', cmd, ...cmdArgs], { cwd: rootDir, stdio: 'inherit' })
    : spawnSync(cmd, cmdArgs, { cwd: rootDir, stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`Target failed with exit code ${res.status ?? 'unknown'}`);
  }
}

for (const name of selected) {
  const t = TARGETS[name];
  process.stdout.write(`\n==> pack:${name} — ${t.label}\n`);
  if (name === 'cli') {
    const cliStamp = join(rootDir, '.clawminions-cache', 'cli.json');
    const cliHash = computeInputsHash(rootDir, ['src', 'package.json', 'tsconfig.json', 'scripts/build']);
    const cliOutputs = [join(rootDir, 'dist', 'index.js'), join(rootDir, 'dist', 'bundle', 'clawminions.mjs')];
    if (!forceBuild && isCacheHit(cliStamp, cliHash, cliOutputs)) {
      process.stdout.write('    [cache hit] CLI build is up to date, skipping.\n');
      continue;
    }
    const cliArgs = forwarded.filter(a => a !== '--force');
    run(t.script, [...t.args, ...cliArgs]);
    writeCacheStamp(cliStamp, cliHash, { target: 'cli' });
    continue;
  }
  run(t.script, [...t.args, ...forwarded]);
}

process.stdout.write(`\nAll requested targets completed.\n`);
