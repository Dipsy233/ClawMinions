import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../src/cli/index.js';
import type {
  ClawPlugin,
} from '../../src/plugins/index.js';
import type {
  CliRuntimeBridge,
} from '../../src/backend/contracts.js';
import type { ModelAdapter, ModelRequest, ModelResponse, RuntimeEvent } from '../../src/core/types/index.js';
import { initialView, reduce } from '../../src/presentation/view/index.js';

async function createTempEnv(t: test.TestContext): Promise<{ root: string; workspace: string; globalDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'claw-member-ctrl-'));
  const workspace = join(root, 'ws');
  const globalDir = join(root, 'global');
  await mkdir(workspace, { recursive: true });
  await mkdir(join(globalDir, 'models'), { recursive: true });
  const prevDir = process.env.CLAWMINIONS_DIR;
  process.env.CLAWMINIONS_DIR = globalDir;
  t.after(async () => {
    if (prevDir === undefined) delete process.env.CLAWMINIONS_DIR;
    else process.env.CLAWMINIONS_DIR = prevDir;
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(
    join(globalDir, 'models', 'default.json'),
    JSON.stringify({
      defaultModel: 'lead',
      models: {
        lead: {
          protocol: 'openai-chat',
          model: 'mock-lead',
          baseUrl: 'http://127.0.0.1:1/v1',
          apiKey: 'test',
          contextWindowTokens: 4096,
        },
        worker: {
          protocol: 'openai-chat',
          model: 'mock-worker',
          baseUrl: 'http://127.0.0.1:1/v1',
          apiKey: 'test',
          contextWindowTokens: 4096,
        },
      },
    }),
    'utf8',
  );
  await writeFile(join(globalDir, 'settings.json'), JSON.stringify({ activeModelProfile: 'default' }), 'utf8');
  return { root, workspace, globalDir };
}

test('one user batch stays inside its run for live notes and follow-ups, with submission errors surfaced before acknowledgement', { timeout: 10000 }, async t => {
  const { workspace } = await createTempEnv(t);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let teamReady!: () => void;
  const ready = new Promise<void>(resolve => { teamReady = resolve; });
  const plugin: ClawPlugin = api => api.setRunner(() => ({
    async run(ctx) {
      const content = ctx.messages.at(-1)?.content;
      if (content === 'boot') {
        await ctx.invoke('org.hire', {
          members: ['alpha', 'beta'].map(name => ({ name, model: 'worker', instructions: name, start: 'standby' })),
          sharedCapabilities: ['org.send', 'sleep'],
        });
        teamReady();
        await gate;
      }
      await ctx.invoke('org.send', { to: 'user', content: `${ctx.minion.name}: ${content}` });
      await ctx.invoke('sleep', {});
      return {};
    },
  }));
  const code = await main(['--workspace', workspace], {
    isTTY: true, plugins: [plugin],
    tui: async bridge => {
      const targetIds = ['minion-2', 'minion-1', 'alpha'];
      await assert.rejects(bridge.continueRun('no session', { targetIds }), /before a run has started/);
      await assert.rejects(bridge.replyQuestion('no session'), /No active session/);
      const id = await bridge.startGoal!('boot', { detached: true });
      assert.ok(id);
      await ready;
      const other = await bridge.startGoal!('focused');
      assert.ok(other && other !== id);
      const idle = new Promise<void>(resolve => {
        const off = bridge.onActiveRunsChange!(ids => {
          if (!ids.includes(id)) { off(); resolve(); }
        });
      });
      try {
        await assert.rejects(bridge.submitContinuation!('bad', { runId: id, targetIds }), /already active/);
        await assert.rejects(bridge.submitContinuation!('bad', { runId: id, targetId: 'alpha' }), /already active/);
        await assert.rejects(bridge.retryMinion!('orchestrator', id), /running/);
        await assert.rejects(bridge.retryMinion!('missing', id), /Unknown minion/);
        await assert.rejects(bridge.replyQuestion('not asked', id), /not waiting/);
        assert.ok(bridge.listActiveRunIds!().includes(id), 'rejected controls must not replace or stop the active turn');
        assert.throws(() => bridge.sendFromUser('bad', targetIds, 'unknown-run'), /not currently live/);
        assert.throws(() => bridge.sendFromUser('bad', ['alpha', 'missing'], id), /Unknown minion/);
        bridge.sendFromUser('live', targetIds, id);
      } finally { release(); }
      await idle;
      await assert.rejects(bridge.submitContinuation!('bad', { runId: id, targetIds: ['alpha', 'missing'] }), /Unknown minion/);
      const accepted = await bridge.submitContinuation!('follow', { runId: id, targetIds });
      assert.equal(accepted.runId, id);
      await accepted.completion;
      const { events } = await bridge.getRunSnapshot!(id);
      assert.equal(events.filter(e => e.type === 'runtime.start').length, 2);
      assert.equal(events.filter(e => e.type === 'runtime.resume').length, 1);
      const deliveries = events.filter(e => e.type === 'mailbox.send' && e.minionId === 'user' && e.data?.content !== 'boot');
      assert.deepEqual(deliveries.map(e => [e.data?.content, e.data?.to]), [
        ['live', 'minion-2'], ['live', 'minion-1'], ['follow', 'minion-2'], ['follow', 'minion-1'],
      ]);
      assert.equal((await bridge.getRunSnapshot!(other)).events.some(e => e.data?.content === 'live' || e.data?.content === 'follow'), false);
    },
  });
  assert.equal(code, 0);
});

test('cold question accepts a single answer before completion and never converts a duplicate into a continuation', { timeout: 10000 }, async t => {
  const { workspace } = await createTempEnv(t);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const plugin: ClawPlugin = api => api.setRunner(() => ({
    async run(ctx) {
      if (ctx.messages.at(-1)?.content !== 'seed') await gate;
      await ctx.invoke('org.send', { to: 'user', content: 'received' });
      await ctx.invoke('sleep', {});
      return {};
    },
  }));
  let runId = '';
  let runDir = '';
  const code = await main(['--workspace', workspace], {
    isTTY: true, plugins: [plugin],
    tui: async bridge => {
      runId = (await bridge.continueRun('seed', { detached: true })) as string;
      runDir = (await bridge.getRunSnapshot!(runId)).runDir;
    },
  });
  assert.equal(code, 0);
  // The default organization tools no longer create questions. Simulate a persisted legacy pause.
  const statePath = join(runDir, 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  await writeFile(statePath, JSON.stringify({ ...state, status: 'waiting', question: 'Which?', askingActor: state.rootId }));
  const eventsPath = join(runDir, 'events.jsonl');
  const before = await readFile(eventsPath, 'utf8');
  assert.equal(await main(['resume', runId, '--workspace', workspace], {
    isTTY: true, plugins: [plugin], tui: async () => {},
  }), 2);
  assert.equal(await readFile(eventsPath, 'utf8'), before, 'leaving a pending question must not append a false runtime.stop');
  const resumed = await main(['--workspace', workspace], {
    isTTY: true, plugins: [plugin],
    tui: async bridge => {
      await bridge.switchSessionToRun!(runId);
      const answers = await Promise.allSettled([
        bridge.submitAnswer!('first'), bridge.submitAnswer!('second', runDir),
      ]);
      const accepted = answers.filter(result => result.status === 'fulfilled');
      try {
        assert.equal(accepted.length, 1);
        assert.equal(accepted[0]!.value.runId, runId);
        assert.match(String(answers.find(result => result.status === 'rejected')?.reason), /not waiting|already running/);
        assert.deepEqual(bridge.listActiveRunIds!(), [runId]);
      } finally { release(); }
      await accepted[0]!.value.completion;
      await assert.rejects(bridge.replyQuestion('late'), /not waiting/);
      const snap = await bridge.getRunSnapshot!(runId);
      assert.equal(snap.state?.status, 'completed');
      assert.equal(snap.events.filter(event => event.type === 'user.resume').length, 1);
      assert.equal(snap.events.filter(event => event.type === 'runtime.resume').length, 1);
    },
  });
  assert.equal(resumed, 0);
});

test('exiting TUI during an active foreground turn reports a stopped run, not a startup error', { timeout: 10000 }, async t => {
  const { workspace } = await createTempEnv(t);
  const exitCode = await main(['--workspace', workspace], {
    isTTY: true,
    plugins: [api => api.setRunner(() => ({
      async run(ctx) {
        if (!ctx.signal.aborted) await new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }));
        return {};
      },
    }))],
    tui: async bridge => { await bridge.startGoal!('interrupt me'); },
  });
  assert.equal(exitCode, 2);
});

