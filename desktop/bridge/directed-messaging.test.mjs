// Run with: node --test desktop/bridge/directed-messaging.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from '../../node_modules/esbuild/lib/main.js';

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = await mkdtemp(join(tmpdir(), 'claw-desktop-routing-'));
test.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
const entry = join(scratch, 'frontend.mjs');
await build({
  stdin: {
    contents: `export { transport } from './src/lib/transport';
      export { parseLeadingMention } from './src/lib/chatModel';
      export { ChatPane } from './src/components/ChatPane';
      export { initialView } from '../src/shared/view/view-model';
      export { ensureMember } from '../src/shared/view/reduce';
      export { createElement } from 'react';
      export { renderToStaticMarkup } from 'react-dom/server';`,
    resolveDir: desktopDir, loader: 'tsx',
  },
  tsconfig: join(desktopDir, 'tsconfig.json'),
  bundle: true, platform: 'node', format: 'esm', outfile: entry,
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'silent',
});
const { transport, parseLeadingMention, ChatPane, initialView, ensureMember, createElement, renderToStaticMarkup } = await import(pathToFileURL(entry).href);

test('desktop transport retains typed mentions and explicit IDs for live notes and follow-ups', async () => {
  const calls = [];
  const originalRpc = transport.rpc;
  transport.rpc = async (method, params) => { calls.push({ method, params }); return { ok: true }; };
  try {
    const parsed = parseLeadingMention('@worker live note', [{ id: 'minion-1', label: 'worker', aliases: ['worker', 'minion-1'] }]);
    await transport.sendFromUser(parsed.cleanText, parsed.targetId);
    await transport.continueRun('follow-up', { targetId: 'minion-1', maxTokens: 1234 });
    await transport.continueRun('root follow-up', { targetId: 'minion-0' });
    await transport.continueRun('default follow-up');
    assert.deepEqual(calls, [
      { method: 'sendFromUser', params: { content: 'live note', targetId: 'minion-1' } },
      { method: 'continueRun', params: { followUp: 'follow-up', targetId: 'minion-1', maxTokens: 1234 } },
      { method: 'continueRun', params: { followUp: 'root follow-up', targetId: 'minion-0' } },
      { method: 'continueRun', params: { followUp: 'default follow-up' } },
    ]);
  } finally { transport.rpc = originalRpc; }
});

function memberRoom(status, memberStatus = 'idle', tauriAvailable = true) {
  const view = initialView();
  Object.assign(view, { status, runId: 'run-target' });
  ensureMember(view, 'minion-0', Date.now()).name = 'orchestrator';
  Object.assign(ensureMember(view, 'minion-1', Date.now()), {
    name: 'worker', parentId: 'minion-0', status: memberStatus,
  });
  return renderToStaticMarkup(createElement(ChatPane, {
    mode: 'live', view, room: 'member:minion-1', touchedFiles: [], frame: 0,
    nowMs: Date.now(), workspacePath: 'workspace', profiles: [], recentRuns: [],
    limits: {}, resources: null, pluginCommands: [], tauriAvailable,
    demoFollowUps: [], demoStep: 0,
  }));
}

test('member rooms remain writable after completion or stop; retired members stay read-only', () => {
  for (const status of ['running', 'completed', 'stopped']) {
    assert.match(memberRoom(status), /<textarea[^>]*aria-label="输入消息"/);
  }
  assert.doesNotMatch(memberRoom('completed', 'retired'), /<textarea/);
  assert.match(memberRoom('completed', 'retired'), /worker 已离开团队/);
  assert.doesNotMatch(memberRoom('completed', 'idle', false), /<textarea/);
});

test('NDJSON bridge acknowledges follow-ups before completion, forwards targets, and reports turn failures', { timeout: 10000 }, async (t) => {
  const sdk = join(scratch, 'sdk.mjs');
  await writeFile(sdk, `export async function main(argv, options) {
    const emit = data => process.stdout.write(JSON.stringify(data) + String.fromCharCode(10));
    let rejectTurn;
    await options.tui({
      workspace: argv[1], models: [],
      onEvent: () => () => {}, onState: () => () => {},
      continueRun: async (content, options) => {
        emit({type:'captured',method:'continueRun',content,options});
        await new Promise((resolve, reject) => { rejectTurn = reject; });
      },
      sendFromUser: (content, targetId) => {
        emit({type:'captured',method:'sendFromUser',content,targetId});
        rejectTurn(new Error('Turn failed after submission'));
      },
    });
  }`);
  const child = spawn(process.execPath, [join(desktopDir, 'bridge/server.mjs'), '--workspace', scratch, '--cli-entry', sdk], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  t.after(() => { lines.close(); child.kill(); });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const iterator = lines[Symbol.asyncIterator]();
  async function waitFor(predicate) {
    for (;;) {
      const { value, done } = await iterator.next();
      assert.equal(done, false, `Bridge closed unexpectedly: ${stderr}`);
      const frame = JSON.parse(value);
      assert.ok(!frame.fatal, frame.error);
      if (predicate(frame)) return frame;
    }
  }
  await waitFor(frame => frame.type === 'ready');
  child.stdin.write(JSON.stringify({ id: 'follow', method: 'continueRun', params: { followUp: 'hello', targetId: 'minion-1', maxTokens: 456 } }) + '\n');
  assert.deepEqual(await waitFor(frame => frame.type === 'captured'), {
    type: 'captured', method: 'continueRun', content: 'hello', options: { targetId: 'minion-1', maxTokens: 456 },
  });
  assert.equal((await waitFor(frame => frame.id === 'follow')).ok, true);
  child.stdin.write(JSON.stringify({ id: 'live', method: 'sendFromUser', params: { content: 'live hello', targetId: 'minion-1' } }) + '\n');
  assert.deepEqual(await waitFor(frame => frame.type === 'captured'), {
    type: 'captured', method: 'sendFromUser', content: 'live hello', targetId: 'minion-1',
  });
  assert.equal((await waitFor(frame => frame.id === 'live')).ok, true);
  assert.deepEqual(await waitFor(frame => frame.type === 'bridge_error'), {
    type: 'bridge_error', error: 'Turn failed after submission',
  });
  child.stdin.write(JSON.stringify({ id: 'ping', method: 'ping' }) + '\n');
  assert.equal((await waitFor(frame => frame.id === 'ping')).ok, true);
});
