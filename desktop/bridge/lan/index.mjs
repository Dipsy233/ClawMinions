import { createServer } from 'node:http';
import { serveMobileWeb } from './mobile-web.mjs';
import { networkInterfaces, homedir } from 'node:os';
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { readFileSync, mkdir, writeFile } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join } from 'node:path';
import {
  MAX_ATTACHMENT_IMAGE_BYTES,
  readWorkspaceAttachmentBytes,
  stageWorkspaceAttachmentBytes,
} from '../attachments.mjs';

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
const listLanInterfaces = () => Object.entries(networkInterfaces()).flatMap(([name, entries]) => (entries ?? [])
  .filter(entry => entry && entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.'))
  .map(entry => ({ name, address: entry.address })));
const DEFAULT_LAN_PORT = 43125;
// Bind one stable listener; 0.0.0.0 keeps mobile reachability without creating one server per NIC.
const defaultLanHost = () => '0.0.0.0';
const defaultLanConfigPath = () => join(homedir(), '.clawminions', 'desktop-lan.json');
const readLanConfig = (path) => {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (!value || typeof value !== 'object' || !Array.isArray(value.endpoints)) return { enabled: false, endpoints: [], configured: true };
    return { enabled: value.enabled === true, endpoints: value.endpoints, configured: true };
  } catch { return { enabled: false, endpoints: [], configured: false }; }
};
const writeLanConfig = async (path, value) => {
  try {
    await mkdir(resolve(path, '..'), { recursive: true });
    await writeFile(path, JSON.stringify(value) + '\n', 'utf8');
  } catch { /* a missing preference must not break LAN access */ }
};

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
  const wsKey = typeof frame.workspaceKey === 'string' && WORKSPACE_KEY_RE.test(frame.workspaceKey.trim())
    ? frame.workspaceKey.trim()
    : null;
  const sk = typeof frame.sessionKey === 'string' && SESSION_KEY_RE.test(frame.sessionKey.trim())
    ? frame.sessionKey.trim()
    : null;
  return {
    type: 'session_snapshot',
    runId: frame.runId === '' ? '' : (stateLabel(frame.runId, 128) ?? ''),
    ...(wsKey ? { workspaceKey: wsKey } : {}),
    ...(sk ? { sessionKey: sk } : {}),
    status: safeRunStatus(frame.status),
    members,
  };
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
const WORKSPACE_KEY_RE = /^ws_[0-9a-f]{16}$/;
const SESSION_KEY_RE = /^(ws_[0-9a-f]{16})__([a-zA-Z0-9._-]+)$/;
const FORBIDDEN_WORKSPACE_KEYS = new Set(['workspace', 'workspaces', 'runDir', 'outputPath', 'directory']);
const GLOBAL_STREAM_TYPES = new Set(['runs_updated', 'models_updated', 'background_runs', 'run_deleted']);
const SESSION_STREAM_TYPES = new Set(['event', 'events', 'events_batch', 'session_snapshot']);
const parseSessionKey = (value) => {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(SESSION_KEY_RE);
  if (!m || m[2] === '.' || m[2] === '..') return null;
  return { workspaceKey: m[1], runId: m[2] };
};
const extractFrameIdentity = (frame, targetRef) => {
  let runId = null;
  let sessionKey = null;
  let workspaceKey = null;
  if (typeof targetRef === 'string' && targetRef.trim()) {
    const parsed = parseSessionKey(targetRef);
    if (parsed) {
      sessionKey = targetRef.trim();
      workspaceKey = parsed.workspaceKey;
      runId = parsed.runId;
    } else {
      runId = targetRef.trim();
    }
  } else if (targetRef && typeof targetRef === 'object') {
    if (typeof targetRef.sessionKey === 'string' && parseSessionKey(targetRef.sessionKey)) {
      sessionKey = targetRef.sessionKey.trim();
      const parsed = parseSessionKey(sessionKey);
      workspaceKey = parsed.workspaceKey;
      runId = parsed.runId;
    }
    if (!workspaceKey && typeof targetRef.workspaceKey === 'string' && WORKSPACE_KEY_RE.test(targetRef.workspaceKey.trim())) {
      workspaceKey = targetRef.workspaceKey.trim();
    }
    if (!runId && typeof targetRef.runId === 'string' && targetRef.runId.trim()) {
      runId = targetRef.runId.trim();
    }
  }
  if (frame && typeof frame === 'object') {
    if (!sessionKey && typeof frame.sessionKey === 'string' && parseSessionKey(frame.sessionKey)) {
      sessionKey = frame.sessionKey.trim();
      const parsed = parseSessionKey(sessionKey);
      if (!workspaceKey) workspaceKey = parsed.workspaceKey;
      if (!runId) runId = parsed.runId;
    }
    if (!workspaceKey && typeof frame.workspaceKey === 'string' && WORKSPACE_KEY_RE.test(frame.workspaceKey.trim())) {
      workspaceKey = frame.workspaceKey.trim();
    }
    if (!runId) {
      if (typeof frame.runId === 'string' && frame.runId.trim()) runId = frame.runId.trim();
      else if (typeof frame.event?.runId === 'string' && frame.event.runId.trim()) runId = frame.event.runId.trim();
      else if (Array.isArray(frame.events)) {
        for (const ev of frame.events) {
          if (typeof ev?.runId === 'string' && ev.runId.trim()) { runId = ev.runId.trim(); break; }
        }
      }
    }
  }
  if (!sessionKey && workspaceKey && runId && RUN_ID_RE.test(runId) && runId !== '.' && runId !== '..') {
    sessionKey = `${workspaceKey}__${runId}`;
  }
  return { runId, sessionKey, workspaceKey };
};
const shouldDeliverToStream = (sub, entry) => {
  if (sub.legacy) {
    return entry.frame.type !== 'runs_updated' && entry.frame.type !== 'run_deleted';
  }
  const type = entry.frame.type;
  if (type === 'session_reset' || type === 'ready') return false;
  if (type === 'bridge_error') {
    if (entry.sessionKey) {
      if (sub.sessionKey) return sub.sessionKey === entry.sessionKey;
      if (sub.runId) {
        if (sub.workspaceKey && entry.workspaceKey) return sub.workspaceKey === entry.workspaceKey && sub.runId === entry.runId;
        return sub.runId === entry.runId;
      }
      return false;
    }
    if (entry.runId) return Boolean(sub.runId && sub.runId === entry.runId);
    return true;
  }
  if (GLOBAL_STREAM_TYPES.has(type)) return true;
  if (SESSION_STREAM_TYPES.has(type)) {
    if (sub.sessionKey) {
      return Boolean(entry.sessionKey && entry.sessionKey === sub.sessionKey);
    }
    if (sub.runId) {
      if (sub.workspaceKey && entry.workspaceKey) {
        return entry.workspaceKey === sub.workspaceKey && entry.runId === sub.runId;
      }
      return Boolean(entry.runId && entry.runId === sub.runId);
    }
    return false;
  }
  return false;
};
/** Independent transport. All runtime access is injected by the existing desktop bridge. */
export function createLanServer({ getSnapshot, getSessionId, dispatch, getRunsMeta, getRunSnapshot, workspace, resolveWorkspace, mobileWebRoot, allowedOrigins = ORIGINS, tokenTtlMs = 8 * 60 * 60 * 1000, pairingTtlMs = 5 * 60 * 1000, replayLimit = 1000, maxClients = 8, configPath = defaultLanConfigPath() } = {}) {
  if (![getSnapshot, getSessionId, dispatch].every(fn => typeof fn === 'function')) throw new TypeError('getSnapshot, getSessionId and dispatch are required');
  let servers = [], address, pairing, endpoints = [], configurations = [], sequence = 0, queue = Promise.resolve();
  let persisted = readLanConfig(configPath);
  configurations = persisted.endpoints.map((endpoint, index) => ({
    id: `endpoint-${index + 1}`,
    host: typeof endpoint?.host === 'string' && endpoint.host.trim() ? endpoint.host.trim() : defaultLanHost(),
    requestedPort: Number.isInteger(endpoint?.port) && endpoint.port > 0 ? endpoint.port : DEFAULT_LAN_PORT,
    port: Number.isInteger(endpoint?.port) && endpoint.port > 0 ? endpoint.port : DEFAULT_LAN_PORT,
    ...(typeof endpoint?.pairingCode === 'string' ? { configuredPairingCode: endpoint.pairingCode } : {}),
  }));
  const clients = new Map(), streams = new Map(), ring = [], rates = new Map();
  const persist = (enabled) => writeLanConfig(configPath, {
    enabled,
    endpoints: (endpoints.length ? endpoints : configurations).map(endpoint => ({
      host: endpoint.host,
      port: endpoint.requestedPort || endpoint.port || DEFAULT_LAN_PORT,
    })),
  });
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
  const createPairing = (code) => ({ code: /^\d{4}$/.test(String(code ?? '')) ? String(code) : String(randomInt(0, 10000)).padStart(4, '0'), expiresAt: Date.now() + pairingTtlMs });
  const endpointAddresses = endpoint => {
    const hosts = endpoint.host === '0.0.0.0' || endpoint.host === '::'
      ? listLanInterfaces().map(item => item.address)
      : [endpoint.host];
    return [...new Set(hosts)].map(host => `http://${host}:${endpoint.port}`);
  };
  const rotatePairing = (endpointId) => {
    const targets = endpointId ? endpoints.filter(endpoint => endpoint.id === endpointId) : endpoints;
    if (targets.length) {
      for (const endpoint of targets) {
        endpoint.pairing = createPairing();
        endpoint.configuredPairingCode = undefined;
      }
      pairing = endpoints[0]?.pairing;
      return { ...targets[0].pairing };
    }
    pairing = createPairing();
    return { ...pairing };
  };
  const status = () => {
    const active = servers.some(item => item.listening);
    const endpointStatus = (endpoints.length ? endpoints : configurations).map(endpoint => ({
      id: endpoint.id,
      host: endpoint.host,
      port: endpoint.port || endpoint.requestedPort || 0,
      addresses: active && endpoint.port ? endpointAddresses(endpoint) : [],
      ...(endpoint.configuredPairingCode ? { configuredPairingCode: endpoint.configuredPairingCode } : {}),
      ...(endpoint.pairing ? { pairing: { ...endpoint.pairing } } : {}),
    }));
    const addresses = [...new Set(endpointStatus.flatMap(endpoint => endpoint.addresses))];
    return {
      // `enabled` reports the live listener. Startup restores the persisted
      // preference before the bridge advertises ready, so this is race-free.
      enabled: active,
      host: address?.address,
      port: address?.port,
      addresses,
      interfaces: listLanInterfaces(),
      endpoints: endpointStatus,
      pairing: endpoints[0]?.pairing ? { ...endpoints[0].pairing } : (pairing && active ? { ...pairing } : undefined),
      clients: [...clients.values()].map(({ id, name, expiresAt }) => ({ id, name, expiresAt })),
    };
  };
  const isEphemeralFrame = frame => (
    frame?.type === 'event'
    && (frame.event?.ephemeral === true || frame.event?.type === 'model.delta')
  );
  const publish = (frame, targetRef) => {
    const safe = sanitizeFrame(frame);
    if (!safe || !servers.some(item => item.listening)) return;
    const identity = extractFrameIdentity(safe, targetRef);
    for (const client of clients.values()) if (client.expiresAt <= Date.now()) revoke(client.id);
    if (isEphemeralFrame(safe)) {
      const entry = {
        sequence,
        frame: safe,
        ...(identity.runId ? { runId: identity.runId } : {}),
        ...(identity.sessionKey ? { sessionKey: identity.sessionKey } : {}),
        ...(identity.workspaceKey ? { workspaceKey: identity.workspaceKey } : {}),
      };
      const wire = { sequence, frame: entry.frame };
      for (const [res, sub] of streams.entries()) {
        if (shouldDeliverToStream(sub, entry)) writeEvent(res, 'frame', wire);
      }
      return;
    }
    const entry = {
      sequence: ++sequence,
      frame: safe,
      ...(identity.runId ? { runId: identity.runId } : {}),
      ...(identity.sessionKey ? { sessionKey: identity.sessionKey } : {}),
      ...(identity.workspaceKey ? { workspaceKey: identity.workspaceKey } : {}),
    };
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
  const rawImageBody = async req => {
    let size = 0; const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_ATTACHMENT_IMAGE_BYTES) throw fail('IMAGE_TOO_LARGE', 'Image exceeds 8 MiB limit', 413);
      chunks.push(chunk);
    }
    if (size === 0) throw fail('EMPTY_IMAGE', 'Image body must not be empty', 400);
    return Buffer.concat(chunks);
  };
  const resolveLanWorkspaceRoot = async (url, reqHeaders = {}) => {
    const rawSk = url.searchParams.get('sessionKey') || reqHeaders['x-attachment-session'] || '';
    const rawWsKey = url.searchParams.get('workspaceKey') || url.searchParams.get('workspace') || reqHeaders['x-attachment-workspace-key'] || reqHeaders['x-attachment-workspace'] || '';
    const sessionKey = typeof rawSk === 'string' && rawSk.trim() ? rawSk.trim() : undefined;
    const workspaceKey = typeof rawWsKey === 'string' && rawWsKey.trim() ? rawWsKey.trim() : undefined;
    if (sessionKey && !parseSessionKey(sessionKey)) throw fail('INVALID_SESSION', 'Invalid sessionKey');
    if (workspaceKey && !WORKSPACE_KEY_RE.test(workspaceKey)) throw fail('INVALID_WORKSPACE', 'Invalid workspaceKey');
    const root = typeof resolveWorkspace === 'function'
      ? await resolveWorkspace({ sessionKey, workspaceKey })
      : (typeof workspace === 'function' ? workspace() : workspace);
    if (!root) throw fail('WORKSPACE_UNAVAILABLE', 'Workspace unavailable', 404);
    return root;
  };
  const consume = (key, limit) => {
    const now = Date.now();
    if (rates.size > 2048) for (const [k, v] of rates) if (now - v.since > 60000) rates.delete(k);
    const item = rates.get(key);
    if (!item || now - item.since > 60000) return rates.set(key, { since: now, count: 1 });
    if (++item.count > limit) throw fail('RATE_LIMIT', 'Too many requests; try again in a minute', 429);
  };
  const handler = async (req, res, endpoint = endpoints[0]) => {
    let id;
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const origin = req.headers.origin;
      const sameEndpointOrigin = origin && endpoint && endpointAddresses(endpoint).includes(origin);
      if (origin && !allowedOrigins.includes(origin) && !sameEndpointOrigin) throw fail('ORIGIN_DENIED', 'Origin is not allowed', 403);
      if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Last-Event-ID, If-None-Match, X-Attachment-Name, X-Attachment-Workspace, X-Attachment-Workspace-Key, X-Attachment-Session', 'Access-Control-Max-Age': '600' }); return res.end();
      }
      const url = new URL(req.url, 'http://localhost');
      consume(`ip:${req.socket.remoteAddress}`, 240);
      if (await serveMobileWeb(req, res, url.pathname, mobileWebRoot)) return;
      if (req.method === 'POST' && url.pathname === '/v1/pair') {
        consume('pair:global', 30);
        consume(`pair:${req.socket.remoteAddress}`, 10);
        const data = await body(req);
        const activePairing = endpoint?.pairing ?? pairing;
        if (!activePairing || activePairing.expiresAt <= Date.now() || !equal(data.code, activePairing.code)) throw fail('PAIRING_DENIED', 'Invalid or expired pairing code', 401);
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
      if (req.method === 'POST' && url.pathname === '/v1/attachments') {
        consume(`upload:${client.id}`, 60);
        const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (contentType && !['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/octet-stream'].includes(contentType)) {
          throw fail('UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be image/png, image/jpeg, image/gif, or image/webp', 415);
        }
        const root = await resolveLanWorkspaceRoot(url, req.headers);
        const rawBytes = await rawImageBody(req);
        const rawHeaderName = req.headers['x-attachment-name'];
        let decodedName = url.searchParams.get('name') || '';
        if (!decodedName && typeof rawHeaderName === 'string' && rawHeaderName.trim()) {
          try { decodedName = decodeURIComponent(rawHeaderName.trim()); } catch { decodedName = rawHeaderName.trim(); }
        }
        const caption = url.searchParams.get('caption') || undefined;
        const attachment = await stageWorkspaceAttachmentBytes(root, rawBytes, {
          ...(decodedName ? { name: decodedName } : {}),
          ...(caption ? { caption } : {}),
        });
        return json(res, 200, { attachment: sanitize(attachment) });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/v1/attachments/')) {
        let targetId;
        try {
          targetId = decodeURIComponent(url.pathname.slice('/v1/attachments/'.length));
        } catch {
          throw fail('INVALID_ATTACHMENT', 'Invalid attachment identifier', 400);
        }
        if (!targetId || targetId === '.' || targetId === '..') {
          throw fail('INVALID_ATTACHMENT', 'Invalid attachment identifier', 400);
        }
        const root = await resolveLanWorkspaceRoot(url, req.headers);
        const loaded = await readWorkspaceAttachmentBytes(root, targetId);
        if (!loaded) throw fail('ATTACHMENT_NOT_FOUND', 'Attachment not found', 404);
        const etag = `"${loaded.sha256}"`;
        const inm = req.headers['if-none-match'];
        if (typeof inm === 'string' && inm.split(',').map((s) => s.trim()).some((tag) => tag === etag || tag === `W/${etag}` || tag === '*')) {
          res.writeHead(304, {
            ETag: etag,
            'Cache-Control': 'private, max-age=31536000, immutable',
          });
          return res.end();
        }
        res.writeHead(200, {
          'Content-Type': loaded.mime,
          'Content-Length': String(loaded.bytes.length),
          ETag: etag,
          'Cache-Control': 'private, max-age=31536000, immutable',
        });
        return res.end(loaded.bytes);
      }
      if (req.method === 'GET' && url.pathname === '/v1/snapshot') return json(res, 200, snapshot());
      if (req.method === 'GET' && url.pathname === '/v1/runs') {
        if (typeof getRunsMeta !== 'function') throw fail('NOT_FOUND', 'Runs endpoint unavailable', 404);
        const rawWsKey = url.searchParams.get('workspaceKey');
        const requestedWsKey = rawWsKey ? rawWsKey.trim() : undefined;
        if (requestedWsKey !== undefined && !WORKSPACE_KEY_RE.test(requestedWsKey)) {
          throw fail('INVALID_WORKSPACE', 'Invalid workspaceKey');
        }
        const meta = sanitize(await getRunsMeta({ workspaceKey: requestedWsKey }));
        return json(res, 200, { sequence, ...meta });
      }
      const runSnapshotMatch = req.method === 'GET' ? url.pathname.match(/^\/v1\/runs\/([a-zA-Z0-9._-]+)\/snapshot$/) : null;
      if (runSnapshotMatch) {
        if (typeof getRunSnapshot !== 'function') throw fail('NOT_FOUND', 'Run snapshot endpoint unavailable', 404);
        const targetId = runSnapshotMatch[1];
        if (!targetId || targetId === '.' || targetId === '..') throw fail('INVALID_RUN', 'Invalid run id');
        const rawWsKey = url.searchParams.get('workspaceKey');
        const requestedWsKey = rawWsKey ? rawWsKey.trim() : undefined;
        if (requestedWsKey !== undefined && !WORKSPACE_KEY_RE.test(requestedWsKey)) {
          throw fail('INVALID_WORKSPACE', 'Invalid workspaceKey');
        }
        const snap = await getRunSnapshot(targetId, { workspaceKey: requestedWsKey });
        return json(res, 200, { sequence, ...sanitize(snap) });
      }
      if (req.method === 'GET' && url.pathname === '/v1/stream') {
        if ([...streams.values()].filter(v => v.clientId === client.id).length >= 4) throw fail('STREAM_LIMIT', 'Too many event streams', 429);
        const rawSessionKey = url.searchParams.get('sessionKey');
        const rawRunId = url.searchParams.get('runId');
        const rawWsKey = url.searchParams.get('workspaceKey');
        let requestedSessionKey = rawSessionKey ? rawSessionKey.trim() : null;
        let requestedRunId = rawRunId ? rawRunId.trim() : null;
        let requestedWsKey = rawWsKey ? rawWsKey.trim() : null;
        if (requestedSessionKey !== null) {
          const parsed = parseSessionKey(requestedSessionKey);
          if (!parsed) throw fail('INVALID_SESSION', 'Invalid sessionKey');
          if (requestedWsKey && requestedWsKey !== parsed.workspaceKey) throw fail('INVALID_SESSION', 'sessionKey does not match workspaceKey');
          if (requestedRunId && requestedRunId !== parsed.runId) throw fail('INVALID_SESSION', 'sessionKey does not match runId');
          requestedWsKey = parsed.workspaceKey;
          requestedRunId = parsed.runId;
        } else {
          if (requestedWsKey !== null && !WORKSPACE_KEY_RE.test(requestedWsKey)) {
            throw fail('INVALID_WORKSPACE', 'Invalid workspaceKey');
          }
          if (requestedRunId !== null) {
            const parsedFromRunId = parseSessionKey(requestedRunId);
            if (parsedFromRunId) {
              requestedSessionKey = requestedRunId;
              requestedWsKey = parsedFromRunId.workspaceKey;
              requestedRunId = parsedFromRunId.runId;
            } else if (!RUN_ID_RE.test(requestedRunId) || requestedRunId === '.' || requestedRunId === '..') {
              throw fail('INVALID_RUN', 'Invalid run id');
            } else if (requestedWsKey) {
              requestedSessionKey = `${requestedWsKey}__${requestedRunId}`;
            }
          }
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        const sub = {
          clientId: client.id,
          runId: requestedRunId,
          sessionKey: requestedSessionKey,
          workspaceKey: requestedWsKey,
          legacy: false,
        };
        streams.set(res, sub);
        const raw = req.headers['last-event-id'] ?? url.searchParams.get('since');
        const cursor = raw === null || raw === undefined ? NaN : Number(raw);
        const oldestSequence = ring[0]?.sequence ?? (sequence + 1);
        const hasCursor = Number.isSafeInteger(cursor) && cursor > 0;
        const cursorExpired = hasCursor && (cursor < oldestSequence - 1 || cursor > sequence);
        const syncPayload = {
          sequence,
          runId: requestedRunId,
          ...(requestedSessionKey ? { sessionKey: requestedSessionKey } : {}),
        };
        if (cursorExpired) {
          writeEvent(res, 'resync_required', syncPayload);
        } else {
          if (Number.isSafeInteger(cursor) && cursor >= oldestSequence - 1 && cursor <= sequence) {
            for (const entry of ring) {
              if (entry.sequence > cursor && shouldDeliverToStream(sub, entry)) {
                writeEvent(res, 'frame', { sequence: entry.sequence, frame: entry.frame }, entry.sequence);
              }
            }
          }
          writeEvent(res, 'synced', syncPayload);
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
            if (Object.keys(params).some((key) => FORBIDDEN_WORKSPACE_KEYS.has(key))) {
              throw fail('FORBIDDEN_PARAM', 'Workspace overrides are forbidden', 400);
            }
            const hasSessionKey = typeof params.sessionKey === 'string' && params.sessionKey.trim().length > 0;
            const hasWorkspaceKey = typeof params.workspaceKey === 'string' && params.workspaceKey.trim().length > 0;
            const hasRunId = typeof params.runId === 'string' && params.runId.trim().length > 0;
            if (hasSessionKey && !parseSessionKey(params.sessionKey)) {
              throw fail('INVALID_SESSION', 'Invalid sessionKey');
            }
            if (hasWorkspaceKey && !WORKSPACE_KEY_RE.test(params.workspaceKey.trim())) {
              throw fail('INVALID_WORKSPACE', 'Invalid workspaceKey');
            }
            if (hasRunId && (!RUN_ID_RE.test(params.runId.trim()) || params.runId.trim() === '.' || params.runId.trim() === '..')) {
              throw fail('INVALID_RUN', 'Invalid run id');
            }
            const hasStatelessTarget = hasSessionKey || hasRunId;
            const statelessWrite = (hasStatelessTarget && data.expectedRunId === undefined)
              || (data.method === 'startGoal' && data.expectedRunId === undefined);
            if (WRITE.has(data.method) && !statelessWrite && data.expectedRunId !== getSessionId()) {
              throw fail('SESSION_CHANGED', 'The PC session changed; refresh before sending', 409);
            }
            if (data.method === 'getRunSnapshot') {
              const validTarget = hasSessionKey || (hasRunId && RUN_ID_RE.test(params.runId.trim()));
              if (!validTarget) throw fail('INVALID_RUN', 'Select an explicit run id from this workspace');
            }
            if (data.method === 'switchSessionToRun') {
              const validRunIdOrDir = typeof params.runIdOrDir === 'string' && RUN_ID_RE.test(params.runIdOrDir) && params.runIdOrDir !== 'latest' && params.runIdOrDir !== '.' && params.runIdOrDir !== '..';
              if (!validRunIdOrDir && !hasSessionKey) throw fail('INVALID_RUN', 'Select an explicit run id from this workspace');
            }
            if (data.method === 'deleteRun') {
              const validTarget = hasSessionKey || (hasRunId && RUN_ID_RE.test(params.runId.trim()));
              if (!validTarget) throw fail('INVALID_RUN', 'Select an explicit run id from this workspace');
            }
            if (['getFileDiff', 'readWorkspaceFile'].includes(data.method)) {
              const root = typeof resolveWorkspace === 'function'
                ? await resolveWorkspace(params)
                : (typeof workspace === 'function' ? workspace() : workspace);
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
  const start = async ({ host, port, pairingCode, endpoints: requestedEndpoints } = {}) => {
    if (servers.some(item => item.listening)) return status();
    const rawEndpoints = Array.isArray(requestedEndpoints) && requestedEndpoints.length
      ? requestedEndpoints
      : (host !== undefined || port !== undefined || pairingCode !== undefined
        ? [{ host: host || defaultLanHost(), port: port === undefined ? (host !== undefined ? 0 : DEFAULT_LAN_PORT) : port, pairingCode }]
        : (configurations.length ? configurations : [{ host: defaultLanHost(), port: DEFAULT_LAN_PORT, pairingCode }]));
    const normalized = rawEndpoints.map((input, index) => {
      const selectedHost = typeof input?.host === 'string' && input.host.trim() ? input.host.trim() : defaultLanHost();
      const selectedPort = input?.port === undefined || input?.port === '' ? DEFAULT_LAN_PORT : Number(input.port);
      if (!Number.isInteger(selectedPort) || selectedPort < 0 || selectedPort > 65535) throw fail('INVALID_PORT', 'Port must be between 0 and 65535');
      const selectedCode = input?.pairingCode === undefined || input?.pairingCode === '' ? undefined : String(input.pairingCode).trim();
      if (selectedCode !== undefined && !/^\d{4}$/.test(selectedCode)) throw fail('INVALID_PAIRING_CODE', 'Pairing code must be four digits');
      return { id: `endpoint-${index + 1}`, host: selectedHost, requestedPort: selectedPort, port: selectedPort, configuredPairingCode: selectedCode, pairing: createPairing(selectedCode) };
    });
    sequence = 0; ring.length = 0; rates.clear();
    const opened = [];
    try {
      for (const endpoint of normalized) {
        const current = createServer((req, res) => handler(req, res, endpoint));
        current.requestTimeout = 15000;
        current.headersTimeout = 10000;
        let serverForEndpoint = current;
        await new Promise((resolveStart, reject) => {
          current.once('error', (error) => {
            // Preserve the configured port as the preference; only an occupied,
            // explicitly configured port gets an ephemeral fallback.
            if (error?.code !== 'EADDRINUSE' || endpoint.requestedPort === 0) return reject(error);
            current.close(() => {
              const fallback = createServer((req, res) => handler(req, res, endpoint));
              fallback.requestTimeout = 15000;
              fallback.headersTimeout = 10000;
              fallback.once('error', reject);
              fallback.listen(0, endpoint.host, () => {
                serverForEndpoint = fallback;
                endpoint.port = fallback.address().port;
                resolveStart();
              });
            });
          });
          current.listen(endpoint.requestedPort, endpoint.host, () => {
            endpoint.port = current.address().port;
            resolveStart();
          });
        });
        opened.push(serverForEndpoint);
      }
      configurations = normalized.map(endpoint => ({ id: endpoint.id, host: endpoint.host, requestedPort: endpoint.requestedPort, port: endpoint.requestedPort, configuredPairingCode: endpoint.configuredPairingCode }));
      endpoints = normalized;
      servers = opened;
      address = servers[0]?.address();
      pairing = endpoints[0]?.pairing;
      persisted = { enabled: true, endpoints: configurations };
      void persist(true);
      return status();
    } catch (error) {
      await Promise.all(opened.map(current => new Promise(resolveStop => current.close(resolveStop))));
      throw error;
    }
  };
  const stop = async () => {
    pairing = undefined;
    revoke();
    ring.length = 0;
    rates.clear();
    persisted = { ...persisted, enabled: false };
    void persist(false);
    const current = servers;
    servers = [];
    endpoints = [];
    address = undefined;
    await Promise.all(current.map(item => new Promise(resolveStop => { item.close(resolveStop); item.closeAllConnections(); })));
  };
  const restore = async () => {
    persisted = readLanConfig(configPath);
    if (servers.some(item => item.listening)) return status();
    // Preserve the historical first-run behavior, while an explicit stop remains
    // disabled on subsequent launches through the persisted preference.
    if (!persisted.enabled && persisted.configured) return status();
    return start({ endpoints: persisted.endpoints.length ? persisted.endpoints : [{ host: defaultLanHost(), port: DEFAULT_LAN_PORT }] });
  };
  return { start, stop, status, publish, rotatePairing, revoke, restore };
}
