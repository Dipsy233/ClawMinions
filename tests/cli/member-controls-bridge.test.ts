import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../src/cli/index.js';
import type { ClawPlugin, CliRuntimeBridge } from '../../src/host/index.js';
import type { ModelAdapter, ModelRequest, ModelResponse } from '../../src/core/types/index.js';
import { initialView, reduce } from '../../src/shared/view/index.js';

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
        await ctx.invoke('org.spawn_team', {
          members: ['alpha', 'beta'].map(name => ({ name, model: 'worker', instructions: name, start: 'standby' })),
          sharedCapabilities: ['org.send'],
        });
        teamReady();
        await gate;
      }
      await ctx.invoke('org.send', { to: 'user', content: `${ctx.minion.name}: ${content}` });
      return {};
    },
  }));
  const code = await main(['--workspace', workspace], {
    isTTY: true, plugins: [plugin],
    tui: async bridge => {
      const targetIds = ['minion-2', 'minion-1', 'alpha'];
      await assert.rejects(bridge.continueRun('no session', { targetIds }), /before a run has started/);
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
          message: { role: 'assistant', content: 'beta finished work' },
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
              name: 'spawn_team',
              arguments: JSON.stringify({
                members: [
                  { name: 'alpha', instructions: 'alpha-role', model: 'worker', capabilities: ['send'], initialMessage: 'work A' },
                  { name: 'beta', instructions: 'beta-role', model: 'worker', capabilities: ['send'], initialMessage: 'work B' },
                ],
                wait: false,
              }),
            }],
          },
          usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
        };
      }
      return {
        message: { role: 'assistant', content: 'team spawned' },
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
        const turnPromise = bridge.continueRun('spawn alpha and beta', { detached: true });
        await workerAStartedPromise;
        const activeIds = bridge.listActiveRunIds!();
        assert.equal(activeIds.length, 1);
        capturedRunId = activeIds[0]!;
        stopResult = await bridge.stopMinion!('alpha', 'Manual pause', capturedRunId);
        releaseWorkerB();
        await turnPromise;
        const waitDone = Date.now() + 5000;
        while (Date.now() < waitDone) {
          const snap = await bridge.getRunSnapshot!(capturedRunId);
          if (!snap.running) break;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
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

test('bridge.retryMinion resumes a stopped minion in-place after cold hydration without synthetic user message', async t => {
  const { workspace } = await createTempEnv(t);
  let attempt = 0;
  let retryPromptMessages: Array<{ role: string; content: string | null }> = [];

  const failingAdapter: ModelAdapter = {
    contextWindowTokens: () => 4096,
    async complete(req: ModelRequest): Promise<ModelResponse> {
      attempt++;
      if (attempt === 1) {
        throw new Error('HTTP 502 upstream gateway error');
      }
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
      const failDeadline = Date.now() + 5000;
      while (Date.now() < failDeadline) {
        const snap = await bridge.getRunSnapshot!(runId);
        runDir = snap.runDir;
        if (!snap.running) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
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
      retryRes = await bridge.retryMinion!('orchestrator', runId);
      // Wait for retry turn to settle
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const snap = await bridge.getRunSnapshot!(runId);
        if (!snap.running && snap.state?.status === 'completed') {
          finalStatus = String(snap.state.status);
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      // Also exercise bridge.exportRunArchive + importRunArchive round-trip
      const archive = await bridge.exportRunArchive!(runId);
      archivedRunId = archive.runId;
      const imported = await bridge.importRunArchive!(archive);
      assert.notEqual(imported.runId, runId, 'importing existing runId should generate a collision-safe id');
      assert.equal(imported.status, 'completed');
    },
  });

  assert.equal(code2, 0);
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
      const sys = req.messages.find(m => m.role === 'system')?.content ?? '';
      if (sys.includes('compact') || sys.includes('summary') || sys.includes('Summarize')) {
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
          }],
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
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const snap = await bridge.getRunSnapshot!(runId);
        if (!snap.running && snap.state?.status === 'completed') break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      compactRes = await bridge.compactMinion!(undefined, { runId });
    },
  });

  assert.equal(code, 0);
  assert.ok(compactRes);
  assert.equal(compactRes.minionId, 'minion-0');
  assert.equal(compactRes.applied, true, `expected manual compact to apply, got ${JSON.stringify(compactRes)}`);
  assert.ok((compactRes.after ?? 0) < (compactRes.before ?? 0));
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
