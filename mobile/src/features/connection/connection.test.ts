import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createStoredConnection, LanConnection } from './connection';
import { LanTransport, type OpenRunStreamOptions } from './transport';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function sse(chunks: string[], keepOpen = true) {
  let closeStream: (() => void) | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      closeStream = () => controller.close();
      if (!keepOpen) controller.close();
    },
  });
  return { response: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }), close: () => closeStream?.() };
}

test('connection bootstraps from /v1/runs, selects runs statelessly via /v1/runs/:id/snapshot + /v1/stream?runId=, and never steals PC focus', async () => {
  const original = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  const streams: Array<{ close: () => void; url: string }> = [];

  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    requests.push({ url, method, body });

    if (url.endsWith('/v1/runs')) {
      return json({
        sequence: 3,
        projectName: 'ClawMinions',
        appVersion: '0.2.0',
        recentRuns: [
          { runId: 'run-a', goal: 'Alpha task', status: 'completed', updatedAt: '2026-01-01T00:00:00Z' },
          { runId: 'run-b', goal: 'Beta task', status: 'running', updatedAt: '2026-01-01T00:01:00Z' },
        ],
        runningRunIds: ['run-b'],
        models: {},
        profiles: [],
        limits: { maxConcurrent: 4 },
        resources: null,
      });
    }
    if (url.endsWith('/v1/runs/run-b/snapshot')) {
      return json({
        sequence: 5,
        runId: 'run-b',
        state: {
          type: 'session_snapshot',
          runId: 'run-b',
          status: 'running',
          members: [{ id: 'minion-0', name: 'orchestrator', status: 'running' }],
        },
        events: [
          { seq: 1, type: 'runtime.start', runId: 'run-b', data: { goal: 'Beta task' } },
          { seq: 2, type: 'minion.spawn', runId: 'run-b', minionId: 'minion-0', data: { name: 'orchestrator' } },
        ],
        touchedFiles: ['src/index.ts'],
        running: true,
      });
    }
    if (url.includes('/v1/stream')) {
      const parsed = new URL(url);
      const runId = parsed.searchParams.get('runId');
      const chunks = [`event: synced\ndata: ${JSON.stringify({ sequence: runId ? 5 : 3, runId })}\n\n`];
      if (runId === 'run-b') {
        chunks.push(
          `event: frame\ndata: ${JSON.stringify({
            sequence: 6,
            frame: {
              type: 'event',
              runId: 'run-b',
              event: {
                seq: 3,
                type: 'mailbox.send',
                runId: 'run-b',
                minionId: 'minion-0',
                data: { from: 'minion-0', to: 'user', content: 'Beta live update' },
              },
            },
          })}\n\n`,
        );
      }
      const stream = sse(chunks);
      streams.push({ close: stream.close, url });
      return stream.response;
    }
    if (url.endsWith('/v1/rpc')) {
      if (body?.method === 'sendFromUser') {
        return json({ id: body.id, result: { ok: true } });
      }
      if (body?.method === 'startGoal') {
        return json({ id: body.id, result: { ok: true, runId: 'run-b' } });
      }
      return json({ id: body?.id, result: { ok: true } });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;

  const connection = new LanConnection({ address: 'http://127.0.0.1:4242', token: 'tok' });
  try {
    await connection.connect();
    await tick();
    await tick();

    assert.equal(connection.getSnapshot().status, 'connected');
    assert.equal(connection.getSnapshot().canControl, true);
    assert.equal(connection.getSnapshot().projectName, 'ClawMinions');
    assert.equal(connection.getSnapshot().recentRuns.length, 2);
    assert.deepEqual(connection.getSnapshot().runningRunIds, ['run-b']);
    assert.equal(streams[0]?.url.includes('/v1/stream'), true);
    assert.equal(streams[0]?.url.includes('runId='), false);

    // Select run-b without calling switchSessionToRun.
    await connection.selectSession('run-b');
    await tick();
    await tick();
    assert.equal(connection.getSnapshot().activeRunId, 'run-b');
    assert.equal(connection.getSnapshot().view.runId, 'run-b');
    assert.equal(connection.getSnapshot().view.goal, 'Beta task');
    assert.ok(connection.getSnapshot().view.items.some(i => i.text.includes('Beta live update')));
    assert.equal(streams[1]?.url.includes('runId=run-b'), true);
    assert.equal(requests.some(r => r.body?.method === 'switchSessionToRun'), false);

    // Sending message passes runId and omits expectedRunId.
    await connection.send('Proceed!');
    const sendCall = requests.find(r => r.body?.method === 'sendFromUser');
    assert.ok(sendCall);
    assert.deepEqual(sendCall.body?.params, { runId: 'run-b', content: 'Proceed!' });
    assert.equal('expectedRunId' in (sendCall.body ?? {}), false);

    // Entering standby resets local state without calling startNewSession RPC on PC.
    connection.enterStandby();
    await tick();
    assert.equal(connection.getSnapshot().activeRunId, '');
    assert.equal(connection.getSnapshot().view.runId ?? '', '');
    assert.equal(requests.some(r => r.body?.method === 'startNewSession'), false);

    // Sending from blank standby starts a detached goal and opens its runId.
    await connection.send('Start brand new');
    await tick();
    const startCall = requests.find(r => r.body?.method === 'startGoal');
    assert.ok(startCall);
    assert.deepEqual(startCall.body?.params, { goal: 'Start brand new' });
    assert.equal('expectedRunId' in (startCall.body ?? {}), false);
    assert.equal(connection.getSnapshot().activeRunId, 'run-b');
  } finally {
    connection.disconnect();
    for (const s of streams) s.close();
    globalThis.fetch = original;
  }
});

test('runs_updated and models_updated frames update metadata live and ignore unrelated run events', async () => {
  const original = globalThis.fetch;
  const streams: Array<{ close: () => void }> = [];

  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/v1/runs')) {
      return json({
        sequence: 1,
        projectName: 'ClawMinions',
        recentRuns: [],
        runningRunIds: [],
        models: {},
        profiles: [],
        limits: {},
        resources: null,
      });
    }
    if (url.includes('/v1/stream')) {
      const stream = sse([
        `event: synced\ndata: ${JSON.stringify({ sequence: 1, runId: null })}\n\n`,
        `event: frame\ndata: ${JSON.stringify({
          sequence: 2,
          frame: {
            type: 'runs_updated',
            recentRuns: [{ runId: 'run-new', goal: 'Fresh run', status: 'running', updatedAt: '2026-01-01T00:02:00Z' }],
            runningRunIds: ['run-new'],
          },
        })}\n\n`,
        `event: frame\ndata: ${JSON.stringify({
          sequence: 3,
          frame: {
            type: 'event',
            runId: 'run-other',
            event: { seq: 1, type: 'runtime.start', runId: 'run-other', data: { goal: 'Leak' } },
          },
        })}\n\n`,
        `event: frame\ndata: ${JSON.stringify({
          sequence: 4,
          frame: {
            type: 'models_updated',
            models: {},
            limits: { limits: { maxConcurrent: 6 } },
          },
        })}\n\n`,
      ]);
      streams.push(stream);
      return stream.response;
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;

  const connection = new LanConnection({ address: 'http://127.0.0.1:4242', token: 'tok' });
  try {
    await connection.connect();
    await tick();
    await tick();
    assert.equal(connection.getSnapshot().recentRuns[0]?.runId, 'run-new');
    assert.deepEqual(connection.getSnapshot().runningRunIds, ['run-new']);
    assert.equal(connection.getSnapshot().limits.limits?.maxConcurrent, 6);
    // Unrelated event must not pollute blank standby view.
    assert.equal(connection.getSnapshot().view.runId ?? '', '');
    assert.equal(connection.getSnapshot().view.goal ?? '', '');
  } finally {
    connection.disconnect();
    for (const s of streams) s.close();
    globalThis.fetch = original;
  }
});

test('refreshSessions surfaces error in runsError without tearing down connection status', async () => {
  const original = globalThis.fetch;
  let runsCount = 0;
  const streams: Array<{ close: () => void }> = [];

  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/v1/runs')) {
      runsCount++;
      if (runsCount === 1) {
        return json({ sequence: 1, projectName: 'Demo', recentRuns: [], runningRunIds: [] });
      }
      return json({ error: { code: 'ERR', message: 'disk busy' } }, 500);
    }
    if (url.includes('/v1/stream')) {
      const stream = sse([`event: synced\ndata: ${JSON.stringify({ sequence: 1, runId: null })}\n\n`]);
      streams.push(stream);
      return stream.response;
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;

  const connection = new LanConnection({ address: 'http://127.0.0.1:4242', token: 'tok' });
  try {
    await connection.connect();
    await tick();
    assert.equal(connection.getSnapshot().status, 'connected');
    await assert.rejects(connection.refreshSessions());
    assert.equal(connection.getSnapshot().status, 'connected');
    assert.equal(connection.getSnapshot().runsError, 'disk busy');
  } finally {
    connection.disconnect();
    for (const s of streams) s.close();
    globalThis.fetch = original;
  }
});

test('scoped bridge_error and run_deleted only affect the active run, and connect marks loadingRuns before runs return', async () => {
  const original = globalThis.fetch;
  const streams: Array<{ close: () => void }> = [];
  let releaseRuns!: () => void;
  const runsGate = new Promise<void>(resolve => { releaseRuns = resolve; });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/v1/runs')) {
      await runsGate;
      return json({
        workspace: 'E:\\workspace',
        projectName: 'workspace',
        models: {},
        recentRuns: [{ runId: 'run-a', goal: 'A', status: 'running', updatedAt: '2026-12-18T00:00:00Z' }],
        runningRunIds: ['run-a'],
      });
    }
    if (url.includes('/v1/runs/run-a/snapshot')) {
      return json({
        runId: 'run-a',
        running: true,
        state: { type: 'session_snapshot', runId: 'run-a', status: 'running', members: [] },
        events: [],
        sequence: 1,
      });
    }
    if (url.includes('/v1/stream?runId=run-a')) {
      const stream = sse([
        'event: synced\ndata: {"sequence":1}\n\n',
        `event: frame\ndata: ${JSON.stringify({ sequence: 2, frame: { type: 'bridge_error', runId: 'run-b', error: 'bg fail' } })}\n\n`,
        `event: frame\ndata: ${JSON.stringify({ sequence: 3, frame: { type: 'run_deleted', runId: 'run-b' } })}\n\n`,
        `event: frame\ndata: ${JSON.stringify({ sequence: 4, frame: { type: 'run_deleted', runId: 'run-a' } })}\n\n`,
      ]);
      streams.push(stream);
      return stream.response;
    }
    if (url.includes('/v1/stream')) {
      const stream = sse(['event: synced\ndata: {"sequence":1}\n\n']);
      streams.push(stream);
      return stream.response;
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;

  const connection = new LanConnection({ address: 'http://127.0.0.1:1', token: 'tok' });
  try {
    const connecting = connection.connect();
    assert.equal(connection.getSnapshot().loadingRuns, true);
    releaseRuns();
    await connecting;
    assert.equal(connection.getSnapshot().loadingRuns, false);
    for (let i = 0; i < 4; i++) await tick();

    await connection.selectSession('run-a');
    for (let i = 0; i < 6; i++) await tick();
    assert.equal(connection.getSnapshot().error, null);
    assert.equal(connection.getSnapshot().activeRunId, '');
    assert.equal(connection.getSnapshot().view.runId ?? '', '');
  } finally {
    connection.disconnect();
    for (const s of streams) s.close();
    globalThis.fetch = original;
  }
});

test('connection auto-resyncs snapshot on resync_required and throttles model.delta stream flushes cleanly', async () => {
  const original = globalThis.fetch;
  const streams: Array<{ response: Response; close: () => void }> = [];
  let snapshotCalls = 0;

  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/v1/runs')) {
      return json({
        workspace: 'E:\\workspace',
        projectName: 'workspace',
        models: {},
        recentRuns: [{ runId: 'run-a', goal: 'A', status: 'running', updatedAt: '2026-12-18T00:00:00Z' }],
        runningRunIds: ['run-a'],
      });
    }
    if (url.includes('/v1/runs/run-a/snapshot')) {
      snapshotCalls++;
      return json({
        runId: 'run-a',
        running: true,
        state: {
          type: 'session_snapshot',
          runId: 'run-a',
          status: 'running',
          members: [{ id: 'root', name: 'root', status: 'running' }],
        },
        events: snapshotCalls >= 2
          ? [{ seq: 3, type: 'mailbox.send', runId: 'run-a', minionId: 'root', timestamp: '2026-12-18T00:00:02Z', data: { from: 'root', to: 'user', content: 'recovered-after-gap' } }]
          : [],
        sequence: snapshotCalls >= 2 ? 1200 : 1,
      });
    }
    if (url.includes('/v1/stream?runId=run-a')) {
      const stream = sse(snapshotCalls >= 2 ? ['event: synced\ndata: {"sequence":1200}\n\n'] : [
        'event: synced\ndata: {"sequence":1}\n\n',
        `event: frame\ndata: ${JSON.stringify({ sequence: 1, frame: { type: 'event', runId: 'run-a', event: { type: 'model.delta', runId: 'run-a', ephemeral: true, data: { minionId: 'root', text: 'tok1' } } } })}\n\n`,
        `event: frame\ndata: ${JSON.stringify({ sequence: 1, frame: { type: 'event', runId: 'run-a', event: { type: 'model.delta', runId: 'run-a', ephemeral: true, data: { minionId: 'root', text: 'tok2' } } } })}\n\n`,
        `event: frame\ndata: ${JSON.stringify({ sequence: 1, frame: { type: 'event', runId: 'run-a', event: { type: 'model.delta', runId: 'run-a', ephemeral: true, data: { minionId: 'root', text: 'tok3' } } } })}\n\n`,
        'event: resync_required\ndata: {"sequence":1200,"runId":"run-a"}\n\n',
      ]);
      streams.push(stream);
      return stream.response;
    }
    if (url.includes('/v1/stream')) {
      const stream = sse(['event: synced\ndata: {"sequence":1}\n\n']);
      streams.push(stream);
      return stream.response;
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;

  const connection = new LanConnection({ address: 'http://127.0.0.1:1', token: 'tok' });
  let notifyCount = 0;
  const unsub = connection.subscribe(() => { notifyCount++; });
  try {
    await connection.connect();
    for (let i = 0; i < 4; i++) await tick();

    notifyCount = 0;
    await connection.selectSession('run-a');
    await new Promise(resolve => setTimeout(resolve, 80));

    assert.equal(snapshotCalls, 2, 'resync_required should trigger automatic snapshot resync');
    assert.ok(
      connection.getSnapshot().view.items.some(item => item.text?.includes('recovered-after-gap')),
      'resynced snapshot items should populate view',
    );
    assert.equal(connection.getSnapshot().status, 'connected');
    assert.ok(notifyCount < 8, `expected throttled notifications, got ${notifyCount}`);
  } finally {
    unsub();
    connection.disconnect();
    for (const s of streams) s.close();
    globalThis.fetch = original;
  }
});

test('connection forwards stopMinion, retryMinion, compactMinion with activeRunId and onlyTarget on continueRun', async () => {
  const original = globalThis.fetch;
  const streams: ReturnType<typeof sse>[] = [];
  const rpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/v1/runs')) {
      return json({
        workspace: 'E:\\workspace',
        projectName: 'workspace',
        models: {},
        recentRuns: [{ runId: 'run-m', goal: 'M', status: 'stopped', updatedAt: '2026-12-18T00:00:00Z' }],
        runningRunIds: [],
      });
    }
    if (url.endsWith('/v1/runs/run-m/snapshot')) {
      return json({
        sequence: 2,
        runId: 'run-m',
        running: false,
        state: { type: 'session_snapshot', runId: 'run-m', status: 'stopped', members: [{ id: 'minion-0', name: 'orchestrator', status: 'idle' }] },
        events: [],
        touchedFiles: [],
      });
    }
    if (url.includes('/v1/stream')) {
      const stream = sse(['event: synced\ndata: {"sequence":2}\n\n']);
      streams.push(stream);
      return stream.response;
    }
    if (url.endsWith('/v1/rpc')) {
      const body = JSON.parse(String(init?.body || '{}'));
      rpcs.push({ method: body.method, params: body.params });
      return json({ id: body.id, result: { ok: true, minionId: body.params?.targetId ?? 'minion-0', applied: true } });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;

  const connection = new LanConnection({ address: 'http://127.0.0.1:43120', token: 'tok' });
  try {
    await connection.connect();
    await tick();
    await connection.selectSession('run-m');
    await tick();

    await connection.stopMinion('minion-0', 'pause');
    await connection.retryMinion('minion-0');
    await connection.compactMinion('minion-0', { resumeAfter: true });
    await connection.send('ping one', 'minion-0');

    assert.deepEqual(rpcs[0], { method: 'stopMinion', params: { runId: 'run-m', targetId: 'minion-0', reason: 'pause' } });
    assert.deepEqual(rpcs[1], { method: 'retryMinion', params: { runId: 'run-m', targetId: 'minion-0' } });
    assert.deepEqual(rpcs[2], { method: 'compactMinion', params: { runId: 'run-m', targetId: 'minion-0', resumeAfter: true } });
    assert.deepEqual(rpcs[3], { method: 'continueRun', params: { runId: 'run-m', followUp: 'ping one', targetId: 'minion-0', onlyTarget: true } });

    const sampleAttachment = {
      id: `${'c'.repeat(64)}.png`,
      kind: 'staged' as const,
      uri: `attachment://${'c'.repeat(64)}.png`,
      mime: 'image/png',
      bytes: 1024,
      sha256: 'c'.repeat(64),
      width: 400,
      height: 300,
      name: 'ui.png',
    };
    await connection.send('', 'minion-0', [sampleAttachment]);
    await connection.reply('Option A', [sampleAttachment]);
    assert.deepEqual(rpcs[4], {
      method: 'continueRun',
      params: {
        runId: 'run-m',
        followUp: '[Attached image]',
        targetId: 'minion-0',
        onlyTarget: true,
        attachments: [sampleAttachment],
      },
    });
    assert.deepEqual(rpcs[5], {
      method: 'replyQuestion',
      params: {
        runId: 'run-m',
        answer: 'Option A',
        attachments: [sampleAttachment],
      },
    });
    const id = `${'d'.repeat(64)}.txt`;
    const stagedText = {
      id, kind: 'staged' as const, uri: `attachment://${id}`, sha256: 'd'.repeat(64),
      bytes: 1234, mime: 'text/plain', name: 'notes.md', caption: 'review',
    };
    await connection.send('', undefined, [stagedText]);
    await connection.reply('', [sampleAttachment, stagedText]);
    assert.deepEqual(rpcs[6], {
      method: 'continueRun', params: { runId: 'run-m', followUp: '[Attachments]', attachments: [stagedText] },
    });
    assert.deepEqual(rpcs[7], {
      method: 'replyQuestion', params: { runId: 'run-m', answer: '[Attachments]', attachments: [sampleAttachment, stagedText] },
    });
    await assert.rejects(connection.fetchAttachmentBlob(stagedText, 'old-workspace'), /工作区或会话已变更/);
  } finally {
    connection.disconnect();
    for (const s of streams) s.close();
    globalThis.fetch = original;
  }
});

test('multi-workspace sessionKey isolates same runId frames, routes RPCs with sessionKey/workspaceKey, and isolates run_deleted', async () => {
  const original = globalThis.fetch;
  const wsA = 'ws_aaaaaaaaaaaaaaaa';
  const wsB = 'ws_bbbbbbbbbbbbbbbb';
  const skA = `${wsA}__same-run`;
  const skB = `${wsB}__same-run`;
  const streams: Array<{ close: () => void; url: string }> = [];
  const rpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
  const snapshotUrls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/v1/runs')) {
      return json({
        sequence: 10,
        projectName: 'RepoA',
        activeWorkspaceKey: wsA,
        workspaces: [
          { workspaceKey: wsA, name: 'RepoA', active: true, runCount: 1, runningCount: 1 },
          { workspaceKey: wsB, name: 'RepoB', active: false, runCount: 1, runningCount: 1 },
        ],
        recentRuns: [
          { runId: 'same-run', workspaceKey: wsA, workspaceName: 'RepoA', sessionKey: skA, goal: 'Goal A', status: 'running', updatedAt: '2026-01-01T00:00:00Z' },
          { runId: 'same-run', workspaceKey: wsB, workspaceName: 'RepoB', sessionKey: skB, goal: 'Goal B', status: 'running', updatedAt: '2026-01-01T00:01:00Z' },
        ],
        runningRunIds: ['same-run'],
        runningSessionKeys: [skA, skB],
      });
    }
    if (url.includes(`/v1/runs/${encodeURIComponent(skB)}/snapshot`)) {
      snapshotUrls.push(url);
      return json({
        sequence: 12,
        runId: 'same-run',
        workspaceKey: wsB,
        workspaceName: 'RepoB',
        sessionKey: skB,
        running: true,
        state: {
          type: 'session_snapshot',
          runId: 'same-run',
          workspaceKey: wsB,
          sessionKey: skB,
          status: 'running',
          members: [{ id: 'minion-0', name: 'orchestrator', status: 'running' }],
        },
        events: [
          { seq: 1, type: 'runtime.start', runId: 'same-run', data: { goal: 'Goal B' } },
          { seq: 2, type: 'minion.spawn', runId: 'same-run', minionId: 'minion-0', data: { name: 'orchestrator' } },
        ],
      });
    }
    if (url.includes(`/v1/runs/${encodeURIComponent(`${wsB}__run-new`)}/snapshot`)) {
      snapshotUrls.push(url);
      return json({
        sequence: 20,
        runId: 'run-new',
        workspaceKey: wsB,
        workspaceName: 'RepoB',
        sessionKey: `${wsB}__run-new`,
        running: true,
        state: {
          type: 'session_snapshot',
          runId: 'run-new',
          workspaceKey: wsB,
          sessionKey: `${wsB}__run-new`,
          status: 'running',
          members: [],
        },
        events: [{ seq: 1, type: 'runtime.start', runId: 'run-new', data: { goal: 'New in B' } }],
      });
    }
    if (url.includes('/v1/stream')) {
      const parsed = new URL(url);
      const sk = parsed.searchParams.get('sessionKey');
      const chunks = [`event: synced\ndata: ${JSON.stringify({ sequence: 12, runId: sk ? 'same-run' : null, sessionKey: sk })}\n\n`];
      if (sk === skB) {
        // Conflicting event from wsA with identical runId must be dropped!
        chunks.push(
          `event: frame\ndata: ${JSON.stringify({
            sequence: 13,
            frame: {
              type: 'event',
              runId: 'same-run',
              workspaceKey: wsA,
              sessionKey: skA,
              event: {
                seq: 3,
                type: 'mailbox.send',
                runId: 'same-run',
                minionId: 'minion-0',
                data: { from: 'minion-0', to: 'user', content: 'LEAK_FROM_WS_A' },
              },
            },
          })}\n\n`,
        );
        // Matching event from wsB must be projected!
        chunks.push(
          `event: frame\ndata: ${JSON.stringify({
            sequence: 14,
            frame: {
              type: 'event',
              runId: 'same-run',
              workspaceKey: wsB,
              sessionKey: skB,
              event: {
                seq: 3,
                type: 'mailbox.send',
                runId: 'same-run',
                minionId: 'minion-0',
                data: { from: 'minion-0', to: 'user', content: 'VALID_FROM_WS_B' },
              },
            },
          })}\n\n`,
        );
        // bridge_error & run_deleted for wsA's same-run must NOT affect active wsB session!
        chunks.push(
          `event: frame\ndata: ${JSON.stringify({
            sequence: 15,
            frame: { type: 'bridge_error', runId: 'same-run', workspaceKey: wsA, sessionKey: skA, error: 'wsA error' },
          })}\n\n`,
        );
        chunks.push(
          `event: frame\ndata: ${JSON.stringify({
            sequence: 16,
            frame: { type: 'run_deleted', runId: 'same-run', workspaceKey: wsA, sessionKey: skA },
          })}\n\n`,
        );
      }
      const stream = sse(chunks);
      streams.push({ close: stream.close, url });
      return stream.response;
    }
    if (url.endsWith('/v1/rpc')) {
      const body = JSON.parse(String(init?.body || '{}'));
      rpcs.push({ method: body.method, params: body.params });
      if (body.method === 'startGoal') {
        return json({
          id: body.id,
          result: { ok: true, runId: 'run-new', workspaceKey: wsB, workspaceName: 'RepoB', sessionKey: `${wsB}__run-new` },
        });
      }
      return json({ id: body.id, result: { ok: true } });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;

  const connection = new LanConnection({ address: 'http://127.0.0.1:43121', token: 'tok' });
  try {
    await connection.connect();
    await tick();
    await tick();

    assert.equal(connection.getSnapshot().workspaces.length, 2);
    assert.deepEqual(connection.getSnapshot().runningSessionKeys, [skA, skB]);
    assert.equal(connection.getSnapshot().activeWorkspaceKey, wsA);

    await connection.selectSession(skB);
    for (let i = 0; i < 6; i++) await tick();

    const snapState = connection.getSnapshot();
    assert.equal(snapState.activeSessionKey, skB);
    assert.equal(snapState.activeRunId, 'same-run');
    assert.equal(snapState.activeWorkspaceKey, wsB);
    assert.equal(snapState.activeWorkspaceName, 'RepoB');
    assert.ok(streams.some(s => s.url.includes(`sessionKey=${encodeURIComponent(skB)}`)));
    // wsA event and error dropped, wsB event applied
    assert.equal(snapState.view.items.some(i => i.text.includes('LEAK_FROM_WS_A')), false);
    assert.equal(snapState.view.items.some(i => i.text.includes('VALID_FROM_WS_B')), true);
    assert.equal(snapState.error, null);
    // wsA deletion removed only wsA entry, wsB remains active and running
    assert.deepEqual(snapState.recentRuns.map(r => r.sessionKey), [skB]);
    assert.deepEqual(snapState.runningSessionKeys, [skB]);
    assert.deepEqual(snapState.runningRunIds, ['same-run']);

    // Session RPCs carry both sessionKey and runId
    await connection.send('Hello B');
    await connection.readArtifact('README.md');
    await connection.stop();
    assert.deepEqual(rpcs[0], { method: 'sendFromUser', params: { sessionKey: skB, runId: 'same-run', content: 'Hello B' } });
    assert.deepEqual(rpcs[1], { method: 'readWorkspaceFile', params: { path: 'README.md', sessionKey: skB, runId: 'same-run' } });
    assert.deepEqual(rpcs[2], { method: 'stop', params: { sessionKey: skB, runId: 'same-run' } });

    // deleteRun with sessionKey passes both sessionKey & runId and resets active session
    await connection.deleteRun(skB);
    await tick();
    assert.deepEqual(rpcs[3], { method: 'deleteRun', params: { sessionKey: skB, runId: 'same-run' } });
    assert.equal(connection.getSnapshot().activeSessionKey, '');
    assert.equal(connection.getSnapshot().activeRunId, '');

    // startNewSession with explicit workspaceKey forwards workspaceKey and selects returned sessionKey
    await connection.startNewSession('New in B', wsB);
    await tick();
    assert.deepEqual(rpcs[4], { method: 'startGoal', params: { goal: 'New in B', workspaceKey: wsB } });
    assert.equal(connection.getSnapshot().activeSessionKey, `${wsB}__run-new`);
    assert.equal(connection.getSnapshot().activeWorkspaceKey, wsB);
    assert.ok(snapshotUrls.some(u => u.includes(encodeURIComponent(`${wsB}__run-new`))));
  } finally {
    connection.disconnect();
    for (const s of streams) s.close();
    globalThis.fetch = original;
  }
});

function captureStreams(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const streams: OpenRunStreamOptions[] = [];
  t.mock.method(LanTransport.prototype, 'openStream', async (options: OpenRunStreamOptions) => {
    streams.push(options);
  });
  return streams;
}

test('reopening reuses the saved device without the pairing code, and revocation stops retries', async t => {
  const storage = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const streams = captureStreams(t);
  let pairs = 0, requests = 0, revoked = false;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/v1/pair')) {
      pairs++;
      return json({ clientId: 'phone', token: 'persisted', expiresAt: null });
    }
    requests++;
    assert.equal(String(input), 'http://127.0.0.1:43125/v1/runs');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer persisted');
    return revoked ? json({ error: 'revoked' }, 401) : json({ sequence: 0, recentRuns: [] });
  });
  const initial = createStoredConnection();
  await initial.pair('127.0.0.1:43125', '1234');
  initial.disconnect();
  assert.doesNotMatch([...storage.values()].join(''), /1234/);
  const reopened = createStoredConnection();
  t.after(reopened.disconnect);
  await reopened.connect();
  streams.at(-1)!.onSynced!({ sequence: 0 });
  assert.equal(reopened.getSnapshot().status, 'connected');
  assert.equal(reopened.getSnapshot().credentials?.clientId, 'phone');
  revoked = true;
  await reopened.connect();
  assert.equal(reopened.getSnapshot().status, 'unauthorized');
  t.mock.timers.tick(15000);
  assert.equal(requests, 3);
  assert.equal(pairs, 1);
  reopened.forget();
  assert.equal(createStoredConnection().getSnapshot().credentials, null);
});

