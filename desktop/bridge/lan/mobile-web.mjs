import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const packaged = fileURLToPath(new URL('./mobile/', import.meta.url));
const development = fileURLToPath(new URL('../../../mobile/dist/', import.meta.url));
export const defaultMobileWebRoot = existsSync(resolve(packaged, 'index.html')) ? packaged : development;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff2': 'font/woff2' };

/** Serve only the compiled mobile entry and its public assets, never workspace files. */
export async function serveMobileWeb(req, res, pathname, root = defaultMobileWebRoot) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const entry = pathname === '/' || pathname === '/index.html';
  if (!entry && pathname !== '/brand-flag.png' && !/^\/assets\/[a-zA-Z0-9_-]+\.(?:js|css|png|svg|webp|woff2)$/.test(pathname)) return false;
  try {
    const base = await realpath(root);
    const file = await realpath(resolve(base, entry ? 'index.html' : pathname.slice(1)));
    const rel = relative(base, file);
    if (rel.startsWith('..') || isAbsolute(rel)) return false;
    const bytes = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Content-Length': bytes.length,
      'Cache-Control': entry ? 'no-store' : 'public, max-age=31536000, immutable',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: https: http:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    res.end(req.method === 'HEAD' ? undefined : bytes);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    if (!entry) return false;
    const message = 'Mobile web assets are unavailable. Build mobile/ and prepare desktop resources.';
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : message);
    return true;
  }
}
