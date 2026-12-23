import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../src/cli/index.js';
import { readEventsFromDisk } from '../../src/backend/runtime-bridge.js';
import type { ModelAdapter, ModelRequest, ModelResponse } from '../../src/core/types/index.js';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('plugin custom ModelAdapter is wrapped by ConcurrencyModelAdapter and hot-updates via single-point setLimits', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-wave2-conc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'ws');
  await mkdir(workspace, { recursive: true });

  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({
    defaultModel: 'fast',
    models: {
      fast: { model: 'custom-fast', baseUrl: 'http://custom.local/v1', stream: false },
    },
    limits: {
      maxConcurrent: 1,
    },
  }, null, 2), 'utf8');

  let inFlight = 0;
  let peakInFlight = 0;
  let totalCalls = 0;
  const gates: Array<ReturnType<typeof deferred<void>>> = [];
  const entered = {
    count: 0,
    waiters: [] as Array<() => void>,
    notify() {
      this.count++;
      while (this.waiters.length) this.waiters.shift()!();
    },
    async waitFor(target: number) {
      while (this.count < target) {
        await new Promise<void>(r => this.waiters.push(r));
      }
    },
  };

  const customAdapter: ModelAdapter = {
    async complete(req: ModelRequest): Promise<ModelResponse> {
      const idx = ++totalCalls;
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      const gate = deferred<void>();
      gates.push(gate);
      entered.notify();
      try {
        await gate.promise;
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [
              {
                id: `call-${idx}`,
                name: 'send',
                arguments: JSON.stringify({ to: 'user', content: `Custom reply ${idx}` }),
              },
              { id: `sleep-${idx}`, name: 'sleep', arguments: '{}' },
            ],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      } finally {
        inFlight--;
      }
    },
  };

  let runIdA = '';
  let runIdB = '';

  const exitCode = await main(['--config', configPath, '--workspace', workspace], {
    isTTY: true,
    plugins: [{
      name: 'custom-adapter-and-limits',
      setup(api) {
        api.setModelAdapter(() => customAdapter);
        api.addCommand({
          name: 'bump-conc',
          description: 'Raise concurrency to 2 via plugin setLimits',
          execute(_args, ctx) {
            ctx.setLimits({ limits: { maxConcurrent: 2 } });
            return 'bumped';
          },
        });
      },
    }],
    tui: async bridge => {
      const waitIdle = async (runId: string) => {
        for (let i = 0; i < 100; i++) {
          if (!bridge.listActiveRunIds!().includes(runId)) return;
          await new Promise(r => setTimeout(r, 15));
        }
        throw new Error(`Timed out waiting for ${runId}`);
      };

      // Launch two detached runs concurrently while maxConcurrent === 1
      runIdA = String(await bridge.startGoal!('Goal A', { detached: true }));
      runIdB = String(await bridge.startGoal!('Goal B', { detached: true }));

      await entered.waitFor(1);
      // Give the second request time to hit the queue; it must stay queued while limit === 1
      await new Promise(r => setTimeout(r, 60));
      assert.equal(inFlight, 1, 'plugin custom adapter must be constrained by maxConcurrent=1');
      assert.equal(peakInFlight, 1);
      assert.equal(entered.count, 1);

      // Hot-update concurrency via plugin command setLimits -> must immediately release queued 2nd request!
      await bridge.runPluginCommand!('bump-conc', '', () => {});
      await entered.waitFor(2);
      assert.equal(inFlight, 2, 'raising maxConcurrent via applyLimitsPatch must drain queued request immediately');
      assert.equal(peakInFlight, 2);

      // Release both gates
      for (const g of gates) g.resolve();
      await waitIdle(runIdA);
      await waitIdle(runIdB);
    },
  });

  assert.equal(exitCode, 0);
  assert.equal(totalCalls, 2);
});

test('resuming a long event log retains only the requested tail and counts durable events before truncation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-event-tail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.deepEqual(await readEventsFromDisk(dir, 'run', 3), { events: [], lastSeq: 0 });
  const rows = Array.from({ length: 5000 }, (_, i) => JSON.stringify({ type: 'user.message', data: { content: `消息${i}` } }));
  rows.unshift('{"type":"runtime.start","seq":100}');
  rows.push('{"type":"model.delta","ephemeral":true}', '{"type":"runtime.complete","seq":3}', '{"partial":');
  await writeFile(join(dir, 'events.jsonl'), rows.join('\r\n'));
  const tail = await readEventsFromDisk(dir, 'run', 3);
  assert.equal(tail.lastSeq, 5101);
  assert.deepEqual(tail.events.map(e => [e.runId, e.seq, e.data?.content]), [
    ['run', 5099, '消息4998'], ['run', 5100, '消息4999'], ['run', 5101, undefined],
  ]);
  assert.deepEqual(await readEventsFromDisk(dir, 'run', 0), { events: [], lastSeq: 5101 });
  const all = await readEventsFromDisk(dir, 'run');
  assert.equal(all.events.length, 5002);
  assert.deepEqual(all.events.slice(-3), tail.events);
});

