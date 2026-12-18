#!/usr/bin/env node
/**
 * Stage self-contained runtime resources into desktop/src-tauri/resources/
 * so the packaged Tauri desktop app works completely outside the repository.
 */
import { chmod, copyFile, cp, mkdir, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoRoot = resolve(desktopDir, '..');
const resDir = join(desktopDir, 'src-tauri', 'resources');

const args = process.argv.slice(2);
const embedNode = !args.includes('--no-embed-node');

const esbuildPath = [join(repoRoot, 'node_modules', 'esbuild', 'lib', 'main.js'), join(desktopDir, 'node_modules', 'esbuild', 'lib', 'main.js')]
  .find(candidate => existsSync(candidate));
if (!esbuildPath) {
  throw new Error('esbuild not found in the repository root or desktop/ node_modules. Run "npm install" first.');
}

const { build } = await import(pathToFileURL(esbuildPath).href);

await rm(resDir, { recursive: true, force: true });
await mkdir(join(resDir, 'bridge'), { recursive: true });

// 1. Bundle ClawMinions SDK/CLI into a single zero-dependency ESM module
const sdkOut = join(resDir, 'clawminions-sdk.mjs');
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

// 2. Copy desktop NDJSON bridge modules (all non-test .mjs files + lan/ transport)
// Keep the complete bridge dependency tree in staged resources so portable builds
// work outside the repository checkout.
const bridgeSrcDir = join(desktopDir, 'bridge');
const bridgeEntries = await readdir(bridgeSrcDir, { withFileTypes: true });
for (const entry of bridgeEntries) {
  if (entry.isFile() && entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) {
    await copyFile(join(bridgeSrcDir, entry.name), join(resDir, 'bridge', entry.name));
  }
}
await cp(join(bridgeSrcDir, 'lan'), join(resDir, 'bridge', 'lan'), { recursive: true });

// 3. Optionally embed Node.js binary for 100% standalone portable execution
if (embedNode) {
  const runtimeDir = join(resDir, 'runtime');
  await mkdir(runtimeDir, { recursive: true });
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const nodeOut = join(runtimeDir, nodeName);
  await copyFile(process.execPath, nodeOut);
  if (process.platform !== 'win32') {
    await chmod(nodeOut, 0o755);
  }
}

process.stdout.write(
  `Prepared desktop resources in ${resDir} (embedNode=${embedNode})\n`,
);
