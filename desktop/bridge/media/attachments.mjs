/**
 * Zero-dependency attachment staging & reading for the Desktop Bridge & LAN Server.
 *
 * Content-addressed layout (100% compatible with `src/adapters/attachments/index.ts`):
 * - Images and staged UTF-8 text snapshots: `<workspace>/.clawminions/attachments/<sha2>/<sha256>.<ext>` (0o600)
 * - Legacy workspace-relative images require a matching version digest.
 * - Pure JS magic-byte validation & dimension parsing for PNG, JPEG, GIF, and WebP.
 */
import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';

export const MAX_ATTACHMENT_IMAGE_BYTES = 8 * 1024 * 1024;
export const ATTACHMENT_URI_PREFIX = 'attachment://';

const SUPPORTED_EXT_TO_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

const MIME_TO_CANONICAL_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

export const ATTACHMENT_ID_RE = /^([0-9a-f]{64})\.(png|jpg|jpeg|gif|webp|txt)$/;
const RESERVED_PART_RE = /^(?:node_modules|\.git|\.claw|\.clawminions)$/i;
const PRIVATE_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]*\.(?:pem|key|p12|pfx|keystore|jks)|[^/]*(?:credential|secret)[^/]*|id_(?:rsa|ed25519|ecdsa))$/i;

export function parseAttachmentUri(input, allowBareId = false) {
  if (typeof input !== 'string') return undefined;
  const trimmed = input.trim();
  let body;
  if (trimmed.startsWith(ATTACHMENT_URI_PREFIX)) {
    body = trimmed.slice(ATTACHMENT_URI_PREFIX.length);
  } else if (allowBareId) {
    body = trimmed;
  } else {
    return undefined;
  }
  const match = ATTACHMENT_ID_RE.exec(body);
  if (!match) return undefined;
  const sha256 = match[1];
  const ext = match[2];
  const mime = ext === 'txt' ? 'text/plain' : SUPPORTED_EXT_TO_MIME[ext];
  if (!mime) return undefined;
  const id = `${sha256}.${ext}`;
  return { id, sha256, ext, mime, uri: `${ATTACHMENT_URI_PREFIX}${id}` };
}

export function isAttachmentUri(input) {
  return typeof input === 'string' && input.trim().startsWith(ATTACHMENT_URI_PREFIX);
}

function readU16BE(buf, offset) {
  return ((buf[offset] << 8) | buf[offset + 1]) >>> 0;
}

function readU16LE(buf, offset) {
  return (buf[offset] | (buf[offset + 1] << 8)) >>> 0;
}

function readU24LE(buf, offset) {
  return (buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16)) >>> 0;
}

function readU32BE(buf, offset) {
  return (((buf[offset] << 24) >>> 0) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0;
}

function readU32LE(buf, offset) {
  return (buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16) | ((buf[offset + 3] << 24) >>> 0)) >>> 0;
}

function asciiAt(buf, start, end) {
  let out = '';
  for (let i = start; i < end && i < buf.length; i++) out += String.fromCharCode(buf[i]);
  return out;
}

function parsePngDimensions(bytes) {
  if (bytes.length < 24 || asciiAt(bytes, 12, 16) !== 'IHDR') return {};
  const width = readU32BE(bytes, 16);
  const height = readU32BE(bytes, 20);
  return width > 0 && height > 0 ? { width, height } : {};
}

function parseGifDimensions(bytes) {
  if (bytes.length < 10) return {};
  const width = readU16LE(bytes, 6);
  const height = readU16LE(bytes, 8);
  return width > 0 && height > 0 ? { width, height } : {};
}

function isJpegSofMarker(marker) {
  return (
    (marker >= 0xc0 && marker <= 0xc3)
    || (marker >= 0xc5 && marker <= 0xc7)
    || (marker >= 0xc9 && marker <= 0xcb)
    || (marker >= 0xcd && marker <= 0xcf)
  );
}

function parseJpegDimensions(bytes) {
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > bytes.length) break;
    const segmentLength = readU16BE(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) break;
    if (isJpegSofMarker(marker)) {
      if (offset + 7 <= bytes.length) {
        const height = readU16BE(bytes, offset + 3);
        const width = readU16BE(bytes, offset + 5);
        if (width > 0 && height > 0) return { width, height };
      }
      break;
    }
    offset += segmentLength;
  }
  return {};
}