for (const status of [401, 503]) {
  test(`resync HTTP ${status}: retire old callbacks and retry only transient failures`, async t => {
    const streams = captureStreams(t);
    let snapshotCalls = 0;
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/runs')) return json({ sequence: 1, recentRuns: [], runningRunIds: [] });
      assert.ok(url.endsWith('/v1/runs/run-a/snapshot'));
      if (++snapshotCalls === 2) return json({ error: 'snapshot unavailable' }, status);
      return json({ sequence: snapshotCalls, runId: 'run-a', running: true, events: [] });
    });
    const connection = new LanConnection({ address: 'http://127.0.0.1:43122', token: 'tok' });
    t.after(connection.disconnect);
    await connection.connect();
    streams[0]!.onSynced!({ sequence: 1 });
    await connection.selectSession('run-a');
    const stale = streams[1]!;
    stale.onResyncRequired!({ sequence: 2, runId: 'run-a' });
    await setImmediate();
    assert.equal(stale.signal.aborted, true);
    stale.onSynced!({ sequence: 2 });
    stale.onResyncRequired!({ sequence: 3, runId: 'run-a' });
    assert.equal(connection.getSnapshot().status, status === 401 ? 'unauthorized' : 'reconnecting');
    assert.equal(connection.getSnapshot().canSend, false);
    assert.equal(connection.getSnapshot().error, 'snapshot unavailable');
    t.mock.timers.tick(15000);
    await setImmediate();
    assert.equal(snapshotCalls, status === 401 ? 2 : 3);
    if (status === 503) {
      assert.equal(streams.length, 3);
      streams[2]!.onSynced!({ sequence: 3 });
      assert.equal(connection.getSnapshot().canSend, true);
    }
  });
}

