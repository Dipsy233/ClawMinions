import { createHash } from 'node:crypto';
import { mkdir, open, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AttachmentRef, AttachmentResolver } from '../../core/types/index.js';
import { localPath } from '../../capabilities/workspace/fs.js';
import { checkAbort, isReservedPart, notFound } from '../../capabilities/workspace/text.js';

export const MAX_WORKSPACE_IMAGE_BYTES = 8 * 1024 * 1024;
export const ATTACHMENT_URI_PREFIX = 'attachment://';

const SUPPORTED_EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

const MIME_TO_CANONICAL_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const ATTACHMENT_ID_RE = /^([0-9a-f]{64})\.(png|jpg|jpeg|gif|webp)$/;

export interface ImageHeaderInfo {
  mime: string;
  ext: string;
  width?: number;
  height?: number;
}

export interface ParsedAttachmentUri {
  id: string;
  sha256: string;
  ext: string;
  mime: string;
  uri: string;
}

/** Validate and parse a strict `attachment://<64-hex-sha256>.<ext>` URI (or bare `<64-hex-sha256>.<ext>` id when allowBareId is true). */
export function parseAttachmentUri(input: string, allowBareId = false): ParsedAttachmentUri | undefined {
  if (typeof input !== 'string') return undefined;
  const trimmed = input.trim();
  let body: string;
  if (trimmed.startsWith(ATTACHMENT_URI_PREFIX)) {
    body = trimmed.slice(ATTACHMENT_URI_PREFIX.length);
  } else if (allowBareId) {
    body = trimmed;
  } else {
    return undefined;
  }
  const match = ATTACHMENT_ID_RE.exec(body);
  if (!match) return undefined;
  const sha256 = match[1]!;
  const ext = match[2]!;
  const mime = SUPPORTED_EXT_TO_MIME[ext];
  if (!mime) return undefined;
  const id = `${sha256}.${ext}`;
  return { id, sha256, ext, mime, uri: `${ATTACHMENT_URI_PREFIX}${id}` };
}

export function isAttachmentUri(input: string): boolean {
  return typeof input === 'string' && input.trim().startsWith(ATTACHMENT_URI_PREFIX);
}

export function hasSupportedImageExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, '');
  return Boolean(SUPPORTED_EXT_TO_MIME[ext]);
}

function readU16BE(buf: Uint8Array, offset: number): number {
  return ((buf[offset]! << 8) | buf[offset + 1]!) >>> 0;
}

function readU16LE(buf: Uint8Array, offset: number): number {
  return (buf[offset]! | (buf[offset + 1]! << 8)) >>> 0;
}

function readU24LE(buf: Uint8Array, offset: number): number {
  return (buf[offset]! | (buf[offset + 1]! << 8) | (buf[offset + 2]! << 16)) >>> 0;
}

function readU32BE(buf: Uint8Array, offset: number): number {
  return (((buf[offset]! << 24) >>> 0) | (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!) >>> 0;
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (buf[offset]! | (buf[offset + 1]! << 8) | (buf[offset + 2]! << 16) | ((buf[offset + 3]! << 24) >>> 0)) >>> 0;
}

function asciiAt(buf: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end && i < buf.length; i++) out += String.fromCharCode(buf[i]!);
  return out;
}

function parsePngDimensions(bytes: Uint8Array): { width?: number; height?: number } {
  // PNG signature (8) + IHDR length (4) + "IHDR" (4) + width (4) + height (4) = 24 bytes
  if (bytes.length < 24) return {};
  if (asciiAt(bytes, 12, 16) !== 'IHDR') return {};
  const width = readU32BE(bytes, 16);
  const height = readU32BE(bytes, 20);
  return width > 0 && height > 0 ? { width, height } : {};
}

function parseGifDimensions(bytes: Uint8Array): { width?: number; height?: number } {
  // GIF87a/GIF89a (6) + logical screen width (2 LE) + height (2 LE)
  if (bytes.length < 10) return {};
  const width = readU16LE(bytes, 6);
  const height = readU16LE(bytes, 8);
  return width > 0 && height > 0 ? { width, height } : {};
}

function isJpegSofMarker(marker: number): boolean {
  // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
  return (
    (marker >= 0xc0 && marker <= 0xc3)
    || (marker >= 0xc5 && marker <= 0xc7)
    || (marker >= 0xc9 && marker <= 0xcb)
    || (marker >= 0xcd && marker <= 0xcf)
  );
}