function parseWebpDimensions(bytes) {
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const fourcc = asciiAt(bytes, offset, offset + 4);
    const chunkSize = readU32LE(bytes, offset + 4);
    const dataOffset = offset + 8;
    if (fourcc === 'VP8X') {
      if (dataOffset + 10 <= bytes.length) {
        const width = readU24LE(bytes, dataOffset + 4) + 1;
        const height = readU24LE(bytes, dataOffset + 7) + 1;
        if (width > 0 && height > 0) return { width, height };
      }
      break;
    }
    if (fourcc === 'VP8 ') {
      if (
        dataOffset + 10 <= bytes.length
        && bytes[dataOffset + 3] === 0x9d
        && bytes[dataOffset + 4] === 0x01
        && bytes[dataOffset + 5] === 0x2a
      ) {
        const width = readU16LE(bytes, dataOffset + 6) & 0x3fff;
        const height = readU16LE(bytes, dataOffset + 8) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      }
      break;
    }
    if (fourcc === 'VP8L') {
      if (dataOffset + 5 <= bytes.length && bytes[dataOffset] === 0x2f) {
        const bits = readU32LE(bytes, dataOffset + 1);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >>> 14) & 0x3fff) + 1;
        if (width > 0 && height > 0) return { width, height };
      }
      break;
    }
    const padded = chunkSize + (chunkSize & 1);
    if (padded <= 0) break;
    offset = dataOffset + padded;
  }
  return {};
}

export function inspectImageHeader(bytes) {
  if (!(bytes instanceof Uint8Array)) return undefined;
  if (
    bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png', ...parsePngDimensions(bytes) };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg', ...parseJpegDimensions(bytes) };
  }
  if (bytes.length >= 6) {
    const sig = asciiAt(bytes, 0, 6);
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      return { mime: 'image/gif', ext: 'gif', ...parseGifDimensions(bytes) };
    }
  }
  if (bytes.length >= 12 && asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 12) === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp', ...parseWebpDimensions(bytes) };
  }
  return undefined;
}

// The bridge can run without the SDK. Keep its on-disk format aligned with adapters/attachments.
async function stagedFilePath(workspace, parsed, create = false) {
  let dir = await realpath(workspace);
  for (const part of ['.clawminions', 'attachments', parsed.sha256.slice(0, 2)]) {
    dir = join(dir, part);
    if (create) await mkdir(dir, { mode: 0o700 }).catch(err => { if (err.code !== 'EEXIST') throw err; });
    if (!(await lstat(dir)).isDirectory()) throw new Error('Attachment storage cannot contain links');
  }
  return join(dir, parsed.id);
}

function cleanName(value) {
  if (typeof value !== 'string' || /^data:/i.test(value.trim())) return undefined;
  const name = win32.basename(value).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '').trim().slice(0, 255);
  return name && name !== '.' && name !== '..' && !/^data:/i.test(name) ? name : undefined;
}

async function readFileChecked(filePath, displayPath, maxBytes, mime) {
  if (!(await lstat(filePath)).isFile()) return undefined;
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) return undefined;
    if (info.size > maxBytes) {
      throw Object.assign(new Error(`Attachment is too large (${info.size} bytes; limit ${maxBytes}): ${displayPath}.`),
        { code: 'IMAGE_TOO_LARGE', status: 413 });
    }
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const res = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (res.bytesRead === 0) return undefined;
      offset += res.bytesRead;
    }
    if ((await handle.read(Buffer.alloc(1), 0, 1, offset)).bytesRead) return undefined;
    if (mime === 'text/plain') {
      if (inspectImageHeader(bytes) || !isUtf8(bytes) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(bytes.toString('utf8'))) return undefined;
      return { bytes, header: { mime } };
    }
    const header = inspectImageHeader(bytes);
    if (!header?.width || !header.height || (mime && header.mime !== mime)) return undefined;
    return { bytes, header };
  } finally {
    await handle.close();
  }
}

/**
 * Stage raw image bytes into `<workspace>/.clawminions/attachments/<sha2>/<sha256>.<ext>`.
 */
