import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';

const READ = new Set([
  'ping',
  'listRecentRuns',
  'getRunSnapshot',
  'listGitChangedFiles',
  'getFileDiff',
  'readWorkspaceFile',
  'listModelProfiles',
  'getModelProfileRaw',
  'getLimitsConfig',
  'getCompactConfig',
  'getResourceStatus',
  'fetchRemoteModels',
  'checkForUpdates',
]);
const WRITE = new Set(['switchSessionToRun', 'replyQuestion', 'continueRun', 'sendFromUser', 'stop', 'stopMinion', 'retryMinion', 'compactMinion', 'startNewSession', 'startGoal']);
const GLOBAL_WRITE = new Set([
  'switchModelProfile',
  'saveModelProfile',
  'deleteModelProfile',
  'updateLimitsConfig',
  'updateCompactConfig',
  'toggleResource',
  'reloadResources',
  'deleteRun',
]);
const ORIGINS = ['http://localhost', 'https://localhost', 'capacitor://localhost', 'http://localhost:5174', 'http://127.0.0.1:5174'];
const fail = (code, message, status = 400) => Object.assign(new Error(message), { code, status });
const equal = (a, b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// Credentials and raw secrets are never part of the mobile protocol.
// Profile/model/resource metadata structures are allowed after server-side redaction/projection.
const PRIVATE_FIELD = /(?:(?:^|[_-])api.?key$|(?:model|provider|client|secret|private|user|auth)[_-]?api.?key|authorization|password|secret|(?:^|[_-])token$|(?:auth|access|refresh|bearer|session|id|api|secret|private|csrf|oauth)[_-]?token|credential|private.?key|headers|^env$|environment|raw.?config|global.?models.?dir|project.?models.?dir|plugin.?commands)/i;
export function sanitize(value) {
  if (Array.isArray(value)) return value.map(sanitize);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !PRIVATE_FIELD.test(key))
    .map(([key, child]) => [key, sanitize(child)]));
}
const stateLabel = (value, max = 64) => typeof value === 'string' && value.length > 0 && value.length <= max && /^[a-zA-Z0-9][a-zA-Z0-9 _.-]*$/.test(value) ? value : null;
const displayName = (value, max = 64) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\x00-\x1f\x7f<>]/.test(trimmed)) return null;
  return trimmed;
};
const runStatuses = new Set(['running', 'idle', 'waiting', 'queued', 'pending', 'starting', 'asking', 'blocked', 'interrupted', 'stopped', 'completed', 'complete', 'failed', 'error']);
const safeRunStatus = value => { const status = stateLabel(value, 48)?.toLowerCase(); return status && runStatuses.has(status) ? status : null; };
export function sanitizeSessionSnapshot(frame) {
  if (!frame || frame.type !== 'session_snapshot' || !Array.isArray(frame.members)) return null;
  const members = frame.members.slice(0, 128).flatMap(member => {
    if (!member || typeof member !== 'object' || Array.isArray(member)) return [];
    const id = stateLabel(member.id);
    if (!id) return [];
    return [{ id, name: displayName(member.name) ?? id, status: safeRunStatus(member.status) }];
  });
  return { type: 'session_snapshot', runId: frame.runId === '' ? '' : (stateLabel(frame.runId, 128) ?? ''), status: safeRunStatus(frame.status), members };
}
export function sanitizeFrame(frame) {
  if (!frame || !['ready', 'models_updated', 'runs_updated', 'run_deleted', 'event', 'events', 'events_batch', 'session_snapshot', 'session_reset', 'background_runs', 'bridge_error'].includes(frame.type)) return null;
  if (frame.type === 'session_snapshot') return sanitizeSessionSnapshot(frame);
  return sanitize(frame);
}
const PRIVATE_ARTIFACT_PART_RE = /^(?:node_modules|\.claw|\.clawminions|models|credentials?|secrets?)$/i;
const PRIVATE_ARTIFACT_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]*\.(?:pem|key|p12|pfx|keystore|jks)|[^/]*(?:credential|secret)[^/]*|id_(?:rsa|ed25519|ecdsa))$/i;

