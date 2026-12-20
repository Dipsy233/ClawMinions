import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { build } from '../tests/helpers/bundle.mjs';
import { createLanServer } from './lan/index.mjs';

const require = createRequire(import.meta.url);
const compiled = await build({
  stdin: { contents: "export * from './src/lib/chatModel.ts';", resolveDir: resolve('desktop'), loader: 'ts' },
  absWorkingDir: resolve('desktop'), bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'silent',
});
const module = { exports: {} };
new Function('module', 'exports', 'require', compiled.outputFiles[0].text)(module, module.exports, require);
const { buildRoomFeed, collectDeliveryChecks, countRoomUnread } = module.exports;

test('streaming projections reuse history and detect in-place tool completion without rescanning old items', () => {
  let oldReads = 0;
  const history = Array.from({ length: 2000 }, (_, i) => new Proxy({ seq: i + 1, at: i, kind: 'user', text: 'message', from: 'user', to: 'root' }, {
    get(target, key, receiver) { oldReads++; return Reflect.get(target, key, receiver); },
  }));
  const tool = { seq: 2001, at: 2001, kind: 'act', from: 'root', text: 'shell', toolName: 'shell', toolArgs: '{"command":"npm test"}', status: 'running' };
  const view = { runId: 'streaming', seq: 2001, order: [], members: {}, items: [...history, tool] };
  const feed = buildRoomFeed(view, 'team');
  const checks = collectDeliveryChecks(view, undefined, 3000);
  const unread = countRoomUnread(view, 'team', -1);
  oldReads = 0;
  assert.equal(buildRoomFeed(view, 'team'), feed);
  assert.equal(collectDeliveryChecks(view, undefined, 3000), checks);
  assert.equal(countRoomUnread(view, 'team', -1), unread);
  assert.ok(oldReads < 20, `warm streaming tick read ${oldReads} historical properties`);
  tool.status = 'done'; tool.exitCode = 0;
  assert.notEqual(buildRoomFeed(view, 'team'), feed);
  assert.deepEqual(collectDeliveryChecks(view, undefined, 3000), [tool]);
  view.items.push({ seq: 2002, at: 2002, kind: 'deliver', from: 'root', text: 'done' });
  assert.equal(buildRoomFeed(view, 'dm').at(-1).item.text, 'done');
  assert.equal(countRoomUnread(view, 'dm', -1), 1);

  // A model completion can remove its empty thinking item and append an error in one batch.
  const thinking = { seq: 2003, at: 2003, kind: 'think', from: 'root', text: '', status: 'running' };
  view.items.push(thinking);
  buildRoomFeed(view, 'team');
  const failure = { seq: 2004, at: 2004, kind: 'err', from: 'root', text: 'request failed' };
  view.items.splice(view.items.indexOf(thinking), 1, failure);
  const failedFeed = buildRoomFeed(view, 'team');
  assert.ok(failedFeed.some(entry => entry.item === failure));
  assert.ok(!failedFeed.some(entry => entry.item === thinking));
  view.items = view.items.map(item => item === failure ? { ...failure, text: 'restored snapshot' } : item);
  assert.equal(buildRoomFeed(view, 'team').at(-1).item.text, 'restored snapshot');
});

test('QR destination serves compiled mobile assets and allows same-endpoint pairing without exposing API data', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'claw-mobile-web-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'assets'));
  await writeFile(join(directory, 'index.html'), '<!doctype html><div id="root"></div><script type="module" src="/assets/app-test.js"></script>');
  await writeFile(join(directory, 'assets', 'app-test.js'), 'export const compiled = true;');
  await writeFile(join(directory, 'private.json'), '{"private":true}');
  const lan = createLanServer({ getSnapshot: () => [], getSessionId: () => '', dispatch: async () => ({}), mobileWebRoot: directory });
  const status = await lan.start({ host: '127.0.0.1', port: 0, pairingCode: '1234' });
  t.after(() => lan.stop());
  const origin = `http://127.0.0.1:${status.port}`;
  const page = await fetch(`${origin}/?pair=1234`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(await page.text(), /id="root"/);
  assert.equal((await fetch(`${origin}/assets/app-test.js`)).status, 200);
  assert.equal((await fetch(`${origin}/private.json`)).status, 401);
  assert.equal((await fetch(`${origin}/v1/snapshot`)).status, 401);
  const paired = await fetch(`${origin}/v1/pair`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: '1234', clientName: 'browser-test' }),
  });
  assert.equal(paired.status, 200);
  const credentials = await paired.json();
  const snapshot = await fetch(`${origin}/v1/snapshot`, { headers: { Origin: origin, Authorization: `Bearer ${credentials.token}` } });
  assert.equal(snapshot.status, 200);
  const hostile = await fetch(`${origin}/v1/snapshot`, { headers: { Origin: 'https://evil.example', Authorization: `Bearer ${credentials.token}` } });
  assert.equal(hostile.status, 403);
});
