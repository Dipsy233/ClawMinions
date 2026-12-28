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

function collectFiles(rootDir, targetPath, ignoreDirs, out) {
  if (!existsSync(targetPath)) return;
  const st = statSync(targetPath);
  if (st.isFile()) {
    out.push(targetPath);
    return;
  }
  if (!st.isDirectory()) return;
  const entries = readdirSync(targetPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (ignoreDirs.has(entry.name)) continue;
    const full = join(targetPath, entry.name);
    if (entry.isDirectory()) {
      collectFiles(rootDir, full, ignoreDirs, out);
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
    collectFiles(rootDir, abs, ignoreDirs, files);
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
  const cliHash = computeInputsHash(rootDir, ['src', 'package.json', 'package-lock.json', 'tsconfig.json', 'scripts/build']);
  const cliOutputs = ['index.js', 'index.d.ts', 'prompts/prime.txt', 'bundle/clawminions.mjs']
    .map(file => join(rootDir, 'dist', file));
  return { cliStamp, cliHash, cliOutputs };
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
