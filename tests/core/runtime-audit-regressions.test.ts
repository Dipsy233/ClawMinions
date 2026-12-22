import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileTelemetry } from '../../src/adapters/telemetry/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import type { Message, MinionSpec, Runner } from '../../src/core/types/index.js';

const capabilities = createOrgCapabilities({ capture: async () => 's1', restore: async () => {}, diff: async () => '' });
const grants = capabilities.map(({ name }) => ({ name, delegable: true }));
const spec = (name: string, extra: Partial<MinionSpec> = {}): MinionSpec => ({ name, instructions: 'test', model: 'custom', capabilities: grants, ...extra });
const opts = (runner: Runner) => ({ workspace: process.cwd(), runner, capabilities });

test('FileTelemetry.finish waits for asynchronously buffered events before publishing summary', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'claw-telemetry-finish-'));
  try {
    const telemetry = new FileTelemetry(directory);
    telemetry.emit({ type: 'audit.initialized' });
    telemetry.emit({ type: 'audit.buffered' });

    await telemetry.finish();

    const events = (await readFile(join(directory, 'events.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line) as { type: string });
    assert.deepEqual(events.map(event => event.type), ['audit.initialized', 'audit.buffered']);
    assert.equal(JSON.parse(await readFile(join(directory, 'summary.json'), 'utf8')).completed, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('failed waited peer failure reason is queued even with unrelated pending mail', async () => {
  const inbox: Message[] = [];
  let runtime!: Runtime;
  runtime = new Runtime({
    ...opts({ async run(ctx) {
      if (ctx.minion.name === 'root') {
        if (ctx.messages.some(m => m.from === 'user')) {
          // Each failure must reach the manager, even when two members share a model.
          await runtime.spawn(ctx.minion.id, spec('other'));
          await runtime.spawn(ctx.minion.id, spec('child'));
          await ctx.invoke('wait', { members: ['child'] });
        } else {
          inbox.push(...ctx.messages);
          await ctx.invoke('send', { to: 'user', content: 'received' });
          await ctx.invoke('sleep', {});
        }
        return {};
      }
      if (ctx.minion.name === 'child') {
        await ctx.invoke('send', { to: 'root', content: 'unrelated pending note' });
      }
      return { errorKind: 'transient_infra', error: 'temporary outage' };
    } }),
    limits: { maxConcurrent: 1, maxTurns: 6 },
  });
  await runtime.start(spec('root', { initialMessage: 'go' }));
  assert.equal((await runtime.run()).status, 'stopped', 'unresolved failures still block completion');
  const childId = runtime.get('child').id;
  assert.ok(inbox.some(m => m.from === childId && m.content === 'unrelated pending note'));
  const notices = inbox.filter(m => m.from === 'system' && m.metadata?.waitFailure && m.metadata.failedMemberId === childId);
  assert.equal(notices.length, 1);
  assert.match(notices[0]!.content, /child.*temporary outage/);
  assert.equal(notices[0]!.metadata?.failedWakeId, 1);
});

test('resumeAfter does not restart a member paused while its compact is in flight', async () => {
  let releaseCompact!: () => void;
  let compactStarted!: () => void;
  const started = new Promise<void>(resolve => { compactStarted = resolve; });
  let childCalls = 0;
  const runtime = new Runtime(opts({
    run: async ctx => { if (ctx.minion.name === 'child') childCalls++; return {}; },
    compact: async () => {
      compactStarted();
      await new Promise<void>(resolve => { releaseCompact = resolve; });
      return { applied: true, compact: { summary: 'stale summary' } };
    },
  }));
  await runtime.start(spec('root', { initialMessage: 'go' }));
  const child = await runtime.spawn(runtime.rootId, spec('child', { initialMessage: 'idle' }));
  await runtime.run();
  const compacting = runtime.compactMinion(child.id, { resumeAfter: true });
  await started;
  runtime.stopMinion(child.id, 'pause during compact');
  releaseCompact();
  const result = await compacting;
  assert.equal(result.applied, false);
  assert.equal(result.resumed, false);
  assert.equal(runtime.list().find(member => member.id === child.id)?.status, 'idle');
  assert.equal(childCalls, 1, 'paused compact target must not be resumed');
});

test('history reset during compact rejects the stale result and preserves reset history', async () => {
  let releaseCompact!: () => void;
  let compactStarted!: () => void;
  const started = new Promise<void>(resolve => { compactStarted = resolve; });
  const runtime = new Runtime(opts({
    run: async () => ({}),
    compact: async () => {
      compactStarted();
      await new Promise<void>(resolve => { releaseCompact = resolve; });
      return { applied: true, compact: { summary: 'stale compact after reset' } };
    },
  }));
  await runtime.start(spec('root'));
  const child = await runtime.spawn(runtime.rootId, spec('child'));
  const compacting = runtime.compactMinion(child.id);
  await started;

  runtime.resetHistory(runtime.rootId, child.id, 'restored snapshot');
  const resetHistory = runtime.get(child.id).history;
  releaseCompact();

  const result = await compacting;
  const after = runtime.get(child.id);
  assert.equal(result.applied, false);
  assert.equal(after.compact, undefined, 'stale compact must not restore compact state after reset');
  assert.deepEqual(resetHistory, [], 'reset should clear history while compact is still in flight');
  assert.deepEqual(after.history, resetHistory, 'stale compact must not overwrite reset history');
});

test('retirement during compact rejects the stale result and leaves member retired', async () => {
  let releaseCompact!: () => void;
  let compactStarted!: () => void;
  const started = new Promise<void>(resolve => { compactStarted = resolve; });
  const runtime = new Runtime(opts({
    run: async () => ({}),
    compact: async () => {
      compactStarted();
      await new Promise<void>(resolve => { releaseCompact = resolve; });
      return { applied: true, compact: { summary: 'stale compact after retire' } };
    },
  }));
  await runtime.start(spec('root'));
  const child = await runtime.spawn(runtime.rootId, spec('child'));
  const compacting = runtime.compactMinion(child.id, { resumeAfter: true });
  await started;

  await runtime.retire(runtime.rootId, child.id);
  releaseCompact();

  const result = await compacting;
  const after = runtime.get(child.id);
  assert.equal(result.applied, false);
  assert.equal(result.resumed, false);
  assert.equal(after.status, 'retired', 'stale compact must not resurrect the retired member');
  assert.equal(after.compact, undefined, 'stale compact must not restore compact state after retirement');
});
