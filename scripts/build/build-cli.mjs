#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliBuildCache, isCacheHit, writeCacheStamp } from '../package/build-cache.mjs';

const rootDir = fileURLToPath(new URL('../../', import.meta.url));

/** Build once for the CLI, its tests and release packaging. */
export function buildCli({ force = false } = {}) {
  const { cliStamp, cliKey } = cliBuildCache(rootDir);
  if (!force && isCacheHit(cliStamp, cliKey())) {
    process.stdout.write('    [cache hit] CLI build is up to date, skipping.\n');
    return;
  }

  // An interrupted rebuild must never leave a usable stamp for the old dist/.
  rmSync(cliStamp, { force: true });
  rmSync(join(rootDir, 'dist'), { recursive: true, force: true });
  const options = { cwd: rootDir, stdio: 'inherit', windowsHide: true };
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json'], options);
  execFileSync(process.execPath, ['scripts/build/build-bundle.mjs'], options);
  writeCacheStamp(cliStamp, cliKey(), { target: 'cli' });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  buildCli({ force: process.argv.includes('--force') });
}
