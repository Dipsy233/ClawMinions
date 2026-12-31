import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import { test } from 'node:test';
import {
  LanError,
  LanTransport,
  fetchRunSnapshot,
  fetchRunsMeta,
  loadCredentials,
  normalizeAddress,
  openRunStream,
  pairDevice,
  parsePairingQueryParams,
  saveCredentials,
} from './transport';

test('parsePairingQueryParams auto-populates origin and 4-digit pairing code from QR scan URL', () => {
  assert.deepEqual(
    parsePairingQueryParams('?pair=8421', 'http://192.168.1.55:4318', ''),
    { address: '192.168.1.55:4318', code: '8421', fromQr: true },
  );
  assert.deepEqual(
    parsePairingQueryParams('?pair=9012&host=http://10.0.0.8:4318/', 'https://app.local', '127.0.0.1:4318'),
    { address: '10.0.0.8:4318', code: '9012', fromQr: true },
  );
  assert.deepEqual(
    parsePairingQueryParams('', 'http://192.168.1.55:4318', 'http://192.168.1.20:4318'),
    { address: '192.168.1.20:4318', code: '', fromQr: false },
  );
});

async function fixture(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing socket');
  return { address: `http://127.0.0.1:${address.port}`, close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
test('addresses and credential clear reject credentials, paths, query and unsupported schemes', () => {
  assert.equal(normalizeAddress(' 192.168.1.4:3210/ '), 'http://192.168.1.4:3210');
  assert.equal(normalizeAddress('[::1]:3210'), 'http://[::1]:3210');
  for (const address of ['ftp://pc', 'http://u:p@pc', 'http://pc/file', 'http://pc/?token=a', 'http://pc/#a', '']) assert.throws(() => normalizeAddress(address));
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) || null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  saveCredentials({ address: 'http://pc:3210', token: 'paired' }, storage);
  assert.equal(loadCredentials(storage)?.token, 'paired'); saveCredentials(null, storage); assert.equal(loadCredentials(storage), null);
});
test('real HTTP pairing, Bearer snapshot, request identity and session conflicts', async () => {
  const received: unknown[] = [];
  const server = await fixture(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    let text = ''; for await (const part of req) text += part;
    if (req.url === '/v1/pair') { assert.equal(JSON.parse(text).code, '1234'); res.end(JSON.stringify({ token: 'paired', clientId: 'phone' })); return; }
    assert.equal(req.headers.authorization, 'Bearer paired');
    if (req.url === '/v1/snapshot') { res.end(JSON.stringify({ sequence: 1, frames: [] })); return; }
    const body = JSON.parse(text); received.push(body);
    if (body.expectedRunId === 'stale') { res.statusCode = 409; res.end(JSON.stringify({ id: body.id, error: { code: 'SESSION_CHANGED', message: 'refresh' } })); }
    else res.end(JSON.stringify({ id: body.id, result: { ok: true } }));
  });
  try {
    const credentials = await pairDevice(server.address, ' 1234 ');
    const client = new LanTransport(credentials);
    assert.equal((await client.snapshot()).sequence, 1);
    assert.deepEqual(await client.rpc('sendFromUser', { content: 'hello' }, 'run'), { ok: true });
    await assert.rejects(client.rpc('sendFromUser', { content: 'hello' }, 'stale'), (error: unknown) => error instanceof LanError && error.code === 'SESSION_CHANGED');
    assert.equal(received.length, 2);
  } finally { await server.close(); }
});
test('SSE fragmented CRLF applies replay before sync and abort cleans reader', async () => {
  const server = await fixture((req, res) => {
    assert.equal(req.headers['last-event-id'], '7');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: frame\r\ndata: {"sequence":8,"frame":{"type":"session_reset"}}\r');
    setTimeout(() => { res.write('\n\r\nevent: synced\ndata: {"sequence":8}\n\n'); }, 5);
  });
  try {
    const controller = new AbortController(); const order: string[] = [];
    const client = new LanTransport({ address: server.address, token: 'paired' });
    await assert.rejects(client.stream(7, controller.signal, event => { order.push('frame'); assert.equal(event.sequence, 8); }, sequence => { order.push('synced'); assert.equal(sequence, 8); controller.abort(); }));
    assert.deepEqual(order, ['frame', 'synced']);
  } finally { await server.close(); }
});
test('malformed synced markers cannot complete replay', async () => {
  const server = await fixture((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end('event: synced\ndata: {"sequence":"8"}\n\n'); });
  try {
    const client = new LanTransport({ address: server.address, token: 'paired' });
    await assert.rejects(client.stream(8, new AbortController().signal, () => {}), (error: unknown) => error instanceof LanError && error.code === 'PROTOCOL');
  } finally { await server.close(); }
});
test('mutation timeouts never automatically retry and are marked uncertain', async () => {
  let calls = 0;
  const server = await fixture((_req, _res) => { calls++; });
  try {
    const client = new LanTransport({ address: server.address, token: 'paired' }, fetch, 30);
    await assert.rejects(client.rpc('sendFromUser', { content: 'hello' }, 'run'), (error: unknown) => error instanceof LanError && error.uncertain);
    assert.equal(calls, 1);
    await assert.rejects(client.stream(0, new AbortController().signal, () => {}));
  } finally { await server.close(); }
});

