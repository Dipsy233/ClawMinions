#!/usr/bin/env node
import { chmod, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const outFile = resolve(rootDir, 'dist', 'bundle', 'clawminions.mjs');

await mkdir(dirname(outFile), { recursive: true });

await build({
  absWorkingDir: rootDir,
  entryPoints: [resolve(rootDir, 'src', 'cli', 'index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: outFile,
  minifySyntax: true,
  legalComments: 'none',
  logLevel: 'warning',
});

await chmod(outFile, 0o755).catch(() => {});