test('getRunSnapshot returns monotonic lastSeq and getRunEventsSince streams zero-IO deltas', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-wave2-cursor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'ws');
  await mkdir(workspace, { recursive: true });

  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({
    defaultModel: 'fast',
    models: {
      fast: { model: 'mock-fast', baseUrl: 'http://mock.local/v1', stream: false },
    },
  }, null, 2), 'utf8');

  let turn = 0;
  const mockAdapter: ModelAdapter = {
    async complete(req: ModelRequest): Promise<ModelResponse> {
      turn++;
      req.onDelta?.({ kind: 'text', delta: 'ephemeral chunk ' });
      return {
        message: {
          role: 'assistant',
          content: null,
          toolCalls: [
            {
              id: `call-${turn}`,
              name: 'send',
              arguments: JSON.stringify({ to: 'user', content: `Answer ${turn}` }),
            },
            { id: `sleep-${turn}`, name: 'sleep', arguments: '{}' },
          ],
        },
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      };
    },
  };

  let createdRunId = '';
  let lastSeqAfterTurn2 = 0;

  // Phase 1: Live session in memory
  const code1 = await main(['--config', configPath, '--workspace', workspace], {
    isTTY: true,
    plugins: [{
      name: 'mock-adapter',
      setup(api) {
        api.setModelAdapter(() => mockAdapter);
      },
    }],
    tui: async bridge => {
      const waitIdle = async (runId: string) => {
        for (let i = 0; i < 100; i++) {
          if (!bridge.listActiveRunIds!().includes(runId)) return;
          await new Promise(r => setTimeout(r, 15));
        }
        throw new Error(`Timed out waiting for ${runId}`);
      };

      const seenRunEvents: Array<{ type: string; seq?: number; ephemeral?: boolean }> = [];
      const unsub = bridge.onRunEvent!(ev => {
        seenRunEvents.push({ type: ev.type, seq: ev.seq, ephemeral: ev.ephemeral });
      });

      createdRunId = String(await bridge.startGoal!('First turn', { detached: true }));
      await waitIdle(createdRunId);

      // Ephemeral events must not carry seq; persisted events must have strictly increasing 1-based seq
      const persistedSeen = seenRunEvents.filter(e => e.ephemeral !== true);
      const ephemeralSeen = seenRunEvents.filter(e => e.ephemeral === true);
      assert.ok(ephemeralSeen.length > 0, 'expected ephemeral model.start/model.delta events');
      for (const ep of ephemeralSeen) assert.equal(ep.seq, undefined);
      assert.ok(persistedSeen.length > 0);
      for (let i = 0; i < persistedSeen.length; i++) {
        assert.equal(persistedSeen[i]!.seq, i + 1);
      }

      const snap1 = await bridge.getRunSnapshot!(createdRunId);
      assert.equal(snap1.lastSeq, snap1.events.at(-1)?.seq);
      assert.ok(snap1.lastSeq > 0);
      // At cursor === lastSeq, getRunEventsSince returns empty array
      assert.deepEqual(bridge.getRunEventsSince!(createdRunId, snap1.lastSeq), []);
      // Ahead of lastSeq or negative cursor returns undefined
      assert.equal(bridge.getRunEventsSince!(createdRunId, snap1.lastSeq + 5), undefined);
      assert.equal(bridge.getRunEventsSince!(createdRunId, -1), undefined);

      // Run a second turn and verify incremental delta fetch
      await bridge.continueRun('Second turn', { runId: createdRunId, detached: true });
      await waitIdle(createdRunId);

      const delta = bridge.getRunEventsSince!(createdRunId, snap1.lastSeq);
      assert.ok(Array.isArray(delta) && delta.length > 0, 'expected incremental events after turn 2');
      assert.equal(delta[0]!.seq, snap1.lastSeq + 1);

      const snap2 = await bridge.getRunSnapshot!(createdRunId);
      assert.equal(snap2.lastSeq, delta.at(-1)!.seq);
      assert.equal(snap2.events.length, snap1.events.length + delta.length);
      lastSeqAfterTurn2 = snap2.lastSeq;
      unsub();
    },
  });
  assert.equal(code1, 0);

  // Phase 2: Fresh process cold-read from disk (session not in liveSessions)
  const code2 = await main(['--config', configPath, '--workspace', workspace], {
    isTTY: true,
    plugins: [{
      name: 'mock-adapter',
      setup(api) {
        api.setModelAdapter(() => mockAdapter);
      },
    }],
    tui: async bridge => {
      assert.equal(bridge.getRunEventsSince!(createdRunId, 0), undefined, 'cold run not in liveSessions returns undefined');
      const coldSnap = await bridge.getRunSnapshot!(createdRunId);
      assert.equal(coldSnap.lastSeq, lastSeqAfterTurn2, 'disk snapshot lastSeq must match persisted event count');
      assert.equal(coldSnap.events.at(-1)?.seq, lastSeqAfterTurn2);

      // Hydrating via continueRun must seed nextEventSeq from disk so new seq continues monotonically
      await bridge.continueRun('Third turn after restart', { runId: createdRunId, detached: true });
      for (let i = 0; i < 100; i++) {
        if (!bridge.listActiveRunIds!().includes(createdRunId)) break;
        await new Promise(r => setTimeout(r, 15));
      }
      const deltaAfterRestart = bridge.getRunEventsSince!(createdRunId, lastSeqAfterTurn2);
      assert.ok(Array.isArray(deltaAfterRestart) && deltaAfterRestart.length > 0);
      assert.equal(deltaAfterRestart[0]!.seq, lastSeqAfterTurn2 + 1, 'hydrated session must continue seq monotonically');
    },
  });
  assert.equal(code2, 0);
});
