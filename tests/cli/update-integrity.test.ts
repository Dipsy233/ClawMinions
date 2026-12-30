import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseReleaseChecksum, resolveCliUpdateChannel, runCliUpdate } from '../../src/cli/update.js';

function writer() {
  let text = '';
  return { write: (chunk: string | Uint8Array) => { text += String(chunk); return true; }, read: () => text };
}

const archiveName = 'clawminions-v0.2.0-linux-x64.tar.gz';
const archiveUrl = `https://example.invalid/${archiveName}`;
const checksumUrl = 'https://example.invalid/SHA256SUMS.txt';
const archive = Buffer.from('not an archive: must never be extracted on checksum failure');
const checksum = createHash('sha256').update(archive).digest('hex');

function releaseFetch(options: { manifest?: string; checksumStatus?: number; omitChecksum?: boolean; omitArchive?: boolean }) {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async input => {
    const url = String(input);
    calls.push(url);
    if (url === archiveUrl) return new Response(archive);
    if (url === checksumUrl) return new Response(options.manifest ?? `${checksum}  ${archiveName}\n`, { status: options.checksumStatus ?? 200 });
    return new Response(JSON.stringify({
      tag_name: 'v0.2.0', html_url: 'https://example.invalid/release',
      assets: [
        ...(!options.omitArchive ? [{ name: archiveName, browser_download_url: archiveUrl, size: archive.length }] : []),
        ...(!options.omitChecksum ? [{ name: 'SHA256SUMS.txt', browser_download_url: checksumUrl, size: 0 }] : []),
      ],
    }));
  };
  return { fetchImpl, calls };
}

test('standard npm entry paths select npm; standalone runtime and source paths select archives', () => {
  assert.equal(resolveCliUpdateChannel(join('prefix', 'node_modules', 'clawminions', 'dist', 'bundle', 'clawminions.mjs')), 'npm');
  assert.equal(resolveCliUpdateChannel(join('prefix', 'node_modules', 'clawminions', 'dist', 'cli', 'index.js')), 'npm');
  assert.equal(resolveCliUpdateChannel(join('prefix', 'runtime', 'clawminions.mjs')), 'archive');
  assert.equal(resolveCliUpdateChannel(join('src', 'cli', 'index.ts')), 'archive');
});

test('npm executable symlinks are resolved before channel selection', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-npm-channel-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bundleDir = join(dir, 'node_modules', 'clawminions', 'dist', 'bundle');
  await mkdir(bundleDir, { recursive: true });
  const entry = join(bundleDir, 'clawminions.mjs');
  await writeFile(entry, '// npm fixture');
  const link = join(dir, 'clawminions');
  await symlink(entry, link);
  assert.equal(resolveCliUpdateChannel(link), 'npm');
});

test('npm updates and checks give npm guidance without checking GitHub or installing an archive', async () => {
  for (const checkOnly of [false, true]) {
    const out = writer();
    const result = await runCliUpdate({
      channel: 'npm', checkOnly, force: true, stdout: out, stderr: writer(),
      fetchImpl: async () => { throw new Error('npm channel must not fetch GitHub'); },
    });
    assert.equal(result, 0);
    assert.match(out.read(), /npm install -g clawminions@latest/);
    assert.match(out.read(), /npm view clawminions version/);
    assert.match(out.read(), /不会覆盖为免安装归档/);
  }
});

test('checksum manifest parser selects the exact asset and rejects missing, malformed and duplicate entries', () => {
  assert.equal(parseReleaseChecksum(`${'a'.repeat(64)}  other.tar.gz\r\n${checksum.toUpperCase()} *${archiveName}\r\n`, archiveName), checksum);
  assert.equal(parseReleaseChecksum(`${checksum}  ./${archiveName}\n`, archiveName), checksum);
  for (const manifest of ['', `bad  ${archiveName}`, `${checksum}  ${archiveName}.other`, `${checksum}  ${archiveName}\n${checksum} *${archiveName}`]) {
    assert.throws(() => parseReleaseChecksum(manifest, archiveName), /exactly one valid SHA-256 checksum/);
  }
});

test('archive updater fails closed on missing, unavailable, ambiguous or mismatched published checksums', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-update-integrity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const installDir = join(dir, 'installed');
  await mkdir(installDir);
  const sentinel = join(installDir, 'clawminions');
  await writeFile(sentinel, 'existing installation');
  const cases = [
    { omitChecksum: true, error: /缺少 SHA256SUMS/, archiveRequested: false },
    { checksumStatus: 503, error: /HTTP 503/, archiveRequested: false },
    { manifest: `${checksum}  unrelated.tar.gz\n`, error: /exactly one valid SHA-256/, archiveRequested: false },
    { manifest: `${checksum}  ${archiveName}\n${checksum}  ${archiveName}\n`, error: /exactly one valid SHA-256/, archiveRequested: false },
    { manifest: `${'0'.repeat(64)}  ${archiveName}\n`, error: /SHA-256 checksum mismatch/, archiveRequested: true },
  ];
  for (const scenario of cases) {
    const fixture = releaseFetch(scenario);
    const stderr = writer();
    const result = await runCliUpdate({
      channel: 'archive', currentVersion: '0.1.0', force: true,
      platform: 'linux', arch: 'x64', installDir,
      fetchImpl: fixture.fetchImpl, stdout: writer(), stderr,
    });
    assert.equal(result, 1, stderr.read());
    assert.match(stderr.read(), scenario.error);
    assert.equal(fixture.calls.includes(archiveUrl), scenario.archiveRequested);
    assert.equal(await readFile(sentinel, 'utf8'), 'existing installation');
  }
});

test('archive --check needs no checksum download; missing platform assets explain the separate npm channel', async () => {
  const fixture = releaseFetch({ omitChecksum: true });
  assert.equal(await runCliUpdate({
    channel: 'archive', currentVersion: '0.1.0', checkOnly: true,
    platform: 'linux', arch: 'x64', fetchImpl: fixture.fetchImpl, stdout: writer(), stderr: writer(),
  }), 0);
  assert.equal(fixture.calls.length, 1);
  const missing = releaseFetch({ omitArchive: true });
  const stderr = writer();
  assert.equal(await runCliUpdate({
    channel: 'archive', currentVersion: '0.1.0', platform: 'linux', arch: 'x64',
    fetchImpl: missing.fetchImpl, stdout: writer(), stderr,
  }), 1);
  assert.match(stderr.read(), /npm install -g clawminions@latest/);
  assert.match(stderr.read(), /不会自动切换渠道/);
});
