import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import { test } from 'node:test';
import { LanError, LanTransport, loadCredentials, normalizeAddress, pairDevice, saveCredentials } from './transport';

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
