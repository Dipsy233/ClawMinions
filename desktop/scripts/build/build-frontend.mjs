#!/usr/bin/env node
/**
 * Cache-aware desktop frontend build (tsc --noEmit && vite build).
 * Skips recompilation when desktop/src and shared presentation sources are unchanged.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeInputsHash, isCacheHit, writeCacheStamp } from '../../../scripts/package/build-cache.mjs';

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoRoot = resolve(desktopDir, '..');
const forceBuild = process.argv.includes('--force');

const stampPath = join(repoRoot, '.clawminions-cache', 'desktop-frontend.json');
const hash = computeInputsHash(repoRoot, [
  'desktop/src',
  'desktop/index.html',
  'desktop/package.json',
  'desktop/package-lock.json',
  'desktop/scripts/build/build-frontend.mjs',
  'desktop/public',
  'desktop/vite.config.ts',
  'desktop/tsconfig.json',
  'src/shared',
  'src/presentation',
]);
const required = [join(desktopDir, 'dist', 'index.html')];

if (!forceBuild && isCacheHit(stampPath, hash, required)) {
  process.stdout.write('  [cache hit] desktop frontend (dist/) unchanged, skipped.\n');
  process.exit(0);
}

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const res = process.platform === 'win32'
  ? spawnSync('cmd.exe', ['/d', '/s', '/c', npmCmd, 'run', 'build'], { cwd: desktopDir, stdio: 'inherit' })
  : spawnSync(npmCmd, ['run', 'build'], { cwd: desktopDir, stdio: 'inherit' });

if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

writeCacheStamp(stampPath, hash, { target: 'desktop-frontend' });
