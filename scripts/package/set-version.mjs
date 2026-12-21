#!/usr/bin/env node
/**
 * Synchronize or verify the ClawMinions release version across CLI, Desktop, Tauri, and Mobile manifests.
 *
 * Usage:
 *   node scripts/package/set-version.mjs <version>     # e.g. 0.2.0 or v0.2.0
 *   node scripts/package/set-version.mjs --check       # verify all files match package.json
 *   node scripts/package/set-version.mjs --check=0.2.0 # verify all files match 0.2.0
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function normalizeVersion(raw) {
  return String(raw ?? '').trim().replace(/^v/i, '');
}

const checkFlag = argv.find(a => a === '--check' || a.startsWith('--check='));
const positional = argv.filter(a => !a.startsWith('-'));

if (argv.includes('--help') || argv.includes('-h') || (!checkFlag && positional.length === 0)) {
  process.stdout.write(`ClawMinions version synchronization tool

Usage:
  node scripts/package/set-version.mjs <version>
  node scripts/package/set-version.mjs --check[=<version>]
`);
  process.exit(0);
}

const rootPkgPath = join(rootDir, 'package.json');
const rootPkg = JSON.parse(readFileSync(rootPkgPath, 'utf8'));
const targetVersion = checkFlag
  ? normalizeVersion(checkFlag.includes('=') ? checkFlag.slice('--check='.length) : (positional[0] ?? rootPkg.version))
  : normalizeVersion(positional[0]);

if (!SEMVER_RE.test(targetVersion)) {
  process.stderr.write(`Invalid SemVer version: "${targetVersion}". Expected e.g. 0.2.0 or 0.2.0-rc.1\n`);
  process.exit(2);
}

const checkOnly = Boolean(checkFlag);
const mismatches = [];
const updated = [];

function updateTextFile(relPath, transform) {
  const fullPath = join(rootDir, relPath);
  if (!existsSync(fullPath)) return;
  const orig = readFileSync(fullPath, 'utf8');
  const next = transform(orig);
  if (next !== orig) {
    if (checkOnly) {
      mismatches.push(relPath);
    } else {
      writeFileSync(fullPath, next, 'utf8');
      updated.push(relPath);
    }
  }
}

function updateJsonVersion(relPath, targetKey = 'top') {
  updateTextFile(relPath, raw => {
    const parsed = JSON.parse(raw);
    if (targetKey === 'top' && parsed.version === targetVersion) {
      return raw;
    }
    if (targetKey === 'lock' && parsed.version === targetVersion && parsed.packages?.['']?.version === targetVersion) {
      return raw;
    }
    if (targetKey === 'lock') {
      // Replace the root package-lock version and packages[""] version only.
      let count = 0;
      return raw.replace(/("version"\s*:\s*)"[^"]+"/g, (match, prefix) => {
        if (count < 2) {
          count++;
          return `${prefix}"${targetVersion}"`;
        }
        return match;
      });
    }
    // Replace only the first top-level "version": "..." field, preserving indentation, arrays, and EOL.
    return raw.replace(/("version"\s*:\s*)"[^"]+"/, `$1"${targetVersion}"`);
  });
}

// 1. Root & desktop npm manifests + lockfiles
updateJsonVersion('package.json', 'top');
updateJsonVersion('package-lock.json', 'lock');
updateJsonVersion('desktop/package.json', 'top');
updateJsonVersion('desktop/package-lock.json', 'lock');
updateJsonVersion('mobile/package.json');
updateJsonVersion('mobile/package-lock.json', 'lock');
updateTextFile('mobile/android/app/build.gradle', raw => {
  // Reserve three digits each for minor and patch. Prereleases share the base code.
  const [major, minor, patch] = targetVersion.split('-')[0].split('.').map(Number);
  const code = major * 1_000_000 + minor * 1_000 + patch + 1;
  if (minor >= 1000 || patch >= 1000 || code > 2_100_000_000) throw new Error('Version exceeds Android versionCode range');
  return raw.replace(/versionCode \d+/, `versionCode ${code}`)
    .replace(/versionName "[^"]+"/, `versionName "${targetVersion}"`);
});

// 2. TypeScript source constants
updateTextFile('src/shared/update.ts', raw =>
  raw.replace(/export const APP_VERSION = '[^']+';/, `export const APP_VERSION = '${targetVersion}';`),
);
updateTextFile('desktop/src/lib/updateCheck.ts', raw =>
  raw.replace(/export const DESKTOP_APP_VERSION = '[^']+';/, `export const DESKTOP_APP_VERSION = '${targetVersion}';`),
);

// 3. Tauri config, Cargo.toml, Cargo.lock
updateJsonVersion('desktop/src-tauri/tauri.conf.json', 'top');
updateTextFile('desktop/src-tauri/Cargo.toml', raw =>
  raw.replace(/(\[package\][\s\S]*?^version\s*=\s*)"[^"]+"/m, `$1"${targetVersion}"`),
);
updateTextFile('desktop/src-tauri/Cargo.lock', raw =>
  raw.replace(/(\[\[package\]\]\r?\nname = "clawminions-desktop"\r?\nversion = )"[^"]+"/, `$1"${targetVersion}"`),
);

// 4. Desktop bridge fallback version strings
updateTextFile('desktop/bridge/server.mjs', raw =>
  raw
    .replace(/(appVersion:\s*bridge\.appVersion\s*\?\?\s*claw\.APP_VERSION\s*\?\?\s*)'[^']+'/g, `$1'${targetVersion}'`)
    .replace(/(:\s*\(bridge\.appVersion\s*\?\?\s*claw\.APP_VERSION\s*\?\?\s*)'[^']+'/g, `$1'${targetVersion}'`),
);

if (checkOnly) {
  if (mismatches.length > 0) {
    process.stderr.write(`Version mismatch against ${targetVersion} in:\n  - ${mismatches.join('\n  - ')}\n`);
    process.stderr.write(`Run: node scripts/package/set-version.mjs ${targetVersion}\n`);
    process.exit(1);
  }
  process.stdout.write(`All manifests match version ${targetVersion}.\n`);
} else if (updated.length > 0) {
  process.stdout.write(`Updated version to ${targetVersion} in ${updated.length} file(s):\n  - ${updated.join('\n  - ')}\n`);
} else {
  process.stdout.write(`All manifests already at version ${targetVersion}.\n`);
}
