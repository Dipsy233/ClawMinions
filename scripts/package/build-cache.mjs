#!/usr/bin/env node
/**
 * Lightweight content-hash build cache for ClawMinions packaging scripts.
 *
 * Computes a deterministic SHA-256 fingerprint over source files, configs, and
 * build flags so unchanged packages can skip redundant compilation steps.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'target',
  'build',
  '.gradle',
  'artifacts',
  'test-results',
  '.clawminions',
  '.clawminions-cache',
]);

function collectFiles(targetPath, ignoreDirs, out) {
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    if (ignoreDirs.has(entry.name)) continue;
    const full = join(targetPath, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

/**
 * Compute a SHA-256 fingerprint over the given files/directories and extra strings.
 */
export function computeInputsHash(rootDir, paths, extra = [], options = {}) {
  const ignoreDirs = options.ignoreDirs ? new Set([...DEFAULT_IGNORE_DIRS, ...options.ignoreDirs]) : DEFAULT_IGNORE_DIRS;
  const filter = typeof options.filter === 'function' ? options.filter : null;
  const files = [];
  for (const p of paths) {
    const abs = join(rootDir, p);
    const st = statSync(abs, { throwIfNoEntry: false });
    if (st?.isDirectory()) collectFiles(abs, ignoreDirs, files);
    else if (st?.isFile()) files.push(abs);
  }
  const uniqueSorted = [...new Set(files)].sort();
  const hash = createHash('sha256');
  for (const item of extra) {
    hash.update(`extra:${String(item)}\n`);
  }
  for (const file of uniqueSorted) {
    const rel = relative(rootDir, file).replace(/\\/g, '/');
    if (filter && !filter(rel)) continue;
    hash.update(`file:${rel}\n`);
    hash.update(readFileSync(file));
    hash.update('\n');
  }
  return hash.digest('hex');
}

/**
 * Check if a cached build stamp matches `key` and all `requiredOutputs` exist.
 */
export function isCacheHit(stampPath, key, requiredOutputs = []) {
  if (!existsSync(stampPath)) return false;
  try {
    const data = JSON.parse(readFileSync(stampPath, 'utf8'));
    if (data?.key !== key) return false;
    return requiredOutputs.every(p => existsSync(p));
  } catch {
    return false;
  }
}

/** CLI and release share this stamp; both must validate the same inputs and outputs. */
export function cliBuildCache(rootDir) {
  const cliStamp = join(rootDir, '.clawminions-cache', 'cli.json');
  const cliHash = computeInputsHash(
    rootDir,
    ['src', 'package.json', 'package-lock.json', 'tsconfig.json', 'scripts/build/build-cli.mjs', 'scripts/build/build-bundle.mjs'],
    [process.version],
    { filter: path => !path.startsWith('src/presentation/web/') }, // excluded by tsconfig.json
  );
  // Keep the pre-build source fingerprint, but read actual outputs on each side
  // of the build. Standalone bundle builds and partial dist/ edits must miss.
  const cliKey = () => computeInputsHash(rootDir, ['dist'], [cliHash]);
  return { cliStamp, cliKey };
}

/** Input and output fingerprints for the tsc + Vite builds. */
export function frontendBuildCache(rootDir, app) {
  const stamp = join(rootDir, '.clawminions-cache', `${app}-frontend.json`);
  const inputs = ['src', 'public', 'index.html', 'package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts']
    .map(file => `${app}/${file}`);
  if (app === 'mobile') inputs.push('mobile/capacitor.config.ts');
  // Both web clients consume the same shared source boundary, not the CLI or backend.
  const shared = ['src/presentation', 'src/shared/model-protocol.ts'];
  const env = [process.version, process.env.NODE_ENV ?? 'production'];
  // desktop/vite.config.ts switches minification and sourcemaps on this flag.
  if (app === 'desktop') env.push(String(Boolean(process.env.TAURI_ENV_DEBUG)));
  const source = computeInputsHash(rootDir,
    [...inputs, ...shared, 'scripts/build/build-frontend.mjs', 'package-lock.json'], env);
  const key = () => computeInputsHash(rootDir, [`${app}/dist`], [source]);
  return { stamp, key };
}

/** Persist a build cache stamp atomically. */
export function writeCacheStamp(stampPath, key, meta = {}) {
  mkdirSync(dirname(stampPath), { recursive: true });
  const tmp = `${stampPath}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ ...meta, key, updatedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
    renameSync(tmp, stampPath);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}
