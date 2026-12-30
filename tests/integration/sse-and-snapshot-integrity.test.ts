import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { assembleSseText, readSseResponse } from '../../src/adapters/llm/transport.js';
import { createSnapshotAdapter } from '../../src/adapters/snapshot/index.js';

function byteStream(wire: string): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of new TextEncoder().encode(wire)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }));
}

test('SSE preserves event names, multiline data and UTF-8 across split CRLF, lone CR and EOF', async () => {
  const wire = '\uFEFFevent: content_block_delta\r\ndata: {"index": 0,\r\n: heartbeat\r\n'
    + 'data: "delta":\r\ndata:{"type":"text_delta","text":"你好🌍"}}\r\n\r\n'
    + 'event: message_delta\rdata: {"delta":\rdata: {"stop_reason":"end_turn"}}\r\r'
    + 'event: message_stop\ndata: {\ndata: }';
  let first = 0;
  const deltas: string[] = [];
  const result = await readSseResponse(byteStream(wire), 'anthropic-messages', undefined, undefined,
    () => { first++; }, delta => { deltas.push(delta.text); });
  assert.equal(first, 1);
  assert.deepEqual(deltas, ['你好🌍']);
  assert.deepEqual(result.content, [{ type: 'text', text: '你好🌍' }]);
  assert.equal(result.stop_reason, 'end_turn');
  assert.deepEqual(assembleSseText(wire, 'anthropic-messages'), result);
});

test('SSE accepts adjacent JSON lines without blank separators and stops at DONE', async () => {
  const wire = 'data: {"choices":[{"delta":{"content":"A"}}]}\n'
    + 'data:{"choices":[{"delta":{"content":"B"}}]}\r\n'
    + 'data: [DONE]\rdata: invalid\r\r';
  const result = await readSseResponse(byteStream(wire), 'openai-chat');
  assert.deepEqual(assembleSseText(wire, 'openai-chat'), result);
  assert.deepEqual(result, assembleSseText('data: {"choices":[{"delta":{"content":"AB"}}]}\n\ndata: [DONE]', 'openai-chat'));
});

test('Responses multiline error cancels the stream without waiting for a subsequent frame', { timeout: 5000 }, async () => {
  const wire = 'event: error\rdata: {"code":"context_length_exceeded",\rdata: "message":"fixture context too long"}\r\r';
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(wire)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(readSseResponse(new Response(body), 'openai-responses'), /fixture context too long/);
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
  assert.throws(() => assembleSseText(wire, 'openai-responses'), /fixture context too long/);
});

test('Gemini multiline data requires valid JSON even in a final unterminated frame', async () => {
  const wire = 'data:{"candidates":[\ndata: {"finishReason":"STOP"}\ndata: ]}';
  const expected = assembleSseText('data:{"candidates":[{"finishReason":"STOP"}]}\n\n', 'google-gemini');
  assert.deepEqual(await readSseResponse(byteStream(wire), 'google-gemini'), expected);
  assert.deepEqual(assembleSseText(wire, 'google-gemini'), expected);
  await assert.rejects(readSseResponse(byteStream(wire.slice(0, -1)), 'google-gemini'), /invalid JSON/);
});

async function workspace(t: TestContext, useGit = true) {
  const dir = await mkdtemp(join(tmpdir(), 'claw-snapshot-integrity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (useGit) execFileSync('git', ['init', '-q'], { cwd: dir });
  const snapshots = join(dir, '.clawminions', 'snapshots');
  const adapter = createSnapshotAdapter(dir, 'git-shadow');
  return { dir, snapshots, adapter };
}

test('git-shadow hashes raw stored bytes and restores duplicate, empty and multi-chunk blobs', async t => {
  const { dir, snapshots, adapter } = await workspace(t);
  const data = Buffer.alloc(256 * 1024 + 11, Buffer.from([0, 10, 13, 0xff, 1]));
  await writeFile(join(dir, 'a.bin'), data);
  await writeFile(join(dir, 'b.bin'), data);
  await writeFile(join(dir, 'empty'), '');
  const id = await adapter.capture();
  const manifest = JSON.parse(await readFile(join(snapshots, id, 'manifest.json'), 'utf8'));
  assert.equal(manifest.kind, 'git-shadow');
  for (const entry of manifest.entries) {
    const stored = execFileSync('git', ['cat-file', 'blob', entry.blob], { cwd: dir });
    assert.equal(entry.hash, createHash('sha256').update(stored).digest('hex'));
  }
  await rm(join(dir, 'a.bin'));
  await mkdir(join(dir, 'a.bin'));
  await writeFile(join(dir, 'a.bin', 'added'), 'remove me');
  await writeFile(join(dir, 'b.bin'), 'changed');
  await rm(join(dir, 'empty'));
  await adapter.restore(id);
  assert.deepEqual(await readFile(join(dir, 'a.bin')), data);
  assert.deepEqual(await readFile(join(dir, 'b.bin')), data);
  assert.equal((await readFile(join(dir, 'empty'))).length, 0);
  assert.deepEqual(await readdir(snapshots), [id]);
  assert.equal((await readdir(dir)).some(name => name.startsWith('.claw-tmp-')), false);
});

test('git-shadow preflights every in-scope hash before replacing or deleting any workspace file', async t => {
  const { dir, snapshots, adapter } = await workspace(t);
  await writeFile(join(dir, 'a'), 'before');
  await writeFile(join(dir, 'b'), 'original');
  const id = await adapter.capture();
  const manifestPath = join(snapshots, id, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifest.kind, 'git-shadow');
  // The wrong object exists and is also referenced by a valid entry; b itself is unchanged.
  manifest.entries[1].blob = manifest.entries[0].blob;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(join(dir, 'a'), 'newer');
  await writeFile(join(dir, 'added'), 'keep me');
  await assert.rejects(adapter.restore(id), /blob hash mismatch/);
  assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'newer');
  assert.equal(await readFile(join(dir, 'added'), 'utf8'), 'keep me');
  assert.deepEqual(await readdir(snapshots), [id]);
  manifest.entries[1].blob = '0'.repeat(manifest.entries[0].blob.length);
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(adapter.restore(id), /blob is missing or corrupt/);
  assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'newer');
  assert.equal(await readFile(join(dir, 'added'), 'utf8'), 'keep me');
  assert.deepEqual(await readdir(snapshots), [id]);
  await adapter.restore(id, undefined, ['a']);
  assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'before');
  assert.equal(await readFile(join(dir, 'added'), 'utf8'), 'keep me');
});

test('restore publishes by replacement rather than truncating the current file through a hard link', async t => {
  for (const useGit of [false, true]) {
    const { dir, adapter } = await workspace(t, useGit);
    const original = join(dir, 'original');
    const alias = join(dir, 'alias');
    await writeFile(original, 'captured');
    const id = await adapter.capture();
    await writeFile(original, 'subsequent');
    await link(original, alias);
    await adapter.restore(id, undefined, ['original']);
    assert.equal(await readFile(original, 'utf8'), 'captured');
    assert.equal(await readFile(alias, 'utf8'), 'subsequent');
  }
});
