#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** One canonical tag/version/dist-tag decision shared by GitHub and npm releases. */
export function resolveReleaseMetadata(tag, packageVersion) {
  const match = /^v((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?)$/.exec(tag ?? '');
  if (!match || match[0] !== tag || match[2]?.split('.').some(part => /^[0-9]+$/.test(part) && part.length > 1 && part.startsWith('0'))) {
    throw new Error(`Invalid release tag: ${tag}. Expected canonical vMAJOR.MINOR.PATCH[-prerelease].`);
  }
  const version = match[1];
  if (version !== packageVersion) {
    throw new Error(`Release tag ${tag} does not match package.json version ${packageVersion}; commit version:set changes before tagging.`);
  }
  const prerelease = Boolean(match[2]);
  return { tag, version, prerelease, dist_tag: prerelease ? 'next' : 'latest' };
}

/** Verify the checked-out commit, the named tag and any caller-pinned SHA agree. */
export function readReleaseMetadata({ rootDir, tag, expectedSha }) {
  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
  const metadata = resolveReleaseMetadata(tag, pkg.version);
  const git = (...args) => execFileSync('git', args, { cwd: rootDir, encoding: 'utf8', windowsHide: true }).trim();
  const sha = git('rev-parse', '--verify', 'HEAD^{commit}');
  const taggedSha = git('rev-parse', '--verify', `refs/tags/${metadata.tag}^{commit}`);
  if (sha !== taggedSha || (expectedSha && expectedSha !== sha)) {
    throw new Error(`Release ref mismatch: HEAD=${sha}, ${metadata.tag}=${taggedSha}, expected=${expectedSha || taggedSha}`);
  }
  return { ...metadata, sha };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const metadata = readReleaseMetadata({
      rootDir: resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
      tag: process.env.RELEASE_TAG,
      expectedSha: process.env.RELEASE_SHA,
    });
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(metadata).map(([key, value]) => `${key}=${value}\n`).join(''));
    }
    console.log(JSON.stringify(metadata));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
