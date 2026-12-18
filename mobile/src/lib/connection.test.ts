import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LanConnection } from './connection';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const runtime = (runId: string) => ({ type: 'session_snapshot', runId, status: 'stopped', members: [{ id: 'root', name: 'Coordinator', status: 'completed' }] });
test('controller gates initial replay, refreshes mutable revisions and recovers SESSION_CHANGED without resending', async () => {
  const original = globalThis.fetch;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let snapshots = 0, sends = 0;
  let run = 'run-a';
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    if (url.endsWith('/snapshot')) { snapshots++; return json({ sequence: 0, frames: [runtime(run)] }); }
    if (url.endsWith('/events')) return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; options?.signal?.addEventListener('abort', () => { try { controller.error(Error('aborted')); } catch {} }); } }), { headers: { 'Content-Type': 'text/event-stream' } });
    const body = JSON.parse(String(options?.body));
    if (body.method === 'listRecentRuns') return json({ id: body.id, result: [{ runId: 'run-history', goal: 'History', status: 'stopped', updatedAt: '' }] });
    sends++; run = 'run-b';
    return json({ id: body.id, error: { code: 'SESSION_CHANGED', message: 'Session changed' } }, 409);
  };
  const connection = new LanConnection({ address: 'http://pc', token: 'paired' });
  const emit = (event: string, data: unknown) => stream!.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  try {
    await connection.connect(); await tick();
    assert.equal(connection.getSnapshot().canSend, false);
    await assert.rejects(connection.send('blocked'));
    emit('synced', { sequence: 0 }); await tick();
    assert.equal(connection.getSnapshot().canSend, true);
    assert.equal(connection.getSnapshot().recentRuns[0]?.runId, 'run-history');
    const previousRevision = connection.getSnapshot().revision;
    emit('frame', { sequence: 1, frame: { type: 'models_updated', models: {} } }); await tick();
    assert.ok(connection.getSnapshot().revision > previousRevision);
    emit('frame', { sequence: 2, frame: { type: 'session_reset', runDir: '' } }); await tick();
    emit('frame', { sequence: 3, frame: runtime('replayed-b') }); await tick();
    assert.equal(connection.getSnapshot().canSend, false, 'replay cannot unlock a restoring session');
    emit('frame', { sequence: 4, frame: { type: 'ready', payload: { runDir: 'C:\\runs\\authority-b', projectName: 'PC', models: {} } } }); await tick();
    assert.equal(connection.getSnapshot().view.runId, 'authority-b');
    assert.equal(connection.getSnapshot().recentRuns[0]?.runId, 'run-history', 'ready preserves fetched history');
    assert.equal(connection.getSnapshot().canSend, true);
    await assert.rejects(connection.send('once')); await tick();
    assert.equal(sends, 1); assert.equal(snapshots, 2);
    assert.equal(connection.getSnapshot().view.runId, 'run-b');
    assert.equal(connection.getSnapshot().canSend, false);
    emit('synced', { sequence: 0 }); await tick();
    assert.equal(connection.getSnapshot().canSend, true);
  } finally { connection.disconnect(); globalThis.fetch = original; }
});
test('first session creation is allowed only after replay sync and sends empty run CAS', async () => {
  const original = globalThis.fetch;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const mutations: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    if (url.endsWith('/snapshot')) return json({ sequence: 0, frames: [] });
    if (url.endsWith('/events')) return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      stream = controller;
      options?.signal?.addEventListener('abort', () => { try { controller.error(Error('aborted')); } catch {} });
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
    const request = JSON.parse(String(options?.body)) as Record<string, unknown>;
    mutations.push(request);
    return json({ id: request.id, result: { ok: true } });
  };
  const connection = new LanConnection({ address: 'http://pc', token: 'paired' });
  try {
    await connection.connect(); await tick();
    await assert.rejects(connection.startNewSession('too early'));
    assert.equal(mutations.length, 0, 'creation must wait for replay sync');
    stream!.enqueue(new TextEncoder().encode('event: synced\ndata:{"sequence":0}\n\n')); await tick(); await tick();
    assert.equal(connection.getSnapshot().status, 'connected');
    assert.ok(!connection.getSnapshot().view.runId);
    assert.equal(connection.getSnapshot().canControl, true, 'standby synced state unlocks session control');
    assert.equal(connection.getSnapshot().canSend, true, 'blank session allows sending first goal');
    await connection.send('  first message goal  ');
    await connection.startNewSession('  first task  ');
    await connection.startGoal('  second task  ');
    assert.deepEqual(mutations.filter(request => request.method === 'startNewSession' || request.method === 'startGoal').map(request => ({ method: request.method, params: request.params, expectedRunId: request.expectedRunId })), [
      { method: 'startGoal', params: { goal: 'first message goal' }, expectedRunId: '' },
      { method: 'startNewSession', params: { goal: 'first task' }, expectedRunId: '' },
      { method: 'startGoal', params: { goal: 'second task' }, expectedRunId: '' },
    ]);
  } finally { connection.disconnect(); globalThis.fetch = original; }
});
test('a late switch completion cannot reconnect after explicit disconnect', async () => {
  const original = globalThis.fetch;
  let snapshots = 0, resolveRpc: ((response: Response) => void) | undefined;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  globalThis.fetch = async (input, options) => {
    if (String(input).endsWith('/snapshot')) { snapshots++; return json({ sequence: 0, frames: [runtime('run-a')] }); }
    if (String(input).endsWith('/events')) return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; options?.signal?.addEventListener('abort', () => controller.error(Error('aborted'))); } }));
    const { id, method } = JSON.parse(String(options?.body));
    if (method === 'listRecentRuns') return json({ id, result: [] });
    return new Promise<Response>(resolve => { resolveRpc = () => resolve(json({ id, result: { ok: true } })); });
  };
  const connection = new LanConnection({ address: 'http://pc', token: 'paired' });
  try {
    await connection.connect(); await tick(); stream!.enqueue(new TextEncoder().encode('event: synced\ndata: {"sequence":0}\n\n')); await tick();
    const switching = connection.selectSession('run-b');
    await tick(); connection.disconnect(); resolveRpc!(json({})); await switching; await tick();
    assert.equal(connection.getSnapshot().status, 'disconnected'); assert.equal(snapshots, 1);
  } finally { connection.disconnect(); globalThis.fetch = original; }
});
test('standby PC allows selecting historical sessions with empty runId CAS', async () => {
  const original = globalThis.fetch;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let switchedTo = '';
  const calls: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    if (url.endsWith('/snapshot')) {
      return json({
        sequence: 0,
        frames: switchedTo
          ? [runtime(switchedTo)]
          : [{ type: 'session_snapshot', runId: '', status: null, members: [] }],
      });
    }
    if (url.endsWith('/events')) {
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        stream = controller;
        options?.signal?.addEventListener('abort', () => { try { controller.error(Error('aborted')); } catch {} });
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    const body = JSON.parse(String(options?.body)) as Record<string, unknown>;
    calls.push(body);
    if (body.method === 'listRecentRuns') return json({ id: body.id, result: [{ runId: 'run-hist', goal: 'Old', status: 'completed', updatedAt: '' }] });
    if (body.method === 'switchSessionToRun') {
      switchedTo = String((body.params as Record<string, unknown>).runIdOrDir);
      return json({ id: body.id, result: { ok: true } });
    }
    return json({ id: body.id, result: { ok: true } });
  };
  const connection = new LanConnection({ address: 'http://pc', token: 'paired' });
  try {
    await connection.connect(); await tick();
    stream!.enqueue(new TextEncoder().encode('event: synced\ndata: {"sequence":0}\n\n')); await tick();
    assert.ok(!connection.getSnapshot().view.runId);
    assert.equal(connection.getSnapshot().canControl, true);
    await connection.selectSession('run-hist');
    assert.equal(connection.getSnapshot().view.runId, 'run-hist');
    const sw = calls.find(c => c.method === 'switchSessionToRun');
    assert.equal(sw?.expectedRunId, '');
  } finally { connection.disconnect(); globalThis.fetch = original; }
});
test('post-sync recent runs fetch retries once on transient failure and records runsError if retry fails', async () => {
  const original = globalThis.fetch;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let listCalls = 0;
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    if (url.endsWith('/snapshot')) return json({ sequence: 0, frames: [runtime('run-a')] });
    if (url.endsWith('/events')) return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; options?.signal?.addEventListener('abort', () => { try { controller.error(Error('aborted')); } catch {} }); } }), { headers: { 'Content-Type': 'text/event-stream' } });
    const body = JSON.parse(String(options?.body)) as Record<string, unknown>;
    if (body.method === 'listRecentRuns') {
      listCalls++;
      if (listCalls === 1) return json({ id: body.id, error: { code: 'RPC_ERROR', message: 'busy once' } }, 500);
      return json({ id: body.id, result: [{ runId: 'run-recovered', goal: 'Recovered', status: 'completed', updatedAt: '' }] });
    }
    return json({ id: body.id, result: { ok: true } });
  };
  const connection = new LanConnection({ address: 'http://pc', token: 'paired' });
  try {
    await connection.connect(); await tick();
    stream!.enqueue(new TextEncoder().encode('event: synced\ndata: {"sequence":0}\n\n'));
    await new Promise(resolve => setTimeout(resolve, 950));
    assert.equal(listCalls, 2);
    assert.equal(connection.getSnapshot().runsError, null);
    assert.equal(connection.getSnapshot().recentRuns[0]?.runId, 'run-recovered');
  } finally { connection.disconnect(); globalThis.fetch = original; }
});
