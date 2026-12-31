import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createAttachmentStore, MAX_WORKSPACE_IMAGE_BYTES, parseAttachmentUri } from '../../src/adapters/attachments/index.js';
import { attachmentHandle } from '../../src/shared/attachment.js';

const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'claw-attachments-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const blob = (id: string) => join(workspace, '.clawminions', 'attachments', id.slice(0, 2), id);
  return { root, workspace, blob, store: createAttachmentStore(workspace) };
}

test('text snapshots preserve exact UTF-8 bytes; staged addresses survive a restart without exposing workspace text', async t => {
  const { workspace, store, blob } = await fixture(t);
  const bytes = Buffer.from('\uFEFF// 示例\r\nconst name = "🦀";\t\r\n');
  const source = join(workspace, 'demo.ts');
  await writeFile(source, bytes);
  assert.equal(await store.inspect('demo.ts'), undefined);
  assert.equal(await store.readBytes('demo.ts'), undefined);
  await assert.rejects(store.resolveInput('demo.ts'), /invalid image/, 'host paths remain image-only');
  const [ref, second] = await Promise.all([store.snapshot('demo.ts'), store.snapshot('demo.ts')]);
  assert.deepEqual(ref, second);
  assert.equal(ref.kind, 'staged');
  assert.equal(ref.uri, `attachment://${digest(bytes)}.txt`);
  assert.equal(parseAttachmentUri(ref.uri)?.mime, 'text/plain');
  assert.equal(ref.name, 'demo.ts');
  assert.equal(ref.bytes, bytes.length);
  assert.deepEqual(await readFile(blob(ref.id)), bytes);
  await writeFile(source, 'changed');
  assert.notEqual((await store.snapshot('demo.ts')).id, ref.id);
  const fresh = createAttachmentStore(workspace);
  const handle = attachmentHandle(ref);
  assert.equal(handle, `att:${digest(bytes).slice(0, 16)}`);
  for (const input of [handle, ref.uri]) {
    assert.deepEqual(await fresh.inspect(input), ref);
    assert.deepEqual(await fresh.snapshot(input), ref);
    assert.deepEqual(await fresh.open(input), { ref, bytes });
  }
  for (const path of [ref.id, 'demo.ts', source, '../outside.txt']) {
    await assert.rejects(fresh.open(path), /Invalid attachment URI/);
  }
  await assert.rejects(fresh.open(handle, AbortSignal.abort()), /abort/i);
  assert.deepEqual(await fresh.resolveInput(handle, { name: '../copy.ts', caption: ' new ' }), { ...ref, name: 'copy.ts', caption: 'new' });
  assert.deepEqual(await fresh.resolveInput(ref.uri, { name: 'data:text/plain;base64,eA==' }), ref);
  for (const address of [handle, ref.uri, ref.id]) {
    assert.deepEqual(await fresh.readBytes(address), { bytes, mime: 'text/plain', sha256: ref.sha256, name: 'demo.ts' });
  }
  await assert.rejects(fresh.toDataUrl(ref), /invalid image/);
  await assert.rejects(fresh.toDataUrl({ ...ref, mime: 'image/png' }), /invalid image/);
});

test('inspect remains zero-copy; delivery and host input both pin the image. Only a basename survives re-reference', async t => {
  const { workspace, store, root, blob } = await fixture(t);
  const source = join(workspace, 'screen.gif');
  const external = join(root, 'external.gif');
  await writeFile(source, gif);
  await writeFile(external, gif);
  assert.equal((await store.inspect('screen.gif'))?.kind, 'workspace');
  assert.deepEqual(await readdir(workspace), ['screen.gif']);
  const ref = await store.snapshot('screen.gif');
  assert.equal(ref.kind, 'staged');
  assert.equal(ref.mime, 'image/gif');
  assert.equal(ref.width, 1);
  assert.equal(ref.height, 1);
  assert.deepEqual(await store.resolveInput(source, { caption: '  original ' }), { ...ref, caption: 'original' });
  assert.deepEqual(await store.resolveInput(external), { ...ref, name: 'external.gif' });
  assert.deepEqual(await store.resolveInput(source, { name: 'c:\\tmp\\version.gif' }), { ...ref, name: 'version.gif' });
  assert.deepEqual(await store.open(ref.uri), { ref, bytes: gif });
  await rm(source);
  const fresh = createAttachmentStore(workspace);
  assert.deepEqual(await fresh.snapshot(attachmentHandle(ref)), ref);
  assert.equal(await fresh.toDataUrl(ref), `data:image/gif;base64,${gif.toString('base64')}`);
  await assert.rejects(fresh.toDataUrl(ref, { maxBase64Bytes: 8 }), /base64 limit/);
  assert.deepEqual(JSON.parse(await readFile(`${blob(ref.id)}.json`, 'utf8')), { name: 'screen.gif' });
  await rm(`${blob(ref.id)}.json`);
  assert.equal((await store.inspect(ref.uri))?.name, undefined, 'legacy blobs have no labels');
  const pasted = Buffer.from(gif);
  const pending = store.stageBytes(pasted, { name: 'C:\\private\\shot.gif', caption: 'one message' });
  pasted.fill(0);
  const clipboard = await pending;
  assert.equal(clipboard.id, ref.id, 'stageBytes must not retain the caller’s mutable buffer');
  assert.equal(clipboard.name, 'shot.gif');
  assert.equal(clipboard.caption, 'one message');
  assert.deepEqual(await store.inspect(ref.uri), { ...ref, name: 'shot.gif' });
  await writeFile(`${blob(ref.id)}.json`, JSON.stringify({ name: '/etc/ali\nas.gif', caption: 'not trusted', mime: 'text/html' }));
  assert.deepEqual(await fresh.snapshot(ref.uri), { ...ref, name: 'alias.gif' });
});

