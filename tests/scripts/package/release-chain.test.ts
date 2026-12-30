import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readReleaseMetadata, resolveReleaseMetadata } from '../../../scripts/package/release-metadata.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));

test('release metadata matches canonical committed versions and isolates prereleases from npm latest', () => {
  assert.deepEqual(resolveReleaseMetadata('v0.4.0', '0.4.0'), {
    tag: 'v0.4.0', version: '0.4.0', prerelease: false, dist_tag: 'latest',
  });
  for (const version of ['0.4.1-beta.1', '1.0.0-rc.0', '1.0.0-alpha-test']) {
    assert.deepEqual(resolveReleaseMetadata(`v${version}`, version), {
      tag: `v${version}`, version, prerelease: true, dist_tag: 'next',
    });
  }
  assert.throws(() => resolveReleaseMetadata('v0.4.0', '0.3.9'), /does not match package.json/);
});

test('release metadata rejects branch names, missing tags, malformed and noncanonical versions', () => {
  for (const tag of [undefined, '', 'main', '0.4.0', 'V0.4.0', 'v01.2.3', 'v1.2.3-beta..1', 'v1.2.3-01', 'v1.2.3+build', 'v1.2.3\n', 'v1.2.3\r', 'v1.2.3\nsha=injected']) {
    assert.throws(() => resolveReleaseMetadata(tag, '0.4.0'), /Invalid release tag/);
  }
});

test('release ref verification binds package version, annotated tag, HEAD and caller SHA without network', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-release-chain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_AUTHOR_DATE: '2025-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2025-01-01T00:00:00Z' },
  }).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'Release Fixture');
  git('config', 'user.email', 'release@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgsign', 'false');
  await writeFile(join(dir, 'package.json'), JSON.stringify({ version: '0.4.0' }));
  git('add', 'package.json');
  git('-c', 'core.hooksPath=', 'commit', '--quiet', '-m', 'fixture');
  git('tag', '-a', 'v0.4.0', '-m', 'fixture release');
  const sha = git('rev-parse', 'HEAD');
  assert.equal(readReleaseMetadata({ rootDir: dir, tag: 'v0.4.0', expectedSha: sha }).sha, sha);
  assert.throws(() => readReleaseMetadata({ rootDir: dir, tag: 'v0.4.0', expectedSha: '0'.repeat(40) }), /Release ref mismatch/);
  await writeFile(join(dir, 'another.txt'), 'branch-only content');
  git('add', 'another.txt');
  git('-c', 'core.hooksPath=', 'commit', '--quiet', '-m', 'different branch head');
  assert.throws(() => readReleaseMetadata({ rootDir: dir, tag: 'v0.4.0' }), /Release ref mismatch/);
  const movedSha = git('rev-parse', 'HEAD');
  git('tag', '-f', '-a', 'v0.4.0', '-m', 'moved release');
  // Matching the newly fetched tag is not enough for a push: its original event SHA must still agree.
  assert.throws(() => readReleaseMetadata({ rootDir: dir, tag: 'v0.4.0', expectedSha: sha }), /Release ref mismatch/);
  // A manual tag selection intentionally resolves the current tag instead of a branch/event SHA.
  assert.equal(readReleaseMetadata({ rootDir: dir, tag: 'v0.4.0', expectedSha: '' }).sha, movedSha);
  assert.equal(readReleaseMetadata({ rootDir: dir, tag: 'v0.4.0', expectedSha: movedSha }).sha, movedSha);
  git('tag', '-d', 'v0.4.0');
  assert.throws(() => readReleaseMetadata({ rootDir: dir, tag: 'v0.4.0', expectedSha: movedSha }));
});

test('workflow release-to-npm contract pins refs and uses explicit reusable and manual triggers only', async () => {
  const publish = await readFile(join(root, '.github/workflows/publish.yml'), 'utf8');
  const release = await readFile(join(root, '.github/workflows/release.yml'), 'utf8');
  assert.match(publish, /  workflow_call:/);
  assert.match(publish, /  workflow_dispatch:/);
  assert.doesNotMatch(publish, /\n  release:/);
  assert.ok(publish.includes('ref: refs/tags/${{ inputs.tag }}'));
  assert.ok(publish.includes('RELEASE_SHA: ${{ inputs.sha }}'));
  assert.match(publish, /gh release view/);
  assert.match(publish, /release\.isDraft/);
  assert.match(publish, /npm run version:check/);
  assert.match(publish, /npm publish --ignore-scripts --provenance --access public --tag "\$NPM_DIST_TAG"/);
  assert.ok(publish.includes('NPM_DIST_TAG: ${{ steps.meta.outputs.dist_tag }}'));
  assert.match(release, /uses: \.\/\.github\/workflows\/publish.yml/);
  assert.ok(release.includes('if: ${{ inputs.draft != true }}'));
  assert.ok(release.includes("ref: ${{ github.event_name == 'push' && github.sha || format('refs/tags/{0}', inputs.tag) }}"));
  assert.ok(release.includes("RELEASE_SHA: ${{ github.event_name == 'push' && github.sha || '' }}"));
  const tagRecheck = release.indexOf('git fetch --no-tags --force origin "refs/tags/$RELEASE_TAG:refs/tags/$RELEASE_TAG"');
  assert.ok(tagRecheck > release.indexOf('  release:'));
  const tagVerification = release.indexOf('node scripts/package/release-metadata.mjs', tagRecheck);
  assert.ok(tagVerification > tagRecheck && tagVerification < release.indexOf('- name: Publish GitHub Release'));
  assert.ok(release.includes('RELEASE_SHA: ${{ needs.verify.outputs.sha }}'));
  assert.equal((release.match(/ref: \$\{\{ needs.verify.outputs.sha \}\}/g) ?? []).length, 3);
  assert.equal((release.match(/target_commitish: \$\{\{ needs.verify.outputs.sha \}\}/g) ?? []).length, 2);
  assert.doesNotMatch(release, /set-version\.mjs/);
  assert.match(release, /sha256sum \* > SHA256SUMS.txt/);
});

test('CI has one Linux Chromium job with root, desktop and mobile dependencies', async () => {
  const ci = await readFile(join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.equal((ci.match(/\n  chromium:/g) ?? []).length, 1);
  const chromium = ci.slice(ci.indexOf('\n  chromium:'));
  assert.match(chromium, /runs-on: ubuntu-latest/);
  assert.match(chromium, /npm --prefix desktop ci/);
  assert.match(chromium, /npm --prefix mobile ci/);
  assert.match(chromium, /playwright install --with-deps chromium/);
  assert.match(chromium, /npm --prefix desktop run test:e2e/);
});
