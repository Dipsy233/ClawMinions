import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAttachmentStore } from '../../src/adapters/attachments/index.js';
import { createWorkspaceCapabilities } from '../../src/capabilities/workspace/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import { formatMessageAttachments } from '../../src/runners/llm-loop/index.js';
import type { AttachmentRef, JsonObject } from '../../src/core/types/index.js';

test('attachment-only sends pin text, use canonical read keys and stay independent of the working file', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-text-delivery-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const path = join(workspace, 'notes.md');
  await writeFile(path, 'a\r\n第二行\r\nend\n');
  await writeFile(join(workspace, 'binary'), Buffer.from([0, 1]));
  const capabilities = [...createOrgCapabilities(), ...createWorkspaceCapabilities()];
  let attachment: AttachmentRef | undefined;
  const runtime = new Runtime({ workspace, capabilities, runner: {
    async run(ctx) {
      const read = (path: string, opts?: JsonObject) => ctx.invoke('read', { path, ...opts }) as Promise<JsonObject>;
      await assert.rejects(ctx.invoke('send', { to: 'user', attachments: ['notes.md', 'binary'] }), /binary/);
      await assert.rejects(ctx.invoke('send', { to: 'user', attachments: [] }), /content/);
      assert.equal(runtime.getUserMessages().length, 0);
      const receipt = await ctx.invoke('send', { to: 'user', attachments: ['notes.md', './notes.md'] }) as { attachments: string[] };
      const mail = runtime.getUserMessages()[0]!;
      assert.equal(mail.content, '[Attachments]');
      assert.equal(mail.attachments?.length, 1);
      attachment = mail.attachments![0]!;
      assert.equal(attachment.mime, 'text/plain');
      assert.equal(attachment.name, 'notes.md');
      const handle = `att:${attachment.sha256.slice(0, 16)}`;
      assert.deepEqual(receipt.attachments, [handle]);
      assert.doesNotMatch(formatMessageAttachments([attachment]), /第二行|attachment:\/\//);
      await writeFile(path, 'changed');
      const slice = await read(handle, { startLine: 3, endLine: 2 });
      assert.equal(slice.rangeSwapped, true);
      assert.equal(slice.content, '2| 第二行\n3| end\n');
      assert.equal((await read(attachment.uri, { startLine: 2, endLine: 2 })).unchanged, true);
      assert.equal((await read(handle, { startLine: 2, endLine: 2, force: true })).content, '2| 第二行\n');
      assert.equal((await read(handle)).content, '1| a\n2| 第二行\n3| end\n');
      assert.equal((await read('notes.md')).content, '1| changed');
      await ctx.invoke('sleep', {});
      return {};
    },
  } });
  await runtime.start({ name: 'lead', instructions: 'work', model: 'm', capabilities: capabilities.map(c => ({ name: c.name, delegable: true })) });
  assert.equal((await runtime.run()).status, 'completed', runtime.get(runtime.rootId).lastError);
  assert.ok(attachment);
});

test('send-only members can relay previously delivered snapshots, not stage files or access unrelated handles', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-relay-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const store = createAttachmentStore(workspace);
  await writeFile(join(workspace, 'one.md'), 'one');
  await writeFile(join(workspace, 'two.md'), 'two');
  const first = { ...await store.snapshot('one.md'), name: 'alias.md', caption: 'review "this"\nfile' };
  const second = await store.snapshot('two.md');
  const handle = `att:${first.sha256.slice(0, 16)}`;
  const capabilities = [...createOrgCapabilities(), ...createWorkspaceCapabilities()];
  const runtime = new Runtime({ workspace, capabilities, runner: {
    async run(ctx) {
      if (!ctx.minion.parentId) {
        assert.doesNotMatch(formatMessageAttachments([first], false), /read\(|\nfile/);
        await assert.rejects(ctx.invoke('send', { to: 'user', attachments: ['two.md'] }), /not held: read/);
        await assert.rejects(ctx.invoke('send', { to: 'user', attachments: [second.uri] }), /not held: read/);
        await assert.rejects(ctx.invoke('send', { to: 'user', attachments: ['att:ffffffffffffffff'] }), /not held: read/);
        await ctx.invoke('send', { to: 'user', attachments: [handle, first.uri] });
      }
      await ctx.invoke('sleep', {});
      return {}; // The runtime retains received refs even for runners that don't return their own history.
    },
  } });
  const root = await runtime.start({ name: 'lead', instructions: 'work', model: 'm', initialMessage: 'relay',
    capabilities: ['send', 'sleep'].map(name => ({ name, delegable: false })) }, { attachments: [first] });
  assert.equal((await runtime.run()).status, 'completed', runtime.get(root.id).lastError);
  assert.deepEqual(runtime.getUserMessages().map(m => m.attachments), [[first]]);
  const firstId = runtime.getUserMessages()[0]!.id;
  assert.equal((await runtime.continueRun('relay again')).status, 'completed', runtime.get(root.id).lastError);
  assert.notEqual(runtime.getUserMessages()[0]!.id, firstId);
  assert.deepEqual(runtime.getUserMessages().map(m => m.attachments), [[first]]);
  assert.ok(runtime.get(root.id).history.length >= 2);
});