test('stateless runsMeta, runSnapshot, openRunStream?runId= and stateless rpc omit expectedRunId', async () => {
  const seenUrls: string[] = [];
  let rpcPayload: Record<string, unknown> | undefined;
  const server = await fixture((req, res) => {
    seenUrls.push(req.url || '');
    if (req.url === '/v1/runs') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sequence: 2, projectName: 'Proj', recentRuns: [], runningRunIds: ['r1'] }));
      return;
    }
    if (req.url === '/v1/runs/r1/snapshot') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sequence: 4, runId: 'r1', state: { type: 'session_snapshot', runId: 'r1', status: 'running', members: [] }, events: [] }));
      return;
    }
    if (req.url?.startsWith('/v1/stream')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: synced\ndata: {"sequence":4,"runId":"r1"}\n\n');
      res.write('event: frame\ndata: {"sequence":5,"frame":{"type":"background_runs","runningRunIds":["r1"]}}\n\n');
      res.end();
      return;
    }
    if (req.url === '/v1/rpc') {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        rpcPayload = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: rpcPayload.id, result: { ok: true } }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const meta = await fetchRunsMeta(server.address, 'tok');
    assert.equal(meta.projectName, 'Proj');
    assert.deepEqual(meta.runningRunIds, ['r1']);

    const snap = await fetchRunSnapshot(server.address, 'tok', 'r1');
    assert.equal(snap.runId, 'r1');

    const frames: unknown[] = [];
    let syncedRun: string | null | undefined;
    await assert.rejects(
      openRunStream(server.address, 'tok', {
        runId: 'r1',
        since: 4,
        signal: new AbortController().signal,
        onSynced: info => { syncedRun = info.runId; },
        onFrame: frame => frames.push(frame),
      }),
    );
    assert.equal(syncedRun, 'r1');
    assert.equal(frames.length, 1);
    assert.ok(seenUrls.some(u => u === '/v1/stream?runId=r1&since=4'));

    const client = new LanTransport({ address: server.address, token: 'tok' });
    await client.rpc('sendFromUser', { runId: 'r1', content: 'hi' });
    assert.equal('expectedRunId' in (rpcPayload ?? {}), false);
  } finally {
    await server.close();
  }
});

test('multi-workspace runsMeta?workspaceKey=, runSnapshot(sessionKey), openStream?sessionKey= and sessionKey stateless rpc', async () => {
  const seenUrls: string[] = [];
  let rpcPayload: Record<string, unknown> | undefined;
  const wsKey = 'ws_0123456789abcdef';
  const sessionKey = `${wsKey}__run-shared`;
  const server = await fixture((req, res) => {
    seenUrls.push(req.url || '');
    if (req.url === `/v1/runs?workspaceKey=${wsKey}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        sequence: 10,
        projectName: 'ProjA',
        activeWorkspaceKey: wsKey,
        workspaces: [{ workspaceKey: wsKey, name: 'ProjA', active: true, runCount: 1, runningCount: 1 }],
        recentRuns: [{ runId: 'run-shared', workspaceKey: wsKey, workspaceName: 'ProjA', sessionKey, goal: 'G', status: 'running', updatedAt: '2026-01-01T00:00:00Z' }],
        runningRunIds: ['run-shared'],
        runningSessionKeys: [sessionKey],
      }));
      return;
    }
    if (req.url === `/v1/runs/${encodeURIComponent(sessionKey)}/snapshot`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        sequence: 11,
        runId: 'run-shared',
        workspaceKey: wsKey,
        workspaceName: 'ProjA',
        sessionKey,
        state: { type: 'session_snapshot', runId: 'run-shared', workspaceKey: wsKey, sessionKey, status: 'running', members: [] },
        events: [],
      }));
      return;
    }
    if (req.url?.startsWith('/v1/stream')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: synced\ndata: ${JSON.stringify({ sequence: 11, runId: 'run-shared', sessionKey })}\n\n`);
      res.write(`event: resync_required\ndata: ${JSON.stringify({ sequence: 20, runId: 'run-shared', sessionKey })}\n\n`);
      res.end();
      return;
    }
    if (req.url === '/v1/rpc') {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        rpcPayload = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: rpcPayload.id, result: { ok: true } }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new LanTransport({ address: server.address, token: 'tok' });
    const meta = await client.runsMeta(undefined, wsKey);
    assert.equal(meta.activeWorkspaceKey, wsKey);
    assert.deepEqual(meta.runningSessionKeys, [sessionKey]);

    const snap = await client.runSnapshot(sessionKey);
    assert.equal(snap.sessionKey, sessionKey);
    assert.equal(snap.workspaceKey, wsKey);

    let syncedSessionKey: string | null | undefined;
    let resyncSessionKey: string | null | undefined;
    await assert.rejects(
      client.openStream({
        sessionKey,
        runId: 'run-shared',
        since: 11,
        signal: new AbortController().signal,
        onSynced: info => { syncedSessionKey = info.sessionKey; },
        onResyncRequired: info => { resyncSessionKey = info.sessionKey; },
        onFrame: () => {},
      }),
    );
    assert.equal(syncedSessionKey, sessionKey);
    assert.equal(resyncSessionKey, sessionKey);
    assert.ok(seenUrls.some(u => u === `/v1/stream?sessionKey=${encodeURIComponent(sessionKey)}&since=11`));

    await client.rpc('sendFromUser', { sessionKey, content: 'hi' }, 'stale-run');
    assert.equal('expectedRunId' in (rpcPayload ?? {}), false);
  } finally {
    await server.close();
  }
});

