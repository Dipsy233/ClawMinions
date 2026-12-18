#!/usr/bin/env node
/**
 * Stage self-contained runtime resources into desktop/src-tauri/resources/
 * so the packaged Tauri desktop app works completely outside the repository.
 *
 * Uses content-hash caching to skip unchanged SDK bundling, bridge copies,
 * and ~70MB Node.js runtime copies. Pass `--force` to rebuild unconditionally.
 */
import { chmod, copyFile, cp, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeInputsHash, isCacheHit, writeCacheStamp } from '../../../scripts/package/build-cache.mjs';

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoRoot = resolve(desktopDir, '..');
const resDir = join(desktopDir, 'src-tauri', 'resources');
const cacheDir = join(repoRoot, '.clawminions-cache');

const args = process.argv.slice(2);
const embedNode = !args.includes('--no-embed-node');
const forceBuild = args.includes('--force');

const esbuildPath = [join(repoRoot, 'node_modules', 'esbuild', 'lib', 'main.js'), join(desktopDir, 'node_modules', 'esbuild', 'lib', 'main.js')]
  .find(candidate => existsSync(candidate));
if (!esbuildPath) {
  throw new Error('esbuild not found in the repository root or desktop/ node_modules. Run "npm install" first.');
}

await mkdir(resDir, { recursive: true });

// 1. Bundle ClawMinions SDK/CLI into a single zero-dependency ESM module (cached)
const sdkOut = join(resDir, 'clawminions-sdk.mjs');
const sdkStamp = join(cacheDir, 'desktop-sdk.json');
const sdkHash = computeInputsHash(repoRoot, ['src', 'package.json', 'tsconfig.json', 'desktop/scripts/build/prepare-resources.mjs']);

if (!forceBuild && isCacheHit(sdkStamp, sdkHash, [sdkOut])) {
  process.stdout.write('  [cache hit] clawminions-sdk.mjs unchanged, skipped.\n');
} else {
  const { build } = await import(pathToFileURL(esbuildPath).href);
  await build({
    absWorkingDir: repoRoot,
    entryPoints: [join(repoRoot, 'src', 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile: sdkOut,
    minifySyntax: true,
    legalComments: 'none',
    logLevel: 'warning',
  });
  writeCacheStamp(sdkStamp, sdkHash, { target: 'desktop-sdk' });
}

// 2. Copy desktop NDJSON bridge modules (all non-test .mjs files + lan/ transport)
const bridgeResDir = join(resDir, 'bridge');
const bridgeStamp = join(cacheDir, 'desktop-bridge.json');
const bridgeHash = computeInputsHash(repoRoot, ['desktop/bridge'], [], {
  filter: rel => !rel.endsWith('.test.mjs'),
});

if (!forceBuild && isCacheHit(bridgeStamp, bridgeHash, [join(bridgeResDir, 'server.mjs')])) {
  process.stdout.write('  [cache hit] bridge resources unchanged, skipped.\n');
} else {
  await rm(bridgeResDir, { recursive: true, force: true });
  await mkdir(bridgeResDir, { recursive: true });
  const bridgeSrcDir = join(desktopDir, 'bridge');
  const bridgeEntries = await readdir(bridgeSrcDir, { withFileTypes: true });
  for (const entry of bridgeEntries) {
    if (entry.isFile() && entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) {
      await copyFile(join(bridgeSrcDir, entry.name), join(bridgeResDir, entry.name));
    }
  }
  await cp(join(bridgeSrcDir, 'lan'), join(bridgeResDir, 'lan'), { recursive: true });
  writeCacheStamp(bridgeStamp, bridgeHash, { target: 'desktop-bridge' });
}

// 3. Optionally embed Node.js binary for 100% standalone portable execution
const runtimeDir = join(resDir, 'runtime');
if (embedNode) {
  await mkdir(runtimeDir, { recursive: true });
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const nodeOut = join(runtimeDir, nodeName);
  const srcStat = await stat(process.execPath);
  const dstStat = existsSync(nodeOut) ? await stat(nodeOut) : null;
  if (!forceBuild && dstStat && dstStat.size === srcStat.size) {
    process.stdout.write(`  [cache hit] ${nodeName} runtime unchanged, skipped.\n`);
  } else {
    await copyFile(process.execPath, nodeOut);
    if (process.platform !== 'win32') {
      await chmod(nodeOut, 0o755);
    }
  }
} else if (existsSync(runtimeDir)) {
  await rm(runtimeDir, { recursive: true, force: true });
}

process.stdout.write(
  `Prepared desktop resources in ${resDir} (embedNode=${embedNode})\n`,
);
