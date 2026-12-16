import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
const result = await build({ entryPoints: ['desktop/src/lib/bridgeSession.ts'], bundle: true, write: false, format: 'esm', platform: 'node' });
const { BridgeSession } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));

test('reconnect blocks sends until restoration completes and retains a failed run for retry', async () => {
  const session = new BridgeSession();
  session.begin('old-run');
  assert.throws(() => session.assertReady(), /会话正在恢复/);
  let finish;
  const restored = session.restore(async runId => {
    assert.equal(runId, 'old-run');
    await new Promise(resolve => { finish = resolve; });
  });
  assert.throws(() => session.assertReady(), /会话正在恢复/);
  finish();
  assert.equal(await restored, true);
  assert.doesNotThrow(() => session.assertReady());
  session.begin('old-run');
  await assert.rejects(session.restore(async () => { throw new Error('missing run'); }), /missing run/);
  assert.equal(session.pendingRun, 'old-run');
  assert.throws(() => session.assertReady(), /会话正在恢复/);
  await session.restore(async () => {});
  assert.doesNotThrow(() => session.assertReady());
});

test('stale restoration cannot enable sends or fail a newer connection', async () => {
  const session = new BridgeSession();
  session.begin('old-run');
  let rejectOld;
  const oldRecovery = session.restore(() => new Promise((_, reject) => { rejectOld = reject; }));
  session.begin('new-run');
  rejectOld(new Error('old pipe closed'));
  assert.equal(await oldRecovery, false);
  assert.equal(session.pendingRun, 'new-run');
  assert.throws(() => session.assertReady(), /会话正在恢复/);
  await session.restore(async runId => assert.equal(runId, 'new-run'));
  session.disconnect();
  assert.throws(() => session.assertReady(), /会话正在恢复/);
});