export async function stageWorkspaceAttachmentBytes(workspace, rawBytes, options = {}) {
  const bytes = Buffer.from(rawBytes);
  const maxBytes = options.maxBytes ?? MAX_ATTACHMENT_IMAGE_BYTES;
  if (!bytes || bytes.length === 0) {
    throw Object.assign(new Error('Attachment image bytes must be non-empty'), { code: 'EMPTY_IMAGE', status: 400 });
  }
  if (bytes.length > maxBytes) {
    throw Object.assign(
      new Error(`Image is too large (${bytes.length} bytes; limit ${maxBytes}). Resize it and try again.`),
      { code: 'IMAGE_TOO_LARGE', status: 413 },
    );
  }
  const header = inspectImageHeader(bytes);
  if (!header?.width || !header.height) {
    throw Object.assign(
      new Error('Unsupported or invalid image data. Supported formats are PNG, JPEG, GIF, and WebP.'),
      { code: 'INVALID_IMAGE', status: 415 },
    );
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const ext = MIME_TO_CANONICAL_EXT[header.mime] ?? header.ext;
  const id = `${sha256}.${ext}`;
  const uri = `${ATTACHMENT_URI_PREFIX}${id}`;
  const parsed = parseAttachmentUri(uri);
  const target = await stagedFilePath(workspace, parsed, true);
  const existing = await lstat(target).catch(err => { if (err.code !== 'ENOENT') throw err; });
  const verifyExisting = async () => {
    const stored = await readFileChecked(target, uri, maxBytes, header.mime);
    if (!stored?.bytes.equals(bytes)) throw new Error('Staged attachment integrity mismatch');
  };
  if (existing) {
    await verifyExisting();
  } else {
    const tmp = join(dirname(target), `.claw-att-${randomUUID()}`);
    try {
      await writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' });
      await rename(tmp, target).catch(async err => {
        if (!['EEXIST', 'EPERM', 'EACCES'].includes(err.code)) throw err;
        await verifyExisting();
      });
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }
  const rawName = cleanName(options.name);
  if (rawName) {
    await writeFile(`${target}.json`, JSON.stringify({ name: rawName }), { mode: 0o600, flag: 'wx' })
      .catch(err => { if (err.code !== 'EEXIST') throw err; });
  }
  const caption = typeof options.caption === 'string' && options.caption.trim() ? options.caption.trim().slice(0, 512) : '';
  return {
    id,
    kind: 'staged',
    uri,
    mime: header.mime,
    bytes: bytes.length,
    sha256,
    ...(header.width !== undefined ? { width: header.width } : {}),
    ...(header.height !== undefined ? { height: header.height } : {}),
    ...(rawName ? { name: rawName } : {}),
    ...(caption ? { caption } : {}),
  };
}

/**
 * Freeze an image, including an in-workspace image, before returning its reference.
 */
export async function stageWorkspaceAttachmentPath(workspace, inputPath, options = {}) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) {
    throw Object.assign(new Error('Attachment path must be a non-empty string'), { code: 'INVALID_PATH', status: 400 });
  }
  const trimmed = inputPath.trim();
  const maxBytes = options.maxBytes ?? MAX_ATTACHMENT_IMAGE_BYTES;
  if (isAttachmentUri(trimmed)) {
    const parsed = parseAttachmentUri(trimmed);
    if (!parsed) {
      throw Object.assign(new Error(`Invalid attachment URI: ${trimmed}`), { code: 'INVALID_ATTACHMENT_ID', status: 400 });
    }
    const [ref] = await prepareAttachmentRefs(workspace, [{ ...options, uri: parsed.uri }]);
    if (ref.bytes > maxBytes) {
      throw Object.assign(new Error(`Attachment is too large (${ref.bytes} bytes; limit ${maxBytes}).`),
        { code: 'IMAGE_TOO_LARGE', status: 413 });
    }
    return ref;
  }

  const rootReal = await realpath(workspace);
  const resolvedInput = isAbsolute(trimmed) ? resolve(trimmed) : resolve(rootReal, trimmed);
  const actualPath = await realpath(resolvedInput).catch((err) => {
    if (err?.code === 'ENOENT') {
      throw Object.assign(new Error(`Image file not found: ${trimmed}`), { code: 'ATTACHMENT_NOT_FOUND', status: 404 });
    }
    throw err;
  });
  const rel = relative(rootReal, actualPath);
  const isInsideWorkspace = rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  const parts = isInsideWorkspace ? rel.split(sep) : [];
  const isReserved = isInsideWorkspace && parts.some((p) => p.startsWith('.') || RESERVED_PART_RE.test(p));

  const relPosix = isInsideWorkspace && !isReserved ? parts.join('/') : undefined;
  if (relPosix && !isSafeRelativeWorkspacePath(relPosix)) {
    throw Object.assign(new Error(`Invalid workspace attachment path: ${relPosix}`), { code: 'INVALID_ATTACHMENTS', status: 400 });
  }
  const displayPath = relPosix ?? trimmed;
  const loaded = await readFileChecked(actualPath, displayPath, maxBytes);
  if (!loaded) {
    throw Object.assign(new Error(`Unsupported or invalid image: ${displayPath}`), { code: 'INVALID_IMAGE', status: 415 });
  }

  const ref = await stageWorkspaceAttachmentBytes(workspace, loaded.bytes, {
    name: basename(actualPath),
    caption: options.caption,
    maxBytes,
  });
  const label = cleanName(options.name);
  return label ? { ...ref, name: label } : ref;
}