test('bridge.stopMinion stops only the target minion while teammates finish normally', async t => {
  const { workspace } = await createTempEnv(t);
  let releaseWorkerB!: () => void;
  const workerBGate = new Promise<void>(resolve => { releaseWorkerB = resolve; });
  let workerAStarted!: () => void;
  const workerAStartedPromise = new Promise<void>(resolve => { workerAStarted = resolve; });
  let workerAAborted = false;
  let workerBCompleted = false;
  let rootCall = 0;

  const mockAdapter: ModelAdapter = {
    contextWindowTokens: () => 4096,
    async complete(req: ModelRequest): Promise<ModelResponse> {
      const sys = req.messages.find(m => m.role === 'system')?.content ?? '';
      if (sys.includes('alpha-role')) {
        workerAStarted();
        return await new Promise<ModelResponse>((_resolve, reject) => {
          const onAbort = () => {
            workerAAborted = true;
            reject(new DOMException('aborted', 'AbortError'));
          };
          if (req.signal?.aborted) onAbort();
          else req.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      if (sys.includes('beta-role')) {
        await workerBGate;
        workerBCompleted = true;
        return {
          message: { role: 'assistant', content: 'beta finished work', toolCalls: [{ id: 'beta-sleep', name: 'sleep', arguments: '{}' }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      rootCall++;
      if (rootCall === 1) {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 'tc-team',
              name: 'hire',
              arguments: JSON.stringify({
                members: [
                  { name: 'alpha', instructions: 'alpha-role', model: 'worker', capabilities: ['send', 'sleep'], initialMessage: 'work A' },
                  { name: 'beta', instructions: 'beta-role', model: 'worker', capabilities: ['send', 'sleep'], initialMessage: 'work B' },
                ],
                wait: false,
              }),
            }],
          },
          usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
        };
      }
      return {
        message: { role: 'assistant', content: 'team hired', toolCalls: [{ id: 'root-sleep', name: 'sleep', arguments: '{}' }] },
        usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
      };
    },
  };

  const plugin: ClawPlugin = api => { api.setModelAdapter(() => mockAdapter); };
  let stopResult: { ok: boolean; minionId: string; wasRunning: boolean } | undefined;
  let capturedRunId = '';
  let sawMinionStoppedEvent = false;

  const code = await main(['--workspace', workspace], {
    isTTY: true,
    plugins: [plugin],
    tui: async (bridge: CliRuntimeBridge) => {
      const off = bridge.onRunEvent!(ev => {
        if (ev.type === 'minion.stopped') sawMinionStoppedEvent = true;
      });
      try {
        const turnPromise = bridge.continueRun('hire alpha and beta', { detached: true });
        await workerAStartedPromise;
        const activeIds = bridge.listActiveRunIds!();
        assert.equal(activeIds.length, 1);
        capturedRunId = activeIds[0]!;
        stopResult = await bridge.stopMinion!('alpha', 'Manual pause', capturedRunId);
        releaseWorkerB();
        await turnPromise;
        assert.equal((await bridge.getRunSnapshot!(capturedRunId)).running, false);
      } finally {
        off();
      }
    },
  });

  assert.equal(code, 0);
  assert.ok(stopResult?.ok);
  assert.equal(stopResult?.wasRunning, true);
  assert.equal(workerAAborted, true, 'alpha request should be aborted by stopMinion');
  assert.equal(workerBCompleted, true, 'beta teammate should continue and complete without interruption');
  assert.equal(sawMinionStoppedEvent, true, 'minion.stopped event should be emitted');
});

test('concurrent cold retries share one runtime and ACK one in-place retry before completion', { timeout: 10000 }, async t => {
  const { workspace } = await createTempEnv(t);
  let release!: () => void;
  const retryGate = new Promise<void>(resolve => { release = resolve; });
  let attempt = 0;
  let retryPromptMessages: Array<{ role: string; content: string | null }> = [];

  const failingAdapter: ModelAdapter = {
    contextWindowTokens: () => 4096,
    async complete(req: ModelRequest): Promise<ModelResponse> {
      attempt++;
      if (attempt === 1) {
        throw new Error('HTTP 502 upstream gateway error');
      }
      await retryGate;
      retryPromptMessages = req.messages.map(m => ({ role: m.role, content: m.content }));
      return {
        message: {
          role: 'assistant',
          content: null,
          toolCalls: [{
            id: 'tc-deliver',
            name: 'send',
            arguments: JSON.stringify({ to: ['user'], content: 'Recovered cleanly on retry.' }),
          }, {
            id: 'tc-sleep',
            name: 'sleep',
            arguments: '{}',
          }],
        },
        usage: { inputTokens: 10, outputTokens: 6, totalTokens: 16 },
      };
    },
  };

  let runId = '';
  let runDir = '';
  // Process 1: run fails with 502 and stops cleanly to disk.
  const code1 = await main(['--workspace', workspace], {
    isTTY: true,
    plugins: [api => { api.setModelAdapter(() => failingAdapter); }],
    tui: async (bridge: CliRuntimeBridge) => {
      runId = (await bridge.continueRun('solve task', { detached: true })) as string;
      const snap = await bridge.getRunSnapshot!(runId);
      runDir = snap.runDir;
      assert.equal(snap.state?.status, 'stopped');
    },
  });
  assert.equal(code1, 0);
  assert.ok(runId && runDir);

  // Process 2 (cold hydrate from disk): bridge.retryMinion(targetId, runId) resumes in-place.
  let retryRes: { ok: boolean; minionId: string; runId: string } | undefined;
  let finalStatus = '';
  let archivedRunId = '';
  const code2 = await main(['--workspace', workspace], {
    isTTY: true,
    plugins: [api => { api.setModelAdapter(() => failingAdapter); }],
    tui: async (bridge: CliRuntimeBridge) => {
      const retries = await Promise.allSettled([
        bridge.retryMinion!('orchestrator', runId),
        bridge.retryMinion!('minion-0', runDir),
      ]);
      try {
        const accepted = retries.filter(result => result.status === 'fulfilled');
        assert.equal(accepted.length, 1, 'run directory and ID must not hydrate independent runtimes');
        retryRes = accepted[0]!.value;
        assert.equal(retryRes.minionId, 'minion-0');
        assert.match(String(retries.find(result => result.status === 'rejected')?.reason), /running|no interrupted wake/);
        assert.deepEqual(bridge.listActiveRunIds!(), [runId]);
      } finally { release(); }
      await new Promise<void>(resolve => {
        const off = bridge.onActiveRunsChange!(ids => {
          if (!ids.includes(runId)) { off(); resolve(); }
        });
      });
      finalStatus = String((await bridge.getRunSnapshot!(runId)).state?.status);
      // Also exercise bridge.exportRunArchive + importRunArchive round-trip
      const archive = await bridge.exportRunArchive!(runId);
      archivedRunId = archive.runId;
      const imported = await bridge.importRunArchive!(archive);
      assert.notEqual(imported.runId, runId, 'importing existing runId should generate a collision-safe id');
      assert.equal(imported.status, 'completed');
    },
  });

  assert.equal(code2, 0);
  assert.equal(attempt, 2);
  assert.equal(retryRes?.ok, true);
  assert.equal(retryRes?.runId, runId);
  assert.equal(finalStatus, 'completed');
  assert.equal(archivedRunId, runId);

  // Ensure no synthetic "continue" user message was injected into persisted history.
  const stateRaw = JSON.parse(await readFile(join(runDir, 'state.json'), 'utf8')) as {
    minions: Array<{ id: string; history: Array<{ role: string; content: string | null }> }>;
  };
  const rootUserMsgs = stateRaw.minions[0]!.history.filter(m => m.role === 'user');
  assert.equal(rootUserMsgs.length, 1, 'retryMinion must not inject synthetic user messages into history');
  assert.ok(retryPromptMessages.some(m => m.role === 'user' && m.content?.includes('solve task')));
});

test('bridge.compactMinion manually compacts an idle minion context', async t => {
  const { workspace } = await createTempEnv(t);
  let step = 0;

  const adapter: ModelAdapter = {
    contextWindowTokens: () => 4096,
    async complete(req: ModelRequest): Promise<ModelResponse> {
      if (req.summaryTokens !== undefined) {
        return {
          message: { role: 'assistant', content: 'Compact summary of earlier work.' },
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        };
      }
      step++;
      const filler = 'detailed progress note '.repeat(80);
      if (step <= 3) {
        return {
          message: {
            role: 'assistant',
            content: `${filler} step ${step}`,
            toolCalls: [{
              id: `tc-mem-${step}`,
              name: 'members',
              arguments: '{}',
            }],
          },
          usage: { inputTokens: 100, outputTokens: 80, totalTokens: 180 },
        };
      }
      return {
        message: {
          role: 'assistant',
          content: null,
          toolCalls: [{
            id: 'tc-done',
            name: 'send',
            arguments: JSON.stringify({ to: ['user'], content: 'Finished multi-step work.' }),
          }, { id: 'tc-sleep', name: 'sleep', arguments: '{}' }],
        },
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      };
    },
  };

  let compactRes: { minionId: string; applied: boolean; queued?: boolean; before?: number; after?: number; reason?: string } | undefined;
  const code = await main(['--workspace', workspace], {
    isTTY: true,
    plugins: [api => { api.setModelAdapter(() => adapter); }],
    tui: async (bridge: CliRuntimeBridge) => {
      const runId = (await bridge.continueRun('do several steps', { detached: true })) as string;
      assert.equal((await bridge.getRunSnapshot!(runId)).state?.status, 'completed');
      compactRes = await bridge.compactMinion!(undefined, { runId });
    },
  });

  assert.equal(code, 0);
  assert.ok(compactRes);
  assert.equal(compactRes.minionId, 'minion-0');
  assert.equal(compactRes.applied, true, `expected manual compact to apply, got ${JSON.stringify(compactRes)}`);
  assert.ok((compactRes.after ?? 0) < (compactRes.before ?? 0));
});

test('manual compaction respects a concurrent stop and an already paused minion', { timeout: 10000 }, async t => {
  const { workspace } = await createTempEnv(t);
  let started!: () => void;
  const compacting = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let wakes = 0;
  const plugin: ClawPlugin = api => api.setRunner(() => ({
    async run(ctx) {
      if (ctx.messages.at(-1)?.content !== 'other') wakes++;
      await ctx.invoke('org.send', { to: 'user', content: 'seeded' });
      await ctx.invoke('sleep', {});
      return {};
    },
    async compact() {
      started();
      await gate;
      return { compact: null, applied: false, reason: 'nothing_to_compact' };
    },
  }));
  const code = await main(['--workspace', workspace], {
    isTTY: true, plugins: [plugin],
    tui: async bridge => {
      const runId = await bridge.continueRun('seed', { detached: true });
      assert.ok(runId);
      const options = { runId, resumeAfter: true };
      const first = bridge.compactMinion!(undefined, options);
      await compacting;
      try {
        // Exceed the warm-session capacity before the compact operation has a drive to track.
        await Promise.all(Array.from({ length: 7 }, () => bridge.continueRun('other', { detached: true })));
        assert.ok(bridge.getSessionReplayEvents!(runId), 'an in-flight compact must remain live');
        await bridge.stopMinion!('orchestrator', 'paused while compacting', runId);
      } finally { release(); }
      const interrupted = await first;
      assert.equal(interrupted.reason, 'interrupted');
      assert.equal(interrupted.resumed, false);
      assert.equal((await bridge.compactMinion!(undefined, options)).resumed, false);
      assert.deepEqual(bridge.listActiveRunIds!(), []);
    },
  });
  assert.equal(code, 0);
  assert.equal(wakes, 1);
});

test('a ledger failure after acceptance rejects completion and signals live clients without replaying the submission', { timeout: 10000 }, async t => {
  const { workspace } = await createTempEnv(t);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const plugin: ClawPlugin = api => api.setRunner(() => ({
    async run(ctx) {
      await gate;
      await ctx.invoke('org.send', { to: 'user', content: 'delivered' });
      await ctx.invoke('sleep', {});
      return {};
    },
  }));
  const code = await main(['--workspace', workspace], {
    isTTY: true, plugins: [plugin],
    tui: async bridge => {
      const failures: RuntimeEvent[] = [];
      const off = bridge.onRunEvent!(event => {
        if (event.type === 'runtime.persistence_error') failures.push(event);
      });
      const { runId, completion } = await bridge.submitContinuation!('go', { detached: true });
      assert.ok(runId && completion);
      try {
        const { runDir } = await bridge.getRunSnapshot!(runId);
        // Prevent the final summary rename without blocking state or event writes.
        await mkdir(join(runDir, 'summary.json'));
      } finally { release(); }
      await assert.rejects(completion, /summary\.json/);
      off();
      assert.equal(failures.length, 1);
      assert.equal(failures[0]!.ephemeral, true);
      const snap = await bridge.getRunSnapshot!(runId);
      assert.equal(snap.running, false);
      assert.equal(snap.events.filter(e => e.type === 'runtime.start').length, 1);
      assert.equal(snap.events.some(e => e.type === 'runtime.persistence_error'), false);
    },
  });
  assert.equal(code, 0);
});

test('interactive preflight rejects submissions without acknowledging a goal or allocating a run', async t => {
  const { workspace, globalDir } = await createTempEnv(t);
  await writeFile(join(globalDir, 'models', 'default.json'), JSON.stringify({
    defaultModel: 'lead', models: { lead: { model: 'mock', apiKeyEnv: 'CLAW_TEST_MISSING_KEY_FOR_BRIDGE' } },
  }));
  const code = await main(['--workspace', workspace], {
    isTTY: true,
    tui: async bridge => {
      const missing = /CLAW_TEST_MISSING_KEY_FOR_BRIDGE/;
      await assert.rejects(bridge.startGoal!('start'), missing);
      await assert.rejects(bridge.startNewSession!('new'), missing);
      await assert.rejects(bridge.submitContinuation!('follow'), missing);
      assert.deepEqual(bridge.listActiveRunIds!(), []);
      assert.deepEqual(await bridge.listRecentRuns!(), []);
    },
  });
  assert.equal(code, 0);
});

test('RunView reduces minion.stopped without turning global view.status into stopped', () => {
  const view = initialView();
  const baseAt = '2026-12-18T05:00:00.000Z';
  reduce(view, { type: 'runtime.start', timestamp: baseAt, minionId: 'minion-0', data: { goal: 'ship feature' } });
  reduce(view, { type: 'minion.spawn', timestamp: baseAt, minionId: 'minion-0', data: { name: 'orchestrator', model: 'lead' } });
  reduce(view, { type: 'minion.spawn', timestamp: baseAt, minionId: 'minion-1', data: { name: 'alpha', model: 'worker', parentId: 'minion-0' } });
  reduce(view, { type: 'minion.wake', timestamp: baseAt, minionId: 'minion-0' });
  reduce(view, { type: 'minion.wake', timestamp: baseAt, minionId: 'minion-1' });
  reduce(view, { type: 'model.start', timestamp: baseAt, minionId: 'minion-1', model: 'worker', data: { requestId: 'req-1' } });
  reduce(view, { type: 'tool.start', timestamp: baseAt, minionId: 'minion-1', data: { callId: 'tc-1', tool: 'shell', args: { command: 'sleep 10' } } });

  reduce(view, {
    type: 'minion.stopped',
    timestamp: '2026-12-18T05:00:05.000Z',
    minionId: 'minion-1',
    data: { reason: 'Stopped by user' },
  });

  assert.equal(view.status, 'running', 'global view.status must remain running when only one minion is stopped');
  assert.equal(view.members['minion-0']?.status, 'running');
  assert.equal(view.members['minion-1']?.status, 'idle');
  assert.equal(view.members['minion-1']?.liveThink, undefined);
  assert.equal(view.members['minion-1']?.liveTool, undefined);
  assert.equal(view.activeWakes['minion-1'], undefined);
  assert.equal(Object.keys(view.activeRequests).length, 0);
  const sysItem = view.items.find(it => it.kind === 'sys' && it.subjectId === 'minion-1' && it.text.includes('Stopped by user'));
  assert.ok(sysItem, 'should record concise system notice for stopped minion');
});