test('short addresses fail closed on ambiguity, missing blobs or corruption, and ignore sidecars', async t => {
  const { root, workspace, store, blob } = await fixture(t);
  await writeFile(join(workspace, 'doc'), 'abc');
  const ref = await store.snapshot('doc');
  const handle = attachmentHandle(ref);
  const other = createAttachmentStore(root);
  await assert.rejects(other.inspect(handle), /not found/i);
  for (const invalid of [handle.toUpperCase().replace('ATT:', 'att:'), handle.slice(0, -1), `${handle}a`, 'attachment://../bad.txt']) {
    await assert.rejects(store.snapshot(invalid), /Invalid attachment URI/);
  }
  const shadow = `${ref.sha256.slice(0, 16)}${'0'.repeat(48)}.png`;
  await writeFile(blob(shadow), gif);
  await assert.rejects(store.inspect(handle), /ambiguous/i);
  await assert.rejects(store.snapshot(handle), /ambiguous/i);
  await assert.rejects(store.open(handle), /ambiguous/i);
  assert.equal(await store.readBytes(handle), undefined);
  assert.deepEqual(await store.snapshot(ref.uri), ref, 'full id remains usable');
  await rm(blob(shadow));
  await writeFile(blob(ref.id), 'xyz');
  await assert.rejects(store.snapshot(handle), /integrity mismatch/);
  await assert.rejects(store.open(handle), /integrity mismatch/);
  await assert.rejects(store.inspect(ref.uri), /integrity mismatch/);
  await assert.rejects(store.snapshot('doc'), /integrity mismatch/);
  assert.equal(await store.readBytes(ref.id), undefined);
  await rm(blob(ref.id));
  await assert.rejects(store.snapshot(handle), /not found/i);
});

test('snapshots reject binary data, fake images, oversized files and unsafe paths before staging', async t => {
  const { workspace, root, store } = await fixture(t);
  for (const [file, bytes] of [
    ['invalid.txt', Buffer.from([0xc3, 0x28])], ['binary.bin', Buffer.from('ab\x00cd')],
    ['control.dat', Buffer.from([1, 2, 3])], ['fake.PNG', Buffer.from('not a PNG')],
    ['just-magic.bin', Buffer.from('GIF89a')], ['tiny.webp', Buffer.from('RIFF0000WEBP')],
  ] as const) {
    await writeFile(join(workspace, file), bytes);
    await assert.rejects(store.snapshot(file), /binary|invalid image/);
  }
  await writeFile(join(workspace, 'large.md'), Buffer.alloc(MAX_WORKSPACE_IMAGE_BYTES + 1, 'z'));
  await assert.rejects(store.snapshot('large.md'), /too large/);
  await writeFile(join(root, 'outside.gif'), gif);
  await writeFile(join(workspace, 'inside.gif'), gif);
  await assert.rejects(store.snapshot(join(workspace, 'inside.gif')), /relative/);
  await assert.rejects(store.snapshot(join(root, 'outside.gif')), /relative/);
  await assert.rejects(store.snapshot('../outside.gif'), /outside workspace/);
  await assert.rejects(store.snapshot('.clawminions/hidden'), /\.clawminions/);
  await assert.rejects(store.snapshot('inside.gif', AbortSignal.abort()), /abort/i);
  assert.ok(!(await readdir(workspace)).includes('.clawminions'));
});

test('workspace links and redirected storage cannot cross the workspace boundary', async t => {
  const { root, workspace, store, blob } = await fixture(t);
  const external = join(root, 'external');
  await mkdir(external);
  await writeFile(join(external, 'note.txt'), 'private');
  const linkDir = (link: string) => symlink(external, link, process.platform === 'win32' ? 'junction' : 'dir');
  await linkDir(join(workspace, 'alias'));
  await assert.rejects(store.snapshot('alias/note.txt'), /outside workspace/);
  const ref = await store.stageBytes(gif);
  const bucket = dirname(blob(ref.id));
  await rename(bucket, join(external, 'old'));
  await linkDir(bucket);
  await assert.rejects(store.stageBytes(gif), /symlink/);
  await assert.rejects(store.inspect(attachmentHandle(ref)), /symlink/);
  assert.equal(await store.readBytes(ref.id), undefined);
  assert.deepEqual((await readdir(external)).sort(), ['note.txt', 'old']);
});