export function isSafeRelativeWorkspacePath(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 1024 || /[\x00-\x1f]/.test(raw)) return false;
  if (isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) return false;
  const normalized = raw.replaceAll('\\', '/').trim();
  const parts = normalized.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || p.startsWith('.') || RESERVED_PART_RE.test(p))) return false;
  return !PRIVATE_FILE_RE.test(normalized);
}

function imageMimeFromPath(filePath) {
  const ext = extname(filePath).slice(1).toLowerCase();
  return Object.hasOwn(SUPPORTED_EXT_TO_MIME, ext) ? SUPPORTED_EXT_TO_MIME[ext] : undefined;
}

function safeWorkspaceImageMime(raw) {
  return isSafeRelativeWorkspacePath(raw) && !raw.includes(':') ? imageMimeFromPath(raw) : undefined;
}

/** Staged text is only addressable by its digest. Legacy paths are versioned images, never arbitrary text. */
export async function readWorkspaceAttachmentBytes(workspace, idOrUri, options = {}) {
  if (typeof idOrUri !== 'string' || !idOrUri.trim()) return undefined;
  const trimmed = idOrUri.trim();
  const parsed = parseAttachmentUri(trimmed, true);
  const expected = options.sha256 ?? parsed?.sha256;
  if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected) || (parsed && expected !== parsed.sha256)) return undefined;
  const mime = parsed?.mime ?? safeWorkspaceImageMime(trimmed);
  if (!mime) return undefined;
  try {
    let filePath;
    if (parsed) {
      filePath = await stagedFilePath(workspace, parsed);
    } else {
      const root = await realpath(workspace);
      filePath = resolve(root, trimmed);
      if (relative(filePath, await realpath(filePath))) return undefined;
    }
    const loaded = await readFileChecked(filePath, trimmed, options.maxBytes ?? MAX_ATTACHMENT_IMAGE_BYTES, mime);
    if (!loaded) return undefined;
    const sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
    if (sha256 !== expected) return undefined;
    return { bytes: loaded.bytes, ...loaded.header, sha256, name: basename(filePath), filePath };
  } catch {
    return undefined;
  }
}

/** Resolve a verified local file without transferring its bytes over IPC. */
export async function resolveWorkspaceAttachmentFileInfo(workspace, idOrUri, sha256) {
  const loaded = await readWorkspaceAttachmentBytes(workspace, idOrUri, { sha256 });
  if (!loaded) return undefined;
  const parsed = parseAttachmentUri(idOrUri, true);
  return {
    id: parsed?.id ?? loaded.name,
    uri: parsed?.uri ?? idOrUri,
    mime: loaded.mime,
    sha256: loaded.sha256,
    bytes: loaded.bytes.length,
    filePath: loaded.filePath,
  };
}

/**
 * Validate and normalize an array of metadata-only `AttachmentRef` envelopes coming from Desktop or LAN RPC.
 * Rejects `data:` URLs, embedded base64 payloads, unsafe workspace paths, or malformed attachment URIs.
 */
