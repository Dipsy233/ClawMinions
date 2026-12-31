import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  MAX_ATTACHMENT_IMAGE_BYTES, parseAttachmentUri, readWorkspaceAttachmentBytes,
  sanitizeAttachmentRefs, stageWorkspaceAttachmentBytes,
} from './attachments.mjs';

/** Local-only binary media plane. NDJSON carries scoped, expiring tickets, never attachment bytes. */
export function createDesktopMediaServer() {
  const tickets = new Map();
  let origin;
  let starting;
  const allowedOrigin = value => !value || ['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost', 'http://localhost:1420', 'http://127.0.0.1:1420'].includes(value);
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!allowedOrigin(req.headers.origin)) { res.writeHead(403).end(); return; }
    if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const ticket = tickets.get(token);
    if (!ticket || ticket.expires <= Date.now()) { tickets.delete(token); res.writeHead(401).end(); return; }
    try {
      const url = new URL(req.url, origin);
      if (req.method === 'GET' && url.pathname === '/image') {
        const uri = url.searchParams.get('uri');
        const [ref] = sanitizeAttachmentRefs([{
          uri: parseAttachmentUri(uri, true)?.uri ?? uri,
          sha256: url.searchParams.get('sha256') ?? undefined,
        }]);
        const loaded = await readWorkspaceAttachmentBytes(ticket.workspace, ref.uri, { sha256: ref.sha256 });
        if (!loaded) { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'Content-Type': loaded.mime });
        res.end(loaded.bytes);
      } else if (req.method === 'POST' && url.pathname === '/image') {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_ATTACHMENT_IMAGE_BYTES) throw Object.assign(new Error('Image exceeds 8 MiB'), { status: 413 });
          chunks.push(chunk);
        }
        const attachment = await stageWorkspaceAttachmentBytes(ticket.workspace, Buffer.concat(chunks), {
          name: url.searchParams.get('name'), caption: url.searchParams.get('caption'),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(attachment));
      } else { res.writeHead(404).end(); }
    } catch (error) {
      res.writeHead(error.status || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  return {
    async open(workspace) {
      if (!origin) {
        starting ??= new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', () => { origin = `http://127.0.0.1:${server.address().port}`; resolve(); });
          server.unref();
        });
        await starting;
      }
      for (const [key, ticket] of tickets) if (ticket.expires <= Date.now()) tickets.delete(key);
      while (tickets.size >= 64) tickets.delete(tickets.keys().next().value);
      const token = randomUUID();
      tickets.set(token, { workspace, expires: Date.now() + 5 * 60_000 });
      return { origin, token };
    },
    close() { tickets.clear(); server.close(); },
  };
}
