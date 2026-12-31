import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { cliBuildCache, frontendBuildCache, isCacheHit, writeCacheStamp } from '../../../scripts/package/build-cache.mjs';

test('CLI cache fingerprints build inputs but excludes the web-only presentation tree', t => {
  const root = mkdtempSync(join(tmpdir(), 'claw-cli-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const key = () => cliBuildCache(root).cliKey();
  const web = join(root, 'src', 'presentation', 'web');
  mkdirSync(web, { recursive: true });
  const initial = key();
  writeFileSync(join(web, 'style.css'), 'web only');
  assert.equal(key(), initial);
  for (const input of ['src/index.ts', 'package-lock.json', 'tsconfig.json', 'scripts/build/build-cli.mjs']) {
    const path = join(root, input);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'changed');
    assert.notEqual(key(), initial, input);
    rmSync(path);
  }
});

test('CLI cache detects modified bundles and missing or extra files anywhere under dist', t => {
  const root = mkdtempSync(join(tmpdir(), 'claw-cli-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { cliStamp, cliKey } = cliBuildCache(root);
  const hit = () => isCacheHit(cliStamp, cliKey());
  const bundle = join(root, 'dist', 'bundle', 'clawminions.mjs');
  const declaration = join(root, 'dist', 'debug', 'index.d.ts');
  for (const file of [bundle, declaration]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'output');
  }
  writeCacheStamp(cliStamp, cliKey());
  assert.equal(hit(), true);
  writeFileSync(bundle, 'edited');
  assert.equal(hit(), false);
  writeFileSync(bundle, 'output');
  assert.equal(hit(), true);
  rmSync(declaration);
  assert.equal(hit(), false);
  writeFileSync(declaration, 'output');
  writeFileSync(join(root, 'dist', 'stale.js'), 'output');
  assert.equal(hit(), false);
});

test('frontend stamps track shared inputs, app-specific inputs and each app’s own dist assets', t => {
  const root = mkdtempSync(join(tmpdir(), 'claw-frontend-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(file, content) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  function hit(app) {
    const { stamp, key } = frontendBuildCache(root, app);
    return isCacheHit(stamp, key());
  }
  for (const app of ['desktop', 'mobile']) {
    write(`${app}/dist/index.html`, 'html');
    write(`${app}/dist/assets/app.js`, 'bundle');
    const { stamp, key } = frontendBuildCache(root, app);
    writeCacheStamp(stamp, key());
  }
  const hits = () => [hit('desktop'), hit('mobile')];
  assert.deepEqual(hits(), [true, true]);
  for (const [file, desktop, mobile] of [
    ['src/presentation/web/theme.css', false, false],
    ['src/presentation/view/index.ts', false, false],
    ['src/shared/model-protocol.ts', false, false],
    ['desktop/src/App.tsx', false, true],
    ['desktop/vite.config.ts', false, true],
    ['mobile/src/App.tsx', true, false],
    ['mobile/capacitor.config.ts', true, false],
    ['src/tui/index.ts', true, true],
    ['src/backend/index.ts', true, true],
    ['src/shared/guards.ts', true, true],
  ]) {
    write(file, 'changed');
    assert.deepEqual(hits(), [desktop, mobile], file);
    rmSync(join(root, file));
  }
  rmSync(join(root, 'desktop/dist/assets/app.js'));
  assert.deepEqual(hits(), [false, true]);
  write('desktop/dist/assets/app.js', 'bundle');
  rmSync(join(root, 'mobile/dist/assets/app.js'));
  assert.deepEqual(hits(), [true, false]);
});

test('NODE_ENV affects both frontends but TAURI_ENV_DEBUG only affects desktop', t => {
  const root = mkdtempSync(join(tmpdir(), 'claw-frontend-env-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const key = app => frontendBuildCache(root, app).key();
  const original = process.env;
  try {
    process.env = { ...original, NODE_ENV: 'production', TAURI_ENV_DEBUG: '' };
    const desktop = key('desktop');
    const mobile = key('mobile');
    process.env.TAURI_ENV_DEBUG = 'true';
    assert.notEqual(key('desktop'), desktop);
    assert.equal(key('mobile'), mobile);
    delete process.env.TAURI_ENV_DEBUG;
    assert.equal(key('desktop'), desktop);
    process.env.NODE_ENV = 'development';
    assert.notEqual(key('desktop'), desktop);
    assert.notEqual(key('mobile'), mobile);
  } finally {
    process.env = original;
  }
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