test('standby settings follow the phone selection and ignore stale PC metadata and RPC results', async t => {
  const streams = captureStreams(t);
  const a = 'ws_aaaaaaaaaaaaaaaa';
  const b = 'ws_bbbbbbbbbbbbbbbb';
  const calls: unknown[] = [];
  const layers = { global: { enabled: true, thresholdPercent: 85, maxRequests: 0 }, project: { enabled: false } };
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  t.mock.method(globalThis, 'fetch', async () => json({
    sequence: 1, activeWorkspaceKey: a, limits: { maxSteps: 2 },
    workspaces: [{ workspaceKey: a, name: 'A' }, { workspaceKey: b, name: 'B' }],
  }));
  t.mock.method(LanTransport.prototype, 'rpc', async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === 'updateCompactConfig') return layers;
    await pending;
    return { maxSteps: 99 };
  });
  const connection = new LanConnection({ address: 'http://127.0.0.1:43122', token: 'tok' });
  t.after(connection.disconnect);
  await connection.connect();
  const stream = streams[0]!;
  stream.onSynced!({ sequence: 1 });
  const late = connection.getLimitsConfig();
  connection.enterStandby(b);
  assert.deepEqual(connection.getSnapshot().limits, {});
  stream.onFrame({ type: 'models_updated', workspaceKey: b, models: {}, limits: { maxSteps: 8 } }, 2);
  stream.onFrame({ type: 'models_updated', workspaceKey: a, models: {}, limits: { maxSteps: 3 } }, 3);
  await connection.refreshSessions();
  finish();
  await assert.rejects(late, { code: 'WORKSPACE_CHANGED' });
  assert.equal(connection.getSnapshot().activeWorkspaceName, 'B');
  assert.equal(connection.getSnapshot().limits.maxSteps, 8);
  assert.deepEqual(await connection.updateCompactConfig('project', layers.project), layers);
  assert.deepEqual(calls, [
    { method: 'getLimitsConfig', params: { workspaceKey: a } },
    { method: 'updateCompactConfig', params: { workspaceKey: b, scope: 'project', value: layers.project } },
  ]);
});

