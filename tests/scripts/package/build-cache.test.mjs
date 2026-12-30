import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { cliBuildCache, isCacheHit, writeCacheStamp } from '../../../scripts/package/build-cache.mjs';

test('CLI and release cache require the lockfile fingerprint and complete CLI artifacts', t => {
  const root = mkdtempSync(join(tmpdir(), 'claw-cli-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lock = join(root, 'package-lock.json');
  writeFileSync(lock, 'v1');
  const { cliStamp, cliHash, cliOutputs } = cliBuildCache(root);
  assert.deepEqual(cliOutputs, ['index.js', 'index.d.ts', 'bundle/clawminions.mjs'].map(file => join(root, 'dist', file)));
  const hit = () => isCacheHit(cliStamp, cliBuildCache(root).cliHash, cliOutputs);
  writeCacheStamp(cliStamp, cliHash);
  assert.equal(hit(), false);
  for (const file of cliOutputs) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'output');
  }
  assert.equal(hit(), true);
  writeFileSync(lock, 'v2');
  assert.equal(hit(), false);
  writeCacheStamp(cliStamp, cliBuildCache(root).cliHash);
  assert.equal(hit(), true);
  rmSync(join(root, 'dist', 'bundle', 'clawminions.mjs'));
  assert.equal(hit(), false);
});

test('an unreadable cache stamp is a miss and a failed replace leaves no temporary files', t => {
  const root = mkdtempSync(join(tmpdir(), 'claw-stamp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stamp = join(root, 'stamp.json');
  writeFileSync(stamp, '{');
  assert.equal(isCacheHit(stamp, 'key'), false);
  rmSync(stamp);
  mkdirSync(stamp);
  assert.throws(() => writeCacheStamp(stamp, 'key'));
  assert.deepEqual(readdirSync(root), ['stamp.json']);
});
