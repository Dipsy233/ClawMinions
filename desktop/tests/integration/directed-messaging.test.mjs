// Run with: node --test desktop/tests/integration/directed-messaging.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from '../helpers/bundle.mjs';
import { stageWorkspaceAttachmentBytes } from '../../bridge/media/attachments.mjs';

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const scratch = await mkdtemp(join(tmpdir(), 'claw-desktop-routing-'));
test.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
const entry = join(scratch, 'frontend.mjs');
await build({
  stdin: {
    contents: `export { transport } from './src/bridge/transport';
      export { parseLeadingMention } from '@claw-web/lib/chatModel';
      export { ChatPane } from './src/features/chat/ChatPane';
      export { createDraftSessions } from './src/features/chat/roomDrafts';
      export { ensureMember, initialView } from '../src/presentation/view/index';
      export { createElement } from 'react';
      export { renderToStaticMarkup } from 'react-dom/server';`,
    resolveDir: desktopDir, loader: 'tsx',
  },
  tsconfig: join(desktopDir, 'tsconfig.json'),
  bundle: true, platform: 'node', format: 'esm', outfile: entry,
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'silent',
});
const { transport, parseLeadingMention, ChatPane, createDraftSessions, initialView, ensureMember, createElement, renderToStaticMarkup } = await import(pathToFileURL(entry).href);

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
    const targetIds = ['minion-1', 'minion-2'];
    await transport.sendFromUser('live', targetIds, 'run-a');
    await transport.continueRun('continue', { targetIds, runId: 'run-a', onlyTarget: true });
    assert.deepEqual(calls, [
      { method: 'sendFromUser', params: { content: 'live note', targetId: 'minion-1' } },
      { method: 'continueRun', params: { followUp: 'follow-up', targetId: 'minion-1', maxTokens: 1234 } },
      { method: 'continueRun', params: { followUp: 'root follow-up', targetId: 'minion-0' } },
      { method: 'continueRun', params: { followUp: 'default follow-up' } },
      { method: 'sendFromUser', params: { content: 'live', targetIds, runId: 'run-a' } },
      { method: 'continueRun', params: { followUp: 'continue', targetIds, runId: 'run-a', onlyTarget: true } },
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
    view, room: 'member:minion-1', touchedFiles: [], frame: 0,
    roomDrafts: createDraftSessions()('workspace', view.runId),
    nowMs: Date.now(), workspacePath: 'workspace', profiles: [], recentRuns: [],
    limits: {}, resources: null, pluginCommands: [], tauriAvailable,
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
  await writeFile(sdk, `export async function openBackend(options) {
    const emit = data => process.stdout.write(JSON.stringify(data) + String.fromCharCode(10));
    let rejectTurn;
    return { bridge: {
      workspace: options.workspace, models: [],
      onEvent: () => () => {}, onState: () => () => {},
      submitContinuation: async (content, options) => {
        if (options.targetIds?.includes('missing')) throw new Error('Unknown member');
        emit({type:'captured',method:'continueRun',content,options});
        return { completion: new Promise((resolve, reject) => { rejectTurn = reject; }) };
      },
      sendFromUser: (content, targetId, runId, attachments) => {
        emit({type:'captured',method:'sendFromUser',content,targetId,runId,attachments});
        rejectTurn(new Error('Turn failed after submission'));
      },
    }, close: async () => {} };
  }`);
  const child = spawn(process.execPath, [join(desktopDir, 'bridge/server.mjs'), '--workspace', scratch, '--cli-entry', sdk], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: scratch, USERPROFILE: scratch, CLAWMINIONS_DIR: join(scratch, 'global') } });
  const lines = createInterface({ input: child.stdout });
  t.after(() => { lines.close(); child.kill(); });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const iterator = lines[Symbol.asyncIterator]();
  const pending = [];
  async function waitFor(predicate) {
    const index = pending.findIndex(predicate);
    if (index >= 0) return pending.splice(index, 1)[0];
    for (;;) {
      const { value, done } = await iterator.next();
      assert.equal(done, false, `Bridge closed unexpectedly: ${stderr}`);
      const frame = JSON.parse(value);
      assert.ok(!frame.fatal, frame.error);
      if (predicate(frame)) return frame;
      pending.push(frame);
    }
  }
  const ready = await waitFor(frame => frame.type === 'ready');
  const sessionKey = `${ready.payload.workspaceKey}__run-a`;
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
  for (const [i, invalid] of [
    { targetIds: [] }, { targetIds: 'alpha' }, { targetIds: ['alpha', ' '] }, { targetIds: ['alpha', 3] },
    { targetIds: ['alpha'], targetId: 'alpha' }, { targetIds: ['alpha'], sessionKey, runId: 'run-b' },
    { targetIds: ['alpha'], sessionKey: 3 }, { targetIds: ['alpha'], runId: 'latest' },
  ].entries()) {
    for (const method of ['continueRun', 'sendFromUser']) {
      const id = `bad-${method}-${i}`;
      child.stdin.write(JSON.stringify({ id, method, params: invalid }) + '\n');
      const frame = await waitFor(f => f.id === id || f.type === 'captured');
      assert.equal(frame.ok, false, JSON.stringify(frame));
    }
  }
  child.stdin.write(JSON.stringify({ id: 'missing', method: 'continueRun', params: { sessionKey, targetIds: ['alpha', 'missing'] } }) + '\n');
  const rejected = await waitFor(f => f.id === 'missing');
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /Unknown member/);
  const image = await stageWorkspaceAttachmentBytes(scratch,
    Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'), { name: 'pic.gif', caption: 'sample' });
  const batch = { sessionKey, targetIds: ['alpha', ' beta ', 'alpha'], attachments: [image] };
  child.stdin.write(JSON.stringify({ id: 'resume', method: 'continueRun', params: { ...batch, followUp: 'again', onlyTarget: true } }) + '\n');
  const followUp = await waitFor(frame => frame.type === 'captured');
  const { attachments, ...options } = followUp.options;
  assert.deepEqual(attachments, [image]);
  assert.deepEqual(options, { targetIds: ['alpha', 'beta'], onlyTarget: true, runId: 'run-a', detached: true });
  assert.equal((await waitFor(frame => frame.id === 'resume')).result.sessionKey, sessionKey);
  child.stdin.write(JSON.stringify({ id: 'inject', method: 'sendFromUser', params: { ...batch, content: 'note' } }) + '\n');
  assert.deepEqual(await waitFor(frame => frame.type === 'captured'), {
    type: 'captured', method: 'sendFromUser', content: 'note', targetId: ['alpha', 'beta'], runId: 'run-a', attachments,
  });
  assert.equal((await waitFor(frame => frame.id === 'inject')).result.sessionKey, sessionKey);
  assert.equal((await waitFor(frame => frame.type === 'bridge_error')).sessionKey, sessionKey);
  child.stdin.write(JSON.stringify({ id: 'ping', method: 'ping' }) + '\n');
  assert.equal((await waitFor(frame => frame.id === 'ping')).ok, true);
});