function parseJpegDimensions(bytes: Uint8Array): { width?: number; height?: number } {
  let offset = 2; // skip SOI (0xFF 0xD8)
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++]!;
    // Standalone markers with no payload length
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    // EOI or SOS (compressed entropy data follows)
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

function parseWebpDimensions(bytes: Uint8Array): { width?: number; height?: number } {
  // RIFF (4) + size (4) + WEBP (4) + chunk FourCC (4) + chunk size (4) = 20+ bytes
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const fourcc = asciiAt(bytes, offset, offset + 4);
    const chunkSize = readU32LE(bytes, offset + 4);
    const dataOffset = offset + 8;
    if (fourcc === 'VP8X') {
      // Flags (4) + Canvas Width - 1 (3 LE) + Canvas Height - 1 (3 LE)
      if (dataOffset + 10 <= bytes.length) {
        const width = readU24LE(bytes, dataOffset + 4) + 1;
        const height = readU24LE(bytes, dataOffset + 7) + 1;
        if (width > 0 && height > 0) return { width, height };
      }
      break;
    }
    if (fourcc === 'VP8 ') {
      // Keyframe tag (3) + start code 0x9d 0x01 0x2a (3) + width (2 LE, 14-bit) + height (2 LE, 14-bit)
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
      // Signature byte 0x2f (1) + 4 bytes packed: 14-bit width-1, 14-bit height-1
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

/** Pure-TS magic-byte validation and dimension inspection for PNG, JPEG, GIF, and WebP. */
export function inspectImageHeader(bytes: Uint8Array): ImageHeaderInfo | undefined {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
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

async function readImageFileChecked(
  filePath: string,
  displayPath: string,
  signal?: AbortSignal,
  maxBytes = MAX_WORKSPACE_IMAGE_BYTES,
): Promise<{ bytes: Buffer; header: ImageHeaderInfo } | undefined> {
  checkAbort(signal ?? new AbortController().signal);
  const handle = await open(filePath, 'r').catch(error => notFound(error, displayPath));
  try {
    const info = await handle.stat();
    if (!info.isFile()) return undefined;
    const probeLen = Math.min(info.size, 64);
    const probe = Buffer.alloc(probeLen);
    if (probeLen > 0) {
      await handle.read(probe, 0, probeLen, 0);
    }
    checkAbort(signal ?? new AbortController().signal);
    const quickHeader = inspectImageHeader(probe);
    if (!quickHeader) {
      if (hasSupportedImageExtension(displayPath)) {
        throw new Error(`Unsupported or invalid image: ${displayPath}. Supported formats are PNG, JPEG, GIF, and WebP.`);
      }
      return undefined;
    }
    if (info.size > maxBytes) {
      throw new Error(`Image is too large to read (${info.size} bytes; limit ${maxBytes}): ${displayPath}. Resize it and try again.`);
    }
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      checkAbort(signal ?? new AbortController().signal);
      const res = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (res.bytesRead === 0) break;
      offset += res.bytesRead;
    }
    const extra = Buffer.alloc(1);
    const { bytesRead: extraBytes } = await handle.read(extra, 0, 1, info.size);
    checkAbort(signal ?? new AbortController().signal);
    if (offset !== bytes.length || extraBytes > 0) {
      throw new Error(`Image changed while being read: ${displayPath}. Retry the read.`);
    }
    // Re-parse on full bytes so JPEG SOF markers beyond the first 64 bytes yield exact dimensions.
    const fullHeader = inspectImageHeader(bytes) ?? quickHeader;
    return { bytes, header: fullHeader };
  } finally {
    await handle.close();
  }
}

interface DataUrlCacheEntry {
  dataUrl: string;
  bytes: number;
}

export interface WorkspaceAttachmentStoreOptions {
  maxImageBytes?: number;
  maxCacheEntries?: number;
  maxCacheBytes?: number;
}

let stageTmpSeq = 0;

/**
 * Content-addressed attachment store scoped to a workspace:
 * - Staged external/pasted images live under `<workspace>/.clawminions/attachments/<sha2>/<sha256>.<ext>` (0o600).
 * - In-workspace images are referenced zero-copy via relative POSIX paths.
 * - Hydrating data URLs for LLM requests uses a bounded in-memory LRU cache.
 */
export class WorkspaceAttachmentStore implements AttachmentResolver {
  private readonly maxImageBytes: number;
  private readonly maxCacheEntries: number;
  private readonly maxCacheBytes: number;
  private readonly cache = new Map<string, DataUrlCacheEntry>();
  private cacheBytes = 0;

  constructor(
    private readonly workspace: string,
    options: WorkspaceAttachmentStoreOptions = {},
  ) {
    this.maxImageBytes = options.maxImageBytes ?? MAX_WORKSPACE_IMAGE_BYTES;
    this.maxCacheEntries = options.maxCacheEntries ?? 32;
    this.maxCacheBytes = options.maxCacheBytes ?? 32 * 1024 * 1024;
  }

  private stagedPath(parsed: ParsedAttachmentUri): string {
    return path.join(this.workspace, '.clawminions', 'attachments', parsed.sha256.slice(0, 2), parsed.id);
  }

  private cacheGet(key: string): string | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    // Refresh LRU recency
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.dataUrl;
  }

  private cacheSet(key: string, dataUrl: string): void {
    const bytes = dataUrl.length;
    if (bytes > this.maxCacheBytes) return;
    const prev = this.cache.get(key);
    if (prev) {
      this.cacheBytes -= prev.bytes;
      this.cache.delete(key);
    }
    this.cache.set(key, { dataUrl, bytes });
    this.cacheBytes += bytes;
    while (this.cache.size > this.maxCacheEntries || this.cacheBytes > this.maxCacheBytes) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.cache.get(oldest)!;
      this.cacheBytes -= evicted.bytes;
      this.cache.delete(oldest);
    }
  }

  /** Stage raw image bytes into content-addressed `.clawminions/attachments/<sha2>/<sha256>.<ext>`. */
  async stageBytes(
    bytes: Uint8Array,
    options: { name?: string; caption?: string; mime?: string } = {},
  ): Promise<AttachmentRef> {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
      throw new Error('Attachment image bytes must be non-empty');
    }
    if (bytes.length > this.maxImageBytes) {
      throw new Error(`Image is too large (${bytes.length} bytes; limit ${this.maxImageBytes}). Resize it and try again.`);
    }
    const header = inspectImageHeader(bytes);
    if (!header) {
      throw new Error('Unsupported or invalid image data. Supported formats are PNG, JPEG, GIF, and WebP.');
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const ext = MIME_TO_CANONICAL_EXT[header.mime] ?? header.ext;
    const id = `${sha256}.${ext}`;
    const uri = `${ATTACHMENT_URI_PREFIX}${id}`;
    const parsed = parseAttachmentUri(uri)!;
    const target = this.stagedPath(parsed);
    const dir = path.dirname(target);
    await mkdir(dir, { recursive: true });

    const existing = await stat(target).catch(() => null);
    if (!existing?.isFile()) {
      const tmp = path.join(dir, `.claw-att-${process.pid}-${Date.now()}-${++stageTmpSeq}`);
      try {
        await writeFile(tmp, bytes, { mode: 0o600 });
        try {
          await rename(tmp, target);
        } catch (renameErr) {
          const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
          if (code === 'EEXIST' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'))) {
            // Concurrent write of the same content-addressed sha256 already succeeded.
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

    const name = options.name?.trim() ? path.basename(options.name.trim()) : undefined;
    const caption = options.caption?.trim() || undefined;
    return {
      id,
      kind: 'staged',
      uri,
      mime: header.mime,
      bytes: bytes.length,
      sha256,
      ...(header.width !== undefined ? { width: header.width } : {}),
      ...(header.height !== undefined ? { height: header.height } : {}),
      ...(name ? { name } : {}),
      ...(caption ? { caption } : {}),
    };
  }

  /**
   * Reference an in-workspace image file zero-copy (`kind: 'workspace'`), or stage an external file
   * into `.clawminions/attachments/<sha2>/<sha256>.<ext>` (`kind: 'staged'`).
   */
  async resolveInput(
    inputPath: string,
    options: { caption?: string; signal?: AbortSignal } = {},
  ): Promise<AttachmentRef> {
    if (typeof inputPath !== 'string' || !inputPath.trim()) {
      throw new Error('Attachment path must be a nonempty string');
    }
    const trimmed = inputPath.trim();
    if (isAttachmentUri(trimmed)) {
      const inspected = await this.inspect(trimmed, options.signal);
      if (!inspected) throw new Error(`Attachment not found: ${trimmed}`);
      return options.caption?.trim() ? { ...inspected, caption: options.caption.trim() } : inspected;
    }

    const rootReal = await realpath(this.workspace);
    const resolvedInput = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(rootReal, trimmed);
    const actualPath = await realpath(resolvedInput).catch(error => notFound(error, trimmed));
    const rel = path.relative(rootReal, actualPath);
    const isInsideWorkspace = rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    const isReserved = isInsideWorkspace && rel.split(path.sep).some(isReservedPart);

    if (isInsideWorkspace && !isReserved) {
      const relPosix = rel.split(path.sep).join('/');
      const loaded = await readImageFileChecked(actualPath, relPosix, options.signal, this.maxImageBytes);
      if (!loaded) {
        throw new Error(`Unsupported or invalid image: ${relPosix}. Supported formats are PNG, JPEG, GIF, and WebP.`);
      }
      const sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
      const caption = options.caption?.trim() || undefined;
      return {
        id: `${sha256}.${loaded.header.ext}`,
        kind: 'workspace',
        uri: relPosix,
        mime: loaded.header.mime,
        bytes: loaded.bytes.length,
        sha256,
        ...(loaded.header.width !== undefined ? { width: loaded.header.width } : {}),
        ...(loaded.header.height !== undefined ? { height: loaded.header.height } : {}),
        name: path.basename(relPosix),
        ...(caption ? { caption } : {}),
      };
    }

    // External path (or inside reserved dir passed explicitly by host/user): copy into staged store.
    const loaded = await readImageFileChecked(actualPath, trimmed, options.signal, this.maxImageBytes);
    if (!loaded) {
      throw new Error(`Unsupported or invalid image: ${trimmed}. Supported formats are PNG, JPEG, GIF, and WebP.`);
    }
    return this.stageBytes(loaded.bytes, {
      name: path.basename(actualPath),
      caption: options.caption,
      mime: loaded.header.mime,
    });
  }

  /**
   * Inspect a relative workspace path or `attachment://<sha256>.<ext>` URI.
   * Returns `undefined` when a workspace file is a valid non-image file (e.g. text/code);
   * throws on invalid/malformed `attachment://` URIs, corrupt images, or oversized images.
   */
  async inspect(uri: string, signal?: AbortSignal): Promise<AttachmentRef | undefined> {
    if (typeof uri !== 'string' || !uri.trim()) {
      throw new Error('Attachment path or URI must be a nonempty string');
    }
    const trimmed = uri.trim();
    if (isAttachmentUri(trimmed)) {
      const parsed = parseAttachmentUri(trimmed);
      if (!parsed) {
        throw new Error(`Invalid attachment URI: ${trimmed}. Expected attachment://<64-hex-sha256>.<png|jpg|jpeg|gif|webp>.`);
      }
      const stagedFile = this.stagedPath(parsed);
      const loaded = await readImageFileChecked(stagedFile, trimmed, signal, this.maxImageBytes);
      if (!loaded) {
        throw new Error(`Invalid staged image attachment: ${trimmed}`);
      }
      const sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
      if (sha256 !== parsed.sha256) {
        throw new Error(`Staged attachment integrity mismatch for ${trimmed}`);
      }
      return {
        id: parsed.id,
        kind: 'staged',
        uri: parsed.uri,
        mime: loaded.header.mime,
        bytes: loaded.bytes.length,
        sha256,
        ...(loaded.header.width !== undefined ? { width: loaded.header.width } : {}),
        ...(loaded.header.height !== undefined ? { height: loaded.header.height } : {}),
      };
    }

    const file = await localPath(this.workspace, trimmed);
    const loaded = await readImageFileChecked(file, trimmed, signal, this.maxImageBytes);
    if (!loaded) return undefined;
    const rootReal = await realpath(this.workspace);
    const relPosix = path.relative(rootReal, file).split(path.sep).join('/');
    const sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
    return {
      id: `${sha256}.${loaded.header.ext}`,
      kind: 'workspace',
      uri: relPosix,
      mime: loaded.header.mime,
      bytes: loaded.bytes.length,
      sha256,
      ...(loaded.header.width !== undefined ? { width: loaded.header.width } : {}),
      ...(loaded.header.height !== undefined ? { height: loaded.header.height } : {}),
      name: path.basename(relPosix),
    };
  }

  /** Lazily hydrate an AttachmentRef into a `data:<mime>;base64,...` URL with LRU caching and optional base64 budget check. */
  async toDataUrl(
    ref: AttachmentRef,
    options: { signal?: AbortSignal; maxBase64Bytes?: number } = {},
  ): Promise<string> {
    const cacheKey = `${ref.kind}:${ref.uri}:${ref.sha256}`;
    let dataUrl = this.cacheGet(cacheKey);
    if (!dataUrl) {
      const loaded = await this.loadRefBytes(ref, options.signal);
      dataUrl = `data:${loaded.mime};base64,${Buffer.from(loaded.bytes).toString('base64')}`;
      this.cacheSet(cacheKey, dataUrl);
    }
    if (options.maxBase64Bytes !== undefined && options.maxBase64Bytes > 0) {
      const commaIdx = dataUrl.indexOf(',');
      const b64Bytes = commaIdx >= 0 ? dataUrl.length - commaIdx - 1 : dataUrl.length;
      if (b64Bytes > options.maxBase64Bytes) {
        throw new Error(
          `Image "${ref.name ?? ref.uri}" exceeds provider base64 limit (${b64Bytes} bytes > ${options.maxBase64Bytes} bytes). Resize or compress the image and try again.`,
        );
      }
    }
    return dataUrl;
  }

  /** Read raw image bytes + mime for preview serving (`attachment://...`, bare `<sha256>.<ext>` id, or relative workspace path). */
  async readBytes(
    idOrUri: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mime: string; sha256: string; name?: string } | undefined> {
    if (typeof idOrUri !== 'string' || !idOrUri.trim()) return undefined;
    const trimmed = idOrUri.trim();
    const parsed = parseAttachmentUri(trimmed, true);
    if (parsed) {
      const stagedFile = this.stagedPath(parsed);
      const exists = await stat(stagedFile).catch(() => null);
      if (!exists?.isFile()) return undefined;
      const loaded = await readImageFileChecked(stagedFile, parsed.uri, signal, this.maxImageBytes);
      if (!loaded) return undefined;
      const sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
      if (sha256 !== parsed.sha256) return undefined;
      return { bytes: loaded.bytes, mime: loaded.header.mime, sha256, name: parsed.id };
    }
    if (isAttachmentUri(trimmed)) return undefined;
    let file: string;
    try {
      file = await localPath(this.workspace, trimmed);
    } catch {
      return undefined;
    }
    const exists = await stat(file).catch(() => null);
    if (!exists?.isFile()) return undefined;
    const loaded = await readImageFileChecked(file, trimmed, signal, this.maxImageBytes);
    if (!loaded) return undefined;
    const sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
    return { bytes: loaded.bytes, mime: loaded.header.mime, sha256, name: path.basename(file) };
  }

  private async loadRefBytes(
    ref: AttachmentRef,
    signal?: AbortSignal,
  ): Promise<{ bytes: Buffer; mime: string; sha256: string }> {
    if (ref.kind === 'staged' || isAttachmentUri(ref.uri)) {
      const parsed = parseAttachmentUri(ref.uri);
      if (!parsed) {
        throw new Error(`Invalid staged attachment URI: ${ref.uri}`);
      }
      const loaded = await readImageFileChecked(this.stagedPath(parsed), ref.uri, signal, this.maxImageBytes);
      if (!loaded) throw new Error(`Attachment not found or invalid: ${ref.uri}`);
      const sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
      if (sha256 !== parsed.sha256) {
        throw new Error(`Staged attachment integrity mismatch for ${ref.uri}`);
      }
      return { bytes: loaded.bytes, mime: loaded.header.mime, sha256 };
    }
    const file = await localPath(this.workspace, ref.uri);
    const loaded = await readImageFileChecked(file, ref.uri, signal, this.maxImageBytes);
    if (!loaded) throw new Error(`Image not found or invalid: ${ref.uri}`);
    const sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
    return { bytes: loaded.bytes, mime: loaded.header.mime, sha256 };
  }
}

export function createAttachmentStore(
  workspace: string,
  options?: WorkspaceAttachmentStoreOptions,
): WorkspaceAttachmentStore {
  return new WorkspaceAttachmentStore(workspace, options);
}
