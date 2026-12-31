/**
 * Zero-dependency image attachment staging & reading for the Desktop Bridge & LAN Server.
 *
 * Content-addressed layout (100% compatible with `src/adapters/attachments/index.ts`):
 * - Staged external/pasted/uploaded images: `<workspace>/.clawminions/attachments/<sha2>/<sha256>.<ext>` (0o600)
 * - In-workspace images with matching extensions: zero-copy relative POSIX path (`kind: 'workspace'`)
 * - Pure JS magic-byte validation & dimension parsing for PNG, JPEG, GIF, and WebP.
 */
import { createHash } from 'node:crypto';
import { mkdir, open, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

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

export const ATTACHMENT_ID_RE = /^([0-9a-f]{64})\.(png|jpg|jpeg|gif|webp)$/;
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
  const mime = SUPPORTED_EXT_TO_MIME[ext];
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

function stagedFilePath(workspace, parsed) {
  return join(workspace, '.clawminions', 'attachments', parsed.sha256.slice(0, 2), parsed.id);
}

async function readImageFileChecked(filePath, displayPath, maxBytes = MAX_ATTACHMENT_IMAGE_BYTES) {
  const handle = await open(filePath, 'r').catch((err) => {
    if (err?.code === 'ENOENT') {
      throw Object.assign(new Error(`Attachment not found: ${displayPath}`), { code: 'ATTACHMENT_NOT_FOUND', status: 404 });
    }
    throw err;
  });
  try {
    const info = await handle.stat();
    if (!info.isFile()) return undefined;
    const probeLen = Math.min(info.size, 64);
    const probe = Buffer.alloc(probeLen);
    if (probeLen > 0) await handle.read(probe, 0, probeLen, 0);
    const quickHeader = inspectImageHeader(probe);
    if (!quickHeader) {
      throw Object.assign(
        new Error(`Unsupported or invalid image: ${displayPath}. Supported formats are PNG, JPEG, GIF, and WebP.`),
        { code: 'INVALID_IMAGE', status: 415 },
      );
    }
    if (info.size > maxBytes) {
      throw Object.assign(
        new Error(`Image is too large (${info.size} bytes; limit ${maxBytes}): ${displayPath}.`),
        { code: 'IMAGE_TOO_LARGE', status: 413 },
      );
    }
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const res = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (res.bytesRead === 0) break;
      offset += res.bytesRead;
    }
    const fullHeader = inspectImageHeader(bytes) ?? quickHeader;
    return { bytes, header: fullHeader };
  } finally {
    await handle.close();
  }
}

let stageTmpSeq = 0;

/**
 * Stage raw image bytes into `<workspace>/.clawminions/attachments/<sha2>/<sha256>.<ext>`.
 */
