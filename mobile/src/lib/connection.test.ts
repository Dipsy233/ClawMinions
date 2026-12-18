import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LanConnection } from './connection';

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