export function sanitizeAttachmentRefs(rawList, options = {}) {
  if (rawList === undefined || rawList === null) return undefined;
  if (!Array.isArray(rawList)) {
    throw Object.assign(new Error('attachments must be an array'), { code: 'INVALID_ATTACHMENTS', status: 400 });
  }
  if (rawList.length === 0) return undefined;
  const maxCount = options.maxCount ?? 12;
  if (rawList.length > maxCount) {
    throw Object.assign(new Error(`Too many attachments (limit ${maxCount})`), { code: 'TOO_MANY_ATTACHMENTS', status: 400 });
  }
  const out = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw Object.assign(new Error('Invalid attachment envelope'), { code: 'INVALID_ATTACHMENTS', status: 400 });
    }
    const rawUri = typeof item.uri === 'string' ? item.uri.trim() : '';
    const rawId = typeof item.id === 'string' ? item.id.trim() : '';
    if (!rawUri || /^data:/i.test(rawUri) || /^data:/i.test(rawId) || rawUri.length > 1024 || rawId.length > 256) {
      throw Object.assign(new Error('Invalid attachment URI (base64 data URLs are forbidden)'), { code: 'INVALID_ATTACHMENTS', status: 400 });
    }
    const staged = parseAttachmentUri(rawUri);
    const mime = staged?.mime ?? safeWorkspaceImageMime(rawUri);
    const sha256 = typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : staged?.sha256;
    const kind = staged ? 'staged' : 'workspace';
    if (!mime || (item.kind !== undefined && item.kind !== kind)) {
      throw Object.assign(new Error('Invalid workspace attachment path or kind'), { code: 'INVALID_ATTACHMENTS', status: 400 });
    }
    if (!/^[0-9a-f]{64}$/.test(sha256) || (staged && sha256 !== staged.sha256)
      || (item.mime !== undefined && item.mime !== mime) || (staged && rawId && rawId !== staged.id)) {
      throw Object.assign(new Error('Invalid attachment version or format'), { code: 'INVALID_ATTACHMENTS', status: 400 });
    }
    const bytes = Number.isSafeInteger(item.bytes) && item.bytes >= 0 ? item.bytes : 0;
    if (bytes > MAX_ATTACHMENT_IMAGE_BYTES) {
      throw Object.assign(new Error('Attachment exceeds 8 MiB size limit'), { code: 'IMAGE_TOO_LARGE', status: 413 });
    }
    const uri = staged?.uri ?? rawUri.replaceAll('\\', '/');
    const name = cleanName(item.name) || (staged ? undefined : cleanName(uri));
    const caption = typeof item.caption === 'string' && !/^data:/i.test(item.caption.trim())
      ? item.caption.trim().slice(0, 512) : undefined;
    out.push({
      id: staged?.id ?? `${sha256}.${MIME_TO_CANONICAL_EXT[mime]}`,
      kind, uri, mime, bytes, sha256,
      ...(mime !== 'text/plain' && Number.isSafeInteger(item.width) && item.width > 0 ? { width: item.width } : {}),
      ...(mime !== 'text/plain' && Number.isSafeInteger(item.height) && item.height > 0 ? { height: item.height } : {}),
      ...(name ? { name } : {}),
      ...(caption ? { caption } : {}),
    });
  }
  return out;
}

/** Verify the whole submission before dispatch. Re-freeze legacy images using the exact bytes checked. */
export async function prepareAttachmentRefs(workspace, rawList) {
  const refs = sanitizeAttachmentRefs(rawList);
  if (!refs) return undefined;
  const out = [];
  for (const ref of refs) {
    const loaded = await readWorkspaceAttachmentBytes(workspace, ref.uri, { sha256: ref.sha256 });
    if (!loaded || loaded.mime !== ref.mime) {
      throw Object.assign(new Error('Attachment unavailable or version changed'), { code: 'ATTACHMENT_NOT_FOUND', status: 404 });
    }
    if (ref.kind === 'workspace') {
      out.push(await stageWorkspaceAttachmentBytes(workspace, loaded.bytes, ref));
      continue;
    }
    if (!ref.name) {
      try {
        const file = await readFileChecked(`${loaded.filePath}.json`, 'attachment name', 2048, 'text/plain');
        const stored = file && cleanName(JSON.parse(file.bytes.toString('utf8'))?.name);
        if (stored) ref.name = stored;
      } catch { /* Optional name metadata is not part of the snapshot. */ }
    }
    out.push({ ...ref, bytes: loaded.bytes.length, ...(loaded.width ? { width: loaded.width, height: loaded.height } : {}) });
  }
  return out;
}