export async function stageWorkspaceAttachmentBytes(workspace, rawBytes, options = {}) {
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : Buffer.from(rawBytes);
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
  if (!header) {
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
  const target = stagedFilePath(workspace, parsed);
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });

  const existing = await stat(target).catch(() => null);
  if (!existing?.isFile()) {
    const tmp = join(dir, `.claw-att-${process.pid}-${Date.now()}-${++stageTmpSeq}`);
    try {
      await writeFile(tmp, bytes, { mode: 0o600 });
      try {
        await rename(tmp, target);
      } catch (renameErr) {
        const code = renameErr?.code;
        if (code === 'EEXIST' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'))) {
          const raced = await stat(target).catch(() => null);
          if (!raced?.isFile()) throw renameErr;
          await rm(tmp, { force: true }).catch(() => {});
        } else {
          throw renameErr;
        }
      }
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  const rawName = typeof options.name === 'string' && options.name.trim() ? basename(options.name.trim()).slice(0, 180) : '';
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
 * Stage an external file path into `.clawminions/attachments/...` OR reference an in-workspace image zero-copy.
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
    const stagedFile = stagedFilePath(workspace, parsed);
    const loaded = await readImageFileChecked(stagedFile, trimmed, maxBytes);
    if (!loaded) {
      throw Object.assign(new Error(`Attachment not found: ${trimmed}`), { code: 'ATTACHMENT_NOT_FOUND', status: 404 });
    }
    const sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
    if (sha256 !== parsed.sha256) {
      throw Object.assign(new Error(`Attachment integrity mismatch: ${trimmed}`), { code: 'ATTACHMENT_CORRUPT', status: 422 });
    }
    const caption = typeof options.caption === 'string' && options.caption.trim() ? options.caption.trim().slice(0, 512) : '';
    return {
      id: parsed.id,
      kind: 'staged',
      uri: parsed.uri,
      mime: loaded.header.mime,
      bytes: loaded.bytes.length,
      sha256,
      ...(loaded.header.width !== undefined ? { width: loaded.header.width } : {}),
      ...(loaded.header.height !== undefined ? { height: loaded.header.height } : {}),
      ...(caption ? { caption } : {}),
    };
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
  const loaded = await readImageFileChecked(actualPath, displayPath, maxBytes);
  if (!loaded) {
    throw Object.assign(new Error(`Unsupported or invalid image: ${displayPath}`), { code: 'INVALID_IMAGE', status: 415 });
  }

  // Workspace refs infer MIME from the path; otherwise stage under the detected format.
  if (relPosix && imageMimeFromPath(relPosix) === loaded.header.mime) {
    const sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
    const caption = typeof options.caption === 'string' && options.caption.trim() ? options.caption.trim().slice(0, 512) : '';
    return {
      id: `${sha256}.${loaded.header.ext}`,
      kind: 'workspace',
      uri: relPosix,
      mime: loaded.header.mime,
      bytes: loaded.bytes.length,
      sha256,
      ...(loaded.header.width !== undefined ? { width: loaded.header.width } : {}),
      ...(loaded.header.height !== undefined ? { height: loaded.header.height } : {}),
      name: basename(relPosix),
      ...(caption ? { caption } : {}),
    };
  }

  return stageWorkspaceAttachmentBytes(workspace, loaded.bytes, {
    name: options.name || basename(actualPath),
    caption: options.caption,
    maxBytes,
  });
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
  return isSafeRelativeWorkspacePath(raw) ? imageMimeFromPath(raw) : undefined;
}

/**
 * Read raw image bytes + mime + sha256 for preview serving (`attachment://...`, bare `<64-hex>.<ext>`, or safe workspace-relative image path).
 */
export async function readWorkspaceAttachmentBytes(workspace, idOrUri, options = {}) {
  if (typeof idOrUri !== 'string' || !idOrUri.trim()) return undefined;
  const trimmed = idOrUri.trim();
  const maxBytes = options.maxBytes ?? MAX_ATTACHMENT_IMAGE_BYTES;

  const parsed = parseAttachmentUri(trimmed, true);
  if (parsed) {
    const stagedFile = stagedFilePath(workspace, parsed);
    const exists = await stat(stagedFile).catch(() => null);
    if (!exists?.isFile()) return undefined;
    const loaded = await readImageFileChecked(stagedFile, parsed.uri, maxBytes).catch(() => undefined);
    if (!loaded) return undefined;
    const sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
    if (sha256 !== parsed.sha256) return undefined;
    return {
      bytes: loaded.bytes,
      mime: loaded.header.mime,
      sha256,
      name: parsed.id,
      filePath: stagedFile,
      ...(loaded.header.width !== undefined ? { width: loaded.header.width } : {}),
      ...(loaded.header.height !== undefined ? { height: loaded.header.height } : {}),
    };
  }

  if (isAttachmentUri(trimmed)) return undefined;
  if (!safeWorkspaceImageMime(trimmed)) return undefined;

  const rootReal = await realpath(workspace).catch(() => '');
  if (!rootReal) return undefined;
  const fullPath = await realpath(resolve(rootReal, trimmed)).catch(() => '');
  if (!fullPath) return undefined;
  const rel = relative(rootReal, fullPath);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  if (rel.split(sep).some((p) => p.startsWith('.') || RESERVED_PART_RE.test(p))) return undefined;

  const loaded = await readImageFileChecked(fullPath, trimmed, maxBytes).catch(() => undefined);
  if (!loaded) return undefined;
  const sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
  return {
    bytes: loaded.bytes,
    mime: loaded.header.mime,
    sha256,
    name: basename(fullPath),
    filePath: fullPath,
    ...(loaded.header.width !== undefined ? { width: loaded.header.width } : {}),
    ...(loaded.header.height !== undefined ? { height: loaded.header.height } : {}),
  };
}

/**
 * Resolve a local filesystem path for an attachment without transferring image bytes over IPC.
 */
export async function resolveWorkspaceAttachmentFileInfo(workspace, idOrUri) {
  if (typeof idOrUri !== 'string' || !idOrUri.trim()) return undefined;
  const trimmed = idOrUri.trim();
  const parsed = parseAttachmentUri(trimmed, true);
  if (parsed) {
    const stagedFile = stagedFilePath(workspace, parsed);
    const info = await stat(stagedFile).catch(() => null);
    if (!info?.isFile()) return undefined;
    return {
      id: parsed.id,
      uri: parsed.uri,
      mime: parsed.mime,
      sha256: parsed.sha256,
      bytes: info.size,
      filePath: stagedFile,
    };
  }
  if (isAttachmentUri(trimmed) || !safeWorkspaceImageMime(trimmed)) return undefined;
  const rootReal = await realpath(workspace).catch(() => '');
  if (!rootReal) return undefined;
  const fullPath = await realpath(resolve(rootReal, trimmed)).catch(() => '');
  if (!fullPath) return undefined;
  const rel = relative(rootReal, fullPath);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  if (rel.split(sep).some((p) => p.startsWith('.') || RESERVED_PART_RE.test(p))) return undefined;
  const info = await stat(fullPath).catch(() => null);
  if (!info?.isFile()) return undefined;
  const mime = imageMimeFromPath(fullPath);
  if (!mime) return undefined;
  return {
    id: basename(fullPath),
    uri: rel.split(sep).join('/'),
    mime,
    bytes: info.size,
    filePath: fullPath,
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
    const parsedStaged = parseAttachmentUri(rawUri, false) || (item.kind === 'staged' ? parseAttachmentUri(rawId, true) : undefined);
    if (parsedStaged) {
      const sha256 = typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(item.sha256.trim())
        ? item.sha256.trim().toLowerCase()
        : parsedStaged.sha256;
      if (sha256 !== parsedStaged.sha256) {
        throw Object.assign(new Error('Staged attachment sha256 mismatch'), { code: 'INVALID_ATTACHMENTS', status: 400 });
      }
      const bytes = typeof item.bytes === 'number' && Number.isFinite(item.bytes) && item.bytes >= 0
        ? Math.floor(item.bytes)
        : 0;
      if (bytes > MAX_ATTACHMENT_IMAGE_BYTES) {
        throw Object.assign(new Error('Attachment exceeds 8 MiB size limit'), { code: 'IMAGE_TOO_LARGE', status: 413 });
      }
      const width = typeof item.width === 'number' && Number.isFinite(item.width) && item.width > 0 ? Math.floor(item.width) : undefined;
      const height = typeof item.height === 'number' && Number.isFinite(item.height) && item.height > 0 ? Math.floor(item.height) : undefined;
      const name = typeof item.name === 'string' && item.name.trim() && !/^data:/i.test(item.name.trim())
        ? basename(item.name.trim()).slice(0, 180)
        : undefined;
      const caption = typeof item.caption === 'string' && item.caption.trim() && !/^data:/i.test(item.caption.trim())
        ? item.caption.trim().slice(0, 512)
        : undefined;
      out.push({
        id: parsedStaged.id,
        kind: 'staged',
        uri: parsedStaged.uri,
        mime: parsedStaged.mime,
        bytes,
        sha256: parsedStaged.sha256,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(name ? { name } : {}),
        ...(caption ? { caption } : {}),
      });
      continue;
    }

    const mime = safeWorkspaceImageMime(rawUri);
    if (!mime) {
      throw Object.assign(new Error(`Invalid workspace attachment path: ${rawUri}`), { code: 'INVALID_ATTACHMENTS', status: 400 });
    }
    const cleanRel = rawUri.replaceAll('\\', '/');
    const sha256 = typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(item.sha256.trim())
      ? item.sha256.trim().toLowerCase()
      : '';
    const id = rawId && !/^data:/i.test(rawId) ? rawId : (sha256 ? `${sha256}.${MIME_TO_CANONICAL_EXT[mime]}` : cleanRel);
    const bytes = typeof item.bytes === 'number' && Number.isFinite(item.bytes) && item.bytes >= 0 ? Math.floor(item.bytes) : 0;
    const width = typeof item.width === 'number' && Number.isFinite(item.width) && item.width > 0 ? Math.floor(item.width) : undefined;
    const height = typeof item.height === 'number' && Number.isFinite(item.height) && item.height > 0 ? Math.floor(item.height) : undefined;
    const name = typeof item.name === 'string' && item.name.trim() && !/^data:/i.test(item.name.trim())
      ? basename(item.name.trim()).slice(0, 180)
      : basename(cleanRel);
    const caption = typeof item.caption === 'string' && item.caption.trim() && !/^data:/i.test(item.caption.trim())
      ? item.caption.trim().slice(0, 512)
      : undefined;
    out.push({
      id,
      kind: 'workspace',
      uri: cleanRel,
      mime,
      bytes,
      sha256,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(name ? { name } : {}),
      ...(caption ? { caption } : {}),
    });
  }
  return out;
}