test('uploadAttachment sends raw binary with Bearer auth and fetchAttachmentBlob loads preview via Authorization header without leaking token in URL', async () => {
  const rawImage = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const attId = `${'b'.repeat(64)}.png`;
  const seenRequests: Array<{ url: string; method: string; auth?: string; contentType?: string; bodyLen: number }> = [];

  const server = await fixture((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      seenRequests.push({
        url: req.url || '',
        method: req.method || 'GET',
        auth: req.headers.authorization,
        contentType: req.headers['content-type'],
        bodyLen: body.length,
      });
      if (req.method === 'POST' && req.url?.startsWith('/v1/attachments')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          attachment: {
            id: attId,
            kind: 'staged',
            uri: `attachment://${attId}`,
            mime: 'image/png',
            bytes: body.length,
            sha256: 'b'.repeat(64),
            width: 320,
            height: 240,
            name: 'photo.png',
          },
        }));
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith(`/v1/attachments/${attId}`)) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(Buffer.from(rawImage));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  try {
    const client = new LanTransport({ address: server.address, token: 'secret-bearer-token' });
    const ref = await client.uploadAttachment(rawImage, {
      mime: 'image/png',
      name: 'photo.png',
      workspaceKey: 'ws_1',
    });
    assert.equal(ref.uri, `attachment://${attId}`);
    assert.equal(seenRequests[0]?.method, 'POST');
    assert.equal(seenRequests[0]?.auth, 'Bearer secret-bearer-token');
    assert.equal(seenRequests[0]?.contentType, 'image/png');
    assert.equal(seenRequests[0]?.bodyLen, rawImage.length);
    assert.equal(seenRequests[0]?.url.includes('secret-bearer-token'), false);

    const blob = await client.fetchAttachmentBlob(ref, { workspaceKey: 'ws_1' });
    const path = new URL(seenRequests[1]!.url, server.address);
    assert.equal(path.searchParams.get('workspaceKey'), 'ws_1');
    assert.equal(path.searchParams.get('sha256'), ref.sha256);
    assert.equal(blob.type, 'image/png');
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), rawImage);
    assert.equal(seenRequests[1]?.method, 'GET');
    assert.equal(seenRequests[1]?.auth, 'Bearer secret-bearer-token');
    assert.equal(seenRequests[1]?.url.includes('secret-bearer-token'), false);
    await assert.rejects(client.uploadAttachment(rawImage, { mime: 'text/plain', name: 'report.txt' }), /仅支持上传/);
    await assert.rejects(client.fetchAttachmentBlob({ ...ref, kind: 'workspace', sha256: undefined }), /缺少原附件版本/);
    assert.equal(seenRequests.length, 2);
  } finally {
    await server.close();
  }
});

test('attachment GET scopes workspace paths and staged text to the selected session and version', async () => {
  const requests: URL[] = [];
  const client = new LanTransport({ address: 'http://example.test', token: 'bearer' }, async (input, init) => {
    const url = new URL(String(input));
    requests.push(url);
    assert.equal(init?.cache, 'no-store');
    return url.pathname.endsWith('.txt')
      ? new Response('hello', { headers: { 'Content-Type': 'text/plain' } })
      : new Response('', { status: 404 });
  });
  const scope = { workspaceKey: 'ws_1', sessionKey: 'ws_1:run-1' };
  const sha256 = 'b'.repeat(64);
  const uri = 'notes/final #1.png';
  await assert.rejects(client.fetchAttachmentBlob({
    id: 'png', kind: 'workspace', uri, sha256, mime: 'image/png', bytes: 200,
  }, scope), /404/);
  assert.equal(requests[0]?.pathname, `/v1/attachments/${encodeURIComponent(uri)}`);
  const id = `${sha256}.txt`;
  const blob = await client.fetchAttachmentBlob({
    id, kind: 'staged', uri: `attachment://${id}`, mime: 'text/plain', bytes: 5, sha256, name: 'notes.md',
  }, scope);
  assert.equal(await blob.text(), 'hello');
  assert.equal(requests[1]?.pathname, `/v1/attachments/${id}`);
  for (const req of requests) assert.deepEqual(Object.fromEntries(req.searchParams), { ...scope, sha256 });
});
