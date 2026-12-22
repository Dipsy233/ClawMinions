import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { build } from '../tests/helpers/bundle.mjs';
import { createDesktopMediaServer } from './desktop-media.mjs';
import { createQuestionClaims } from './question-claims.mjs';
import { getFileDiff } from './workspace-files.mjs';
import { mergeLanSavedProfileWithExisting } from './lan-rpc.mjs';

const compiled = await build({
  stdin: { contents: `export { collectTouchedFiles } from '@claw-web/lib/format';
    export { MarkdownText as DesktopMarkdown } from './src/components/MarkdownText';
    export { MarkdownText as MobileMarkdown } from '../mobile/src/components/MarkdownText';
    export { createElement } from 'react'; export { renderToStaticMarkup } from 'react-dom/server';
    export { initialView, reduce } from '@claw-view';`, resolveDir: resolve('desktop'), loader: 'tsx' },
  absWorkingDir: resolve('desktop'), bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'silent',
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', compiled.outputFiles[0].text)(mod, mod.exports, createRequire(import.meta.url));
const { collectTouchedFiles, DesktopMarkdown, MobileMarkdown, createElement, renderToStaticMarkup, initialView, reduce } = mod.exports;

test('touched-file projection only revisits in-flight records and invalidates equal-length snapshots', () => {
  let reads = 0;
  const running = { seq: 1, kind: 'act', status: 'running', toolName: 'write', toolArgs: '{"path":"new.ts"}' };
  const items = Array.from({ length: 2000 }, (_, i) => new Proxy({ seq: i + 2, kind: 'act', status: 'done', toolName: 'read' }, {
    get(target, key, receiver) { reads++; return Reflect.get(target, key, receiver); },
  }));
  const view = { runId: 'projection', items: [running, ...items], order: [], members: {} };
  const files = [{ path: 'new.ts', op: 'M' }, { path: 'old.ts', op: 'M' }];
  collectTouchedFiles(view, files);
  reads = 0; collectTouchedFiles(view, files);
  assert.ok(reads < 20, `warm tick touched ${reads} historical properties`);
  running.status = 'done';
  assert.equal(collectTouchedFiles(view, files)[0].currentInputTouched, true);
  view.items = [{ ...running, toolArgs: '{"path":"old.ts"}' }];
  assert.deepEqual(collectTouchedFiles(view, files).map(file => file.currentInputTouched), [false, true]);
  view.items = [{ ...running }];
  assert.deepEqual(collectTouchedFiles(view, files).map(file => file.currentInputTouched), [true, false]);
});

test('desktop and mobile share safe Markdown images, nested lists, tables, tasks and headings', () => {
  assert.equal(DesktopMarkdown, MobileMarkdown);
  const html = renderToStaticMarkup(createElement(MobileMarkdown, { text: '###### Heading\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n- [x] task\n  - child\n    - grandchild\n\n![image](https://example.com/image.png)\n\n[bad](javascript:alert(1))\n\n<script>alert(1)</script>' }));
  assert.match(html, /<h6>/); assert.match(html, /<table/); assert.match(html, /checked/);
  assert.equal((html.match(/<ul\b/g) || []).length, 3);
  assert.match(html, /<img/); assert.doesNotMatch(html, /href="javascript:|<script>/);
});

test('user inbox uses explicit messages and never promotes runtime completion to a delivery', () => {
  const view = initialView();
  const data = { from: 'worker', to: 'user', content: 'Question?' };
  for (const id of ['m1', 'm2']) {
    reduce(view, { type: 'mailbox.send', minionId: 'worker', data: { ...data, messageId: id } });
    reduce(view, { type: 'user.message', minionId: 'worker', data: { ...data, messageId: id } });
  }
  reduce(view, { type: 'runtime.complete', minionId: 'root', data: { output: 'other' } });
  assert.deepEqual(view.items.map(({ kind, from, to, text, messageId }) => [kind, from, to, text, messageId]), [
    ['msg', 'worker', 'user', 'Question?', 'm1'],
    ['msg', 'worker', 'user', 'Question?', 'm2'],
  ]);
  assert.equal(view.deliveryOutput, undefined);
  assert.equal(view.deliveryActorId, undefined);
});

test('full live draft retains multiline deltas and is cleared on model completion', () => {
  const view = initialView();
  reduce(view, { type: 'runtime.start', runId: 'draft', data: {} });
  reduce(view, { type: 'minion.spawn', minionId: 'root', data: { name: 'orchestrator' } });
  const text = `First line\n${'body '.repeat(180)}\nLast line`;
  for (const delta of [text.slice(0, 16), text.slice(16)]) reduce(view, { type: 'model.delta', minionId: 'root', data: { kind: 'text', delta, requestId: 'r1' }, ephemeral: true });
  assert.equal(view.members.root.liveDraft, text);
  assert.equal(view.members.root.liveText, 'Last line');
  reduce(view, { type: 'model.complete', minionId: 'root', data: { requestId: 'r1' } });
  assert.equal(view.members.root.liveDraft, undefined);
});

test('desktop media uses scoped Bearer binary requests, validates origins and closes tickets', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'claw-media-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const media = createDesktopMediaServer(); t.after(() => media.close());
  const ticket = await media.open(directory);
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  assert.equal((await fetch(`${ticket.origin}/image`)).status, 401);
  assert.equal((await fetch(`${ticket.origin}/image`, { headers: { Origin: 'https://evil.example', Authorization: `Bearer ${ticket.token}` } })).status, 403);
  const response = await fetch(`${ticket.origin}/image?name=image.gif`, { method: 'POST', body: gif, headers: { Authorization: `Bearer ${ticket.token}` } });
  assert.equal(response.status, 200);
  const ref = await response.json();
  assert.doesNotMatch(JSON.stringify(ref), /base64|data:image/);
  const image = await fetch(`${ticket.origin}/image?uri=${encodeURIComponent(ref.uri)}`, { headers: { Authorization: `Bearer ${ticket.token}` } });
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), gif);
  assert.equal((await fetch(`${ticket.origin}/image?uri=..%2Fsecret.png`, { headers: { Authorization: `Bearer ${ticket.token}` } })).status, 400);
});