test('standby resync accepts a restarted server cursor and backs off repeated gaps until synced', async t => {
  const streams = captureStreams(t);
  t.mock.method(globalThis, 'fetch', async () => json({ sequence: streams.length ? 0 : 99, recentRuns: [] }));
  const connection = new LanConnection({ address: 'http://127.0.0.1:43122', token: 'tok' });
  t.after(connection.disconnect);
  await connection.connect();
  assert.equal(streams[0]!.since, 99);
  streams[0]!.onResyncRequired!({ sequence: 0 });
  await setImmediate();
  assert.equal(streams[1]!.since, 0);
  streams[1]!.onResyncRequired!({ sequence: 0 });
  await setImmediate();
  assert.equal(streams.length, 2);
  assert.equal(streams[1]!.signal.aborted, true);
  t.mock.timers.tick(15000);
  await setImmediate();
  assert.equal(streams.length, 3);
  streams[2]!.onSynced!({ sequence: 0 });
  assert.equal(connection.getSnapshot().status, 'connected');
});

test('failed session switch restores the previous subscription before re-enabling control', async t => {
  const streams = captureStreams(t);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/v1/runs')) return json({ sequence: 1, recentRuns: [] });
    if (url.endsWith('/run-b/snapshot')) return json({ error: 'run deleted' }, 404);
    return json({ sequence: 1, runId: 'run-a', running: true, events: [] });
  });
  const connection = new LanConnection({ address: 'http://127.0.0.1:43122', token: 'tok' });
  t.after(connection.disconnect);
  await connection.connect();
  streams[0]!.onSynced!({ sequence: 1 });
  await connection.selectSession('run-a');
  streams[1]!.onSynced!({ sequence: 1 });
  await assert.rejects(connection.selectSession('run-b'), /run deleted/);
  assert.equal(connection.getSnapshot().status, 'reconnecting');
  assert.equal(connection.getSnapshot().canControl, false);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(streams[2]!.runId, 'run-a');
  assert.equal(connection.getSnapshot().canControl, false);
  streams[2]!.onSynced!({ sequence: 1 });
  assert.equal(connection.getSnapshot().canControl, true);
});

