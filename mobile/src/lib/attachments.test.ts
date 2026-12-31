import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AttachmentRef } from '../types/lan';
import { attachmentScope, createAttachmentLoader } from './attachments';

const image: AttachmentRef = {
  id: 'result', kind: 'workspace', uri: 'result.png', sha256: 'b'.repeat(64), mime: 'image/png', bytes: 42,
};

test('attachment cache and in-flight loads isolate hosts, workspaces, sessions and versions', async () => {
  const session = { address: 'http://one', activeWorkspaceKey: 'A', activeSessionKey: 'run', activeRunId: 'run' };
  const scopes = [session, { ...session, address: 'http://two' }, { ...session, activeWorkspaceKey: 'B' },
    { ...session, activeSessionKey: 'next' }].map(attachmentScope);
  assert.equal(new Set(scopes).size, 4);
  const requests: string[] = [];
  let resolveFirst!: (blob: Blob) => void;
  const first = new Promise<Blob>(resolve => { resolveFirst = resolve; });
  const [old, ...others] = scopes.map(scope => createAttachmentLoader(scope, async (ref, actualScope) => {
    requests.push(actualScope);
    return requests.length === 1 ? first : new Blob([actualScope, ref.sha256!]);
  }));
  const pending = old!.load(image);
  const duplicate = old!.load({ ...image, name: 'another.png', caption: 'same bytes' });
  const updated = { ...image, sha256: 'c'.repeat(64) };
  const nextImage = await old!.load(updated);
  const fresh = await Promise.all(others.map(loader => loader.load(image)));
  resolveFirst(new Blob(['old']));
  assert.equal(await duplicate, await pending);
  assert.notEqual(await pending, nextImage);
  assert.equal(await old!.load(updated), nextImage);
  for (const [i, loader] of others.entries()) {
    const cached = await loader.load(image);
    assert.equal(cached, fresh[i]);
    assert.equal(await cached.text(), loader.scope + image.sha256);
  }
  assert.deepEqual(requests, [scopes[0], ...scopes]);
});

test('failed network requests and undecodable images never poison the retry cache', async () => {
  let requests = 0;
  const loader = createAttachmentLoader('room', async () => {
    requests++;
    if (requests === 1) throw new Error('offline');
    return new Blob([String(requests)]);
  });
  await assert.rejects(loader.load({ ...image, sha256: undefined }), /版本/);
  await assert.rejects(loader.load(image), /offline/);
  const invalid = await loader.load(image);
  loader.discard(image, invalid);
  const valid = await loader.load(image);
  loader.discard(image, invalid);
  assert.equal(await loader.load(image), valid);
  assert.equal(requests, 3);
});