test('large Git differences can be fetched beyond the first 500 lines without missing rows', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'claw-paged-diff-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = args => execFileSync('git', args, { cwd: directory, encoding: 'utf8' });
  git(['init', '-q']);
  await writeFile(join(directory, 'large.txt'), 'old\n'); git(['add', 'large.txt']);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial']);
  await writeFile(join(directory, 'large.txt'), Array.from({ length: 1200 }, (_, i) => `new ${i}`).join('\n') + '\n');
  const all = []; let offset = 0;
  do {
    const page = await getFileDiff(directory, 'large.txt', { offset });
    all.push(...page.lines);
    offset = page.nextOffset;
  } while (offset !== undefined);
  assert.deepEqual(all, git(['diff', 'HEAD', '--unified=3', '--', 'large.txt']).split(/\r?\n/));
});

test('concurrent desktop/mobile answers have one winner and stale questions receive 409', async () => {
  const question = { type: 'user.question', seq: 7, timestamp: '2026-01-01T00:00:00Z', data: { question: 'Approve?' } };
  let events = [question];
  const claim = createQuestionClaims(async () => ({ events }));
  const resolved = { sessionKey: 'ws__run', runId: 'run' };
  const expected = { text: 'Approve?', at: Date.parse(question.timestamp) };
  const results = await Promise.allSettled([claim(resolved, expected), claim(resolved, expected)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.status, 409);
  events = [...events, { type: 'user.resume' }];
  await assert.rejects(claim(resolved, expected), error => error.status === 409);
  events = [{ ...question, seq: 9, timestamp: '2026-01-01T00:01:00Z' }];
  await claim(resolved, { ...expected, at: Date.parse(events[0].timestamp) });

  events = [{ ...question, seq: 10, data: { mergedQuestion: 'Approve private value?' } }];
  const masked = { ...expected, text: 'Approve [redacted]?' };
  await assert.rejects(claim(resolved, masked), error => error.status === 409);
  const release = await claim(resolved, masked, text => text.replace('private value', '[redacted]'));
  const original = { ...expected, text: events[0].data.mergedQuestion };
  await assert.rejects(claim(resolved, original), error => error.status === 409);
  release();
  await claim(resolved, original);
});

test('LAN profile merge preserves unknown advanced extensions but respects explicit null', () => {
  const old = { vendorExtension: { mode: 'custom' }, models: { worker: { model: 'x', vendorOption: 7, headers: { private: 'value' } } } };
  const next = { models: { worker: { model: 'y', headers: null } } };
  mergeLanSavedProfileWithExisting(next, old);
  assert.deepEqual(next.vendorExtension, old.vendorExtension);
  assert.equal(next.models.worker.vendorOption, 7);
  assert.equal(next.models.worker.headers, null);
});