export async function validateArtifactPath(workspace, path) {
  if (typeof path !== 'string' || !path || path.length > 1024 || /[\x00-\x1f]/.test(path) || isAbsolute(path) || /^[a-z]:/i.test(path)) throw fail('FORBIDDEN_PATH', 'Artifact path must be workspace-relative', 403);
  const normalized = path.replaceAll('\\', '/');
  const parts = normalized.split('/');
  if (parts.some(p => !p || p === '..' || p.startsWith('.') || PRIVATE_ARTIFACT_PART_RE.test(p)) || PRIVATE_ARTIFACT_FILE_RE.test(normalized)) throw fail('FORBIDDEN_PATH', 'Private files are not available on mobile', 403);
  const root = await realpath(workspace);
  const full = await realpath(resolve(root, path));
  const rel = relative(root, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw fail('FORBIDDEN_PATH', 'Artifact escapes workspace', 403);
  const info = await stat(full);
  if (!info.isFile() || info.size > 1024 * 1024) throw fail('FORBIDDEN_PATH', 'Artifact must be a file of at most 1 MiB', 403);
  return path;
}

const RUN_ID_RE = /^[a-zA-Z0-9._-]+$/;
const GLOBAL_STREAM_TYPES = new Set(['runs_updated', 'models_updated', 'background_runs', 'run_deleted']);
const SESSION_STREAM_TYPES = new Set(['event', 'events', 'events_batch', 'session_snapshot']);
const extractFrameRunId = (frame, explicitRunId) => {
  if (typeof explicitRunId === 'string' && explicitRunId.trim()) return explicitRunId.trim();
  if (!frame || typeof frame !== 'object') return null;
  if (typeof frame.runId === 'string' && frame.runId.trim()) return frame.runId.trim();
  if (typeof frame.event?.runId === 'string' && frame.event.runId.trim()) return frame.event.runId.trim();
  if (Array.isArray(frame.events)) {
    for (const ev of frame.events) {
      if (typeof ev?.runId === 'string' && ev.runId.trim()) return ev.runId.trim();
    }
  }
  return null;
};
const shouldDeliverToStream = (sub, entry) => {
  if (sub.legacy) {
    return entry.frame.type !== 'runs_updated' && entry.frame.type !== 'run_deleted';
  }
  const type = entry.frame.type;
  if (type === 'session_reset' || type === 'ready') return false;
  if (type === 'bridge_error') {
    if (entry.runId) return Boolean(sub.runId && sub.runId === entry.runId);
    return true;
  }
  if (GLOBAL_STREAM_TYPES.has(type)) return true;
  if (SESSION_STREAM_TYPES.has(type)) {
    return Boolean(sub.runId && entry.runId && sub.runId === entry.runId);
  }
  return false;
};
/** Independent transport. All runtime access is injected by the existing desktop bridge. */
export function createLanServer({ getSnapshot, getSessionId, dispatch, getRunsMeta, getRunSnapshot, workspace, allowedOrigins = ORIGINS, tokenTtlMs = 8 * 60 * 60 * 1000, pairingTtlMs = 5 * 60 * 1000, replayLimit = 1000, maxClients = 8 } = {}) {
  if (![getSnapshot, getSessionId, dispatch].every(fn => typeof fn === 'function')) throw new TypeError('getSnapshot, getSessionId and dispatch are required');
  let server, address, pairing, sequence = 0, queue = Promise.resolve();
  const clients = new Map(), streams = new Map(), ring = [], rates = new Map();
  const snapshot = () => ({ sequence, frames: getSnapshot().map(sanitizeFrame).filter(Boolean) });
  const writeEvent = (res, event, data, id) => {
    if (res.destroyed) return;
    if (res.writableLength > 2 * 1024 * 1024) return res.destroy();
    res.write(`${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const revoke = clientId => {
    for (const [token, client] of clients) if (!clientId || client.id === clientId) {
      clients.delete(token);
      for (const [res, sub] of streams) if (sub.clientId === client.id) { res.end(); streams.delete(res); }
    }
  };
  const rotatePairing = () => {
    pairing = { code: String(randomInt(0, 10000)).padStart(4, '0'), expiresAt: Date.now() + pairingTtlMs };
    return { ...pairing };
  };
  const status = () => ({ enabled: !!server?.listening, host: address?.address, port: address?.port, addresses: address ? Object.values(networkInterfaces()).flat().filter(n => n && n.family === 'IPv4' && !n.internal).map(n => `http://${n.address}:${address.port}`) : [], pairing: pairing && { ...pairing }, clients: [...clients.values()].map(({ id, name, expiresAt }) => ({ id, name, expiresAt })) });
  const isEphemeralFrame = frame => (
    frame?.type === 'event'
    && (frame.event?.ephemeral === true || frame.event?.type === 'model.delta')
  );
  const publish = (frame, targetRunId) => {
    const safe = sanitizeFrame(frame);
    if (!safe || !server?.listening) return;
    const frameRunId = extractFrameRunId(safe, targetRunId);
    for (const client of clients.values()) if (client.expiresAt <= Date.now()) revoke(client.id);
    if (isEphemeralFrame(safe)) {
      const entry = { sequence, frame: safe, ...(frameRunId ? { runId: frameRunId } : {}) };
      const wire = { sequence, frame: entry.frame };
      for (const [res, sub] of streams.entries()) {
        if (shouldDeliverToStream(sub, entry)) writeEvent(res, 'frame', wire);
      }
      return;
    }
    const entry = { sequence: ++sequence, frame: safe, ...(frameRunId ? { runId: frameRunId } : {}) };
    ring.push(entry); if (ring.length > replayLimit) ring.shift();
    const wire = { sequence: entry.sequence, frame: entry.frame };
    for (const [res, sub] of streams.entries()) {
      if (shouldDeliverToStream(sub, entry)) writeEvent(res, 'frame', wire, entry.sequence);
    }
  };
  const json = (res, statusCode, data) => { res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
  const body = async req => {
    let size = 0; const chunks = [];
    for await (const chunk of req) { size += chunk.length; if (size > 64 * 1024) throw fail('TOO_LARGE', 'Request exceeds 64 KiB', 413); chunks.push(chunk); }
    try { const value = JSON.parse(Buffer.concat(chunks).toString()); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(); return value; } catch { throw fail('INVALID_JSON', 'Expected JSON object'); }
  };
  const consume = (key, limit) => {
    const now = Date.now();
    if (rates.size > 2048) for (const [k, v] of rates) if (now - v.since > 60000) rates.delete(k);
    const item = rates.get(key);
    if (!item || now - item.since > 60000) return rates.set(key, { since: now, count: 1 });
    if (++item.count > limit) throw fail('RATE_LIMIT', 'Too many requests; try again in a minute', 429);
  };
  const handler = async (req, res) => {
    let id;
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const origin = req.headers.origin;
      if (origin && !allowedOrigins.includes(origin)) throw fail('ORIGIN_DENIED', 'Origin is not allowed', 403);
      if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Last-Event-ID', 'Access-Control-Max-Age': '600' }); return res.end();
      }
      const url = new URL(req.url, 'http://localhost');
      consume(`ip:${req.socket.remoteAddress}`, 240);
      if (req.method === 'POST' && url.pathname === '/v1/pair') {
        consume('pair:global', 30);
        consume(`pair:${req.socket.remoteAddress}`, 10);
        const data = await body(req);
        if (!pairing || pairing.expiresAt <= Date.now() || !equal(data.code, pairing.code)) throw fail('PAIRING_DENIED', 'Invalid or expired pairing code', 401);
        if (clients.size >= maxClients) throw fail('CLIENT_LIMIT', 'Revoke a device before pairing another', 409);
        const token = randomBytes(32).toString('base64url');
        const client = { id: randomBytes(12).toString('hex'), name: String(data.clientName || 'Android').slice(0, 80), expiresAt: Date.now() + tokenTtlMs, requests: new Map() };
        clients.set(token, client);
        return json(res, 200, { token, clientId: client.id, expiresAt: client.expiresAt });
      }
      const auth = req.headers.authorization || '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const client = clients.get(token);
      if (!client || client.expiresAt <= Date.now()) { if (client) revoke(client.id); throw fail('UNAUTHORIZED', 'Pair this device again', 401); }
      consume(`client:${client.id}`, 180);
      if (req.method === 'GET' && url.pathname === '/v1/snapshot') return json(res, 200, snapshot());
      if (req.method === 'GET' && url.pathname === '/v1/runs') {
        if (typeof getRunsMeta !== 'function') throw fail('NOT_FOUND', 'Runs endpoint unavailable', 404);
        const meta = sanitize(await getRunsMeta());
        return json(res, 200, { sequence, ...meta });
      }
      const runSnapshotMatch = req.method === 'GET' ? url.pathname.match(/^\/v1\/runs\/([a-zA-Z0-9._-]+)\/snapshot$/) : null;
      if (runSnapshotMatch) {
        if (typeof getRunSnapshot !== 'function') throw fail('NOT_FOUND', 'Run snapshot endpoint unavailable', 404);
        const targetRunId = runSnapshotMatch[1];
        if (!targetRunId || targetRunId === '.' || targetRunId === '..') throw fail('INVALID_RUN', 'Invalid run id');
        const snap = await getRunSnapshot(targetRunId);
        return json(res, 200, { sequence, ...sanitize(snap) });
      }
      if (req.method === 'GET' && url.pathname === '/v1/stream') {
        if ([...streams.values()].filter(v => v.clientId === client.id).length >= 4) throw fail('STREAM_LIMIT', 'Too many event streams', 429);
        const rawRunId = url.searchParams.get('runId');
        const requestedRunId = rawRunId ? rawRunId.trim() : null;
        if (requestedRunId !== null && (!RUN_ID_RE.test(requestedRunId) || requestedRunId === '.' || requestedRunId === '..')) {
          throw fail('INVALID_RUN', 'Invalid run id');
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        const sub = { clientId: client.id, runId: requestedRunId, legacy: false };
        streams.set(res, sub);
        const raw = req.headers['last-event-id'] ?? url.searchParams.get('since');
        const cursor = raw === null || raw === undefined ? NaN : Number(raw);
        const oldestSequence = ring[0]?.sequence ?? (sequence + 1);
        const hasCursor = Number.isSafeInteger(cursor) && cursor > 0;
        const cursorExpired = hasCursor && (cursor < oldestSequence - 1 || cursor > sequence);
        if (cursorExpired) {
          writeEvent(res, 'resync_required', { sequence, runId: requestedRunId });
        } else {
          if (Number.isSafeInteger(cursor) && cursor >= oldestSequence - 1 && cursor <= sequence) {
            for (const entry of ring) {
              if (entry.sequence > cursor && shouldDeliverToStream(sub, entry)) {
                writeEvent(res, 'frame', { sequence: entry.sequence, frame: entry.frame }, entry.sequence);
              }
            }
          }
          writeEvent(res, 'synced', { sequence, runId: requestedRunId });
        }
        res.write(': connected\n\n');
        const heartbeat = setInterval(() => { if (client.expiresAt <= Date.now()) revoke(client.id); else res.write(': heartbeat\n\n'); }, 15000);
        heartbeat.unref(); res.on('close', () => { clearInterval(heartbeat); streams.delete(res); }); return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/events') {
        if ([...streams.values()].filter(v => v.clientId === client.id).length >= 4) throw fail('STREAM_LIMIT', 'Too many event streams', 429);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        const sub = { clientId: client.id, runId: '*', legacy: true };
        streams.set(res, sub);
        const raw = req.headers['last-event-id'] ?? url.searchParams.get('since');
        const cursor = raw === null || raw === undefined ? NaN : Number(raw);
        if (!Number.isSafeInteger(cursor) || cursor < (ring[0]?.sequence ?? sequence + 1) - 1 || cursor > sequence) writeEvent(res, 'snapshot', snapshot(), sequence);
        else for (const entry of ring) {
          if (entry.sequence > cursor && shouldDeliverToStream(sub, entry)) {
            writeEvent(res, 'frame', { sequence: entry.sequence, frame: entry.frame }, entry.sequence);
          }
        }
        writeEvent(res, 'synced', { sequence });
        res.write(': connected\n\n');
        const heartbeat = setInterval(() => { if (client.expiresAt <= Date.now()) revoke(client.id); else res.write(': heartbeat\n\n'); }, 15000);
        heartbeat.unref(); res.on('close', () => { clearInterval(heartbeat); streams.delete(res); }); return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/rpc') {
        const data = await body(req); id = data.id;
        if (typeof id !== 'string' || !id || id.length > 128) throw fail('INVALID_ID', 'A string request id is required');
        if (!READ.has(data.method) && !WRITE.has(data.method) && !GLOBAL_WRITE.has(data.method)) throw fail('METHOD_DENIED', 'Method is not available on mobile', 403);
        const params = data.params ?? {};
        if (!params || typeof params !== 'object' || Array.isArray(params)) throw fail('INVALID_PARAMS', 'params must be an object');
        const fingerprint = JSON.stringify([data.method, params, data.expectedRunId]);
        const cached = client.requests.get(id);
        if (cached) { if (cached.fingerprint !== fingerprint) throw fail('ID_CONFLICT', 'Request id was already used', 409); const reply = await cached.promise; return json(res, reply.status, reply.body); }
        const execute = async () => {
          try {
            if (!clients.has(token) || client.expiresAt <= Date.now()) throw fail('UNAUTHORIZED', 'Pair this device again', 401);
            const hasStatelessRunId = typeof params.runId === 'string' && params.runId.trim().length > 0;
            const statelessWrite = (hasStatelessRunId && data.expectedRunId === undefined)
              || (data.method === 'startGoal' && data.expectedRunId === undefined);
            if (hasStatelessRunId && (!RUN_ID_RE.test(params.runId.trim()) || params.runId.trim() === '.' || params.runId.trim() === '..')) {
              throw fail('INVALID_RUN', 'Invalid run id');
            }
            if (WRITE.has(data.method) && !statelessWrite && data.expectedRunId !== getSessionId()) {
              throw fail('SESSION_CHANGED', 'The PC session changed; refresh before sending', 409);
            }
            if (data.method === 'getRunSnapshot' && (typeof params.runId !== 'string' || !RUN_ID_RE.test(params.runId) || params.runId === '.' || params.runId === '..')) {
              throw fail('INVALID_RUN', 'Select an explicit run id from this workspace');
            }
            if (data.method === 'switchSessionToRun' && (typeof params.runIdOrDir !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(params.runIdOrDir) || params.runIdOrDir === 'latest' || params.runIdOrDir === '.' || params.runIdOrDir === '..')) throw fail('INVALID_RUN', 'Select an explicit run id from this workspace');
            if (data.method === 'deleteRun' && (typeof params.runId !== 'string' || !RUN_ID_RE.test(params.runId) || params.runId === '.' || params.runId === '..')) throw fail('INVALID_RUN', 'Select an explicit run id from this workspace');
            if (['getFileDiff', 'readWorkspaceFile'].includes(data.method)) {
              const root = typeof workspace === 'function' ? workspace() : workspace;
              if (!root) throw fail('ARTIFACT_UNAVAILABLE', 'Workspace artifacts unavailable', 403);
              await validateArtifactPath(root, params.path);
            }
            const result = sanitize(await dispatch(data.method, params, { clientId: client.id, expectedRunId: data.expectedRunId }));
            return { status: 200, body: { id, result } };
          } catch (error) { return { status: error.status || 400, body: { id, error: { code: error.code || 'RPC_ERROR', message: error.code ? error.message : 'PC could not complete this request' } } }; }
        };
        if (client.requests.size >= 2048) throw fail('REQUEST_LIMIT', 'Pair this device again to continue', 429);
        const promise = queue.then(execute); queue = promise.then(() => {}, () => {});
        client.requests.set(id, { fingerprint, promise });
        const reply = await promise; return json(res, reply.status, reply.body);
      }
      throw fail('NOT_FOUND', 'Unknown endpoint', 404);
    } catch (error) { if (!res.headersSent) json(res, error.status || 400, { ...(id ? { id } : {}), error: { code: error.code || 'BAD_REQUEST', message: error.code ? error.message : 'Invalid request' } }); else res.end(); }
  };
  const start = async ({ host = '0.0.0.0', port = 0 } = {}) => {
    if (server?.listening) return status();
    sequence = 0; ring.length = 0; rates.clear(); rotatePairing();
    server = createServer(handler); server.requestTimeout = 15000; server.headersTimeout = 10000;
    await new Promise((resolveStart, reject) => { server.once('error', reject); server.listen(port, host, resolveStart); });
    address = server.address(); return status();
  };
  const stop = async () => {
    pairing = undefined; revoke(); ring.length = 0; rates.clear();
    const current = server; server = undefined; address = undefined;
    if (current) await new Promise(resolveStop => { current.close(resolveStop); current.closeAllConnections(); });
  };
  return { start, stop, status, publish, rotatePairing, revoke };
}