test('replay skips events already in the active snapshot, keeping ephemeral and unsequenced events', async t => {
  const streams = captureStreams(t);
  const message = (content: string, seq?: number) => ({
    type: 'mailbox.send', minionId: 'root', seq, data: { from: 'root', to: 'user', content },
  });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/v1/runs')) return json({ sequence: 1, recentRuns: [] });
    if (url.endsWith('/run-b/snapshot')) return json({ sequence: 8, runId: 'run-b', events: [] });
    return json({ sequence: 2, runId: 'run-a', lastSeq: 5, events: [message('first', 4), message('second', 5)] });
  });
  const connection = new LanConnection({ address: 'http://127.0.0.1:43122', token: 'tok' });
  t.after(connection.disconnect);
  await connection.connect();
  streams[0]!.onSynced!({ sequence: 1 });
  await connection.selectSession('run-a');
  const stream = streams[1]!;
  assert.equal(stream.since, 2);
  stream.onFrame({ type: 'event', runId: 'run-a', event: message('first', 4) }, 3);
  const transient = { ...message('temporary', 4), ephemeral: true };
  stream.onFrame({ type: 'events_batch', runId: 'run-a', events: [
    message('first', 4), message('second', 5), transient, message('legacy'), message('live', 6),
  ] }, 4);
  assert.deepEqual(connection.getSnapshot().view.items.map(i => i.text), ['first', 'second', 'temporary', 'legacy', 'live']);
  await connection.selectSession('run-b');
  streams[2]!.onFrame({ type: 'event', runId: 'run-b', event: message('other', 1) }, 9);
  assert.deepEqual(connection.getSnapshot().view.items.map(i => i.text), ['other']);
});

test('chat history uses the session ledger cursor, ignores stale pages and preserves the live stream', async t => {
  const streams = captureStreams(t);
  const workspaceKey = 'ws_aaaaaaaaaaaaaaaa';
  const runId = 'run-a';
  const sessionKey = `${workspaceKey}__${runId}`;
  const target = { runId, workspaceKey, sessionKey };
  const message = (seq: number) => ({
    type: 'mailbox.send', runId, minionId: 'root', seq, data: { from: 'root', to: 'user', content: `message ${seq}` },
  });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/v1/runs')) return json({ sequence: 1, recentRuns: [] });
    if (url.endsWith('/run-b/snapshot')) return json({ sequence: 8, runId: 'run-b', events: [] });
    return json({ sequence: 2, ...target, lastSeq: 60, events: [message(50), message(60)] });
  });
  const requests: Record<string, unknown>[] = [];
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  t.mock.method(LanTransport.prototype, 'rpc', async (method: string, params: Record<string, unknown>) => {
    assert.equal(method, 'getRunHistory');
    requests.push(params);
    if (requests.length === 1) return { ...target, sessionKey: 'other', events: [message(40)], hasMore: true };
    if (requests.length === 2) return { ...target, events: [message(51)], hasMore: true };
    if (params.beforeSeq === 50) return { ...target, events: [message(30), message(40)], hasMore: true };
    await pending;
    return { ...target, events: [message(1)], hasMore: false };
  });
  const connection = new LanConnection({ address: 'http://127.0.0.1:43122', token: 'tok' });
  t.after(connection.disconnect);
  await connection.connect();
  streams[0]!.onSynced!({ sequence: 1 });
  await connection.selectSession(sessionKey);
  const stream = streams[1]!;
  stream.onSynced!({ sequence: 2 });
  await assert.rejects(connection.loadOlderChat(), { code: 'SESSION_CHANGED' });
  await assert.rejects(connection.loadOlderChat(), { code: 'PROTOCOL' });
  const view = connection.getSnapshot().view;
  const liveSeq = view.seq;
  const load = connection.loadOlderChat();
  stream.onFrame({ type: 'event', ...target, event: message(61) }, 3);
  assert.equal(await load, true);
  assert.deepEqual(requests, Array(3).fill({ ...target, beforeSeq: 50 }));
  assert.deepEqual(view.items.map(i => i.sourceSeq), [30, 40, 50, 60, 61]);
  assert.equal(view.seq, liveSeq + 1);
  assert.equal(view.items[0]!.seq, -2);
  assert.equal(streams.length, 2);
  const late = connection.loadOlderChat();
  assert.deepEqual(requests[3], { ...target, beforeSeq: 30 });
  await connection.selectSession('run-b');
  finish();
  assert.equal(await late, false);
  assert.equal(view.items.length, 5);
  assert.equal(connection.getSnapshot().view.items.length, 0);
  assert.equal(await connection.loadOlderChat(), false);
});

test('disconnect cancels the pending retry and resets the reconnect backoff', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return json({ error: 'unavailable' }, 503);
  });
  const connection = new LanConnection({ address: 'http://127.0.0.1:43122', token: 'tok' });
  t.after(connection.disconnect);
  await connection.connect();
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(calls, 2);
  connection.disconnect();
  t.mock.timers.tick(15000);
  await setImmediate();
  assert.equal(calls, 2);
  await connection.connect();
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(calls, 4);
});
