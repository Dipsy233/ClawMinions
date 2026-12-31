import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { AttachmentRef, AttachmentResolver } from '../../core/types/index.js';
import { hasSupportedImageExtension } from '../../platform/index.js';
import { hasBinaryControls, isAttachmentHandle } from '../../shared/attachment.js';
import { SUPPORTED_EXT_TO_MIME } from '../../shared/image-ext.js';
import { notFound, resolveLocalPath } from '../../workspace/index.js';
import { attachmentBucket, cleanName, readChecked, storedName, storeFile } from './storage.js';

export { hasSupportedImageExtension };

export const MAX_WORKSPACE_IMAGE_BYTES = 8 * 1024 * 1024;
export const ATTACHMENT_URI_PREFIX = 'attachment://';
const ATTACHMENT_ID_RE = /^([0-9a-f]{64})\.(png|jpg|jpeg|gif|webp|txt)$/;
const TEXT_MIME = 'text/plain';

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
  const mime = ext === 'txt' ? TEXT_MIME : SUPPORTED_EXT_TO_MIME[ext];
  if (!mime) return undefined;
  const id = `${sha256}.${ext}`;
  return { id, sha256, ext, mime, uri: `${ATTACHMENT_URI_PREFIX}${id}` };
}

export function isAttachmentUri(input: string): boolean {
  return typeof input === 'string' && input.trim().startsWith(ATTACHMENT_URI_PREFIX);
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

function normalizeInput(input: string): string {
  if (typeof input !== 'string' || !input.trim()) throw new Error('Attachment path or URI must be a nonempty string');
  return input.trim();
}

function isStagedAddress(input: string): boolean {
  return isAttachmentUri(input) || input.startsWith('att:');
}

async function stagedLocation(workspace: string, input: string, signal?: AbortSignal) {
  if (isAttachmentHandle(input)) {
    const prefix = input.slice(4);
    const dir = await attachmentBucket(workspace, prefix);
    let match: ParsedAttachmentUri | undefined;
    for await (const entry of await opendir(dir)) {
      signal?.throwIfAborted();
      if (!entry.name.startsWith(prefix) || !ATTACHMENT_ID_RE.test(entry.name)) continue;
      if (match) throw new Error(`Ambiguous attachment handle: ${input}. Use the full attachment:// URI.`);
      match = parseAttachmentUri(entry.name, true);
    }
    if (!match) throw new Error(`Attachment not found: ${input}`);
    return { parsed: match, file: path.join(dir, match.id) };
  }
  const parsed = parseAttachmentUri(input);
  if (!parsed) throw new Error(`Invalid attachment URI: ${input}`);
  const dir = await attachmentBucket(workspace, parsed.sha256);
  return { parsed, file: path.join(dir, parsed.id) };
}

function invalidImage(display: string) {
  return new Error(`Unsupported or invalid image: ${display}. Supported formats are PNG, JPEG, GIF, and WebP.`);
}

/** Stored images need a dimension-bearing header, not just a magic prefix. Text is never inferred from a broken image. */
function snapshotImage(bytes: Buffer, name: string | undefined, allowText: boolean): ImageHeaderInfo | undefined {
  const image = inspectImageHeader(bytes);
  if (image?.width && image.height) return image;
  if (image || !allowText || (name && hasSupportedImageExtension(name))) throw invalidImage(name ?? 'attachment');
  if (!isUtf8(bytes) || hasBinaryControls(bytes.toString('utf8'))) {
    throw new Error('Unsupported binary attachment. Expected a PNG, JPEG, GIF, WebP or UTF-8 text file.');
  }
  return undefined;
}

function describe(bytes: Buffer, image?: ImageHeaderInfo) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return {
    id: `${sha256}.${image?.ext ?? 'txt'}`, sha256, bytes: bytes.length, mime: image?.mime ?? TEXT_MIME,
    ...(image?.width !== undefined ? { width: image.width } : {}),
    ...(image?.height !== undefined ? { height: image.height } : {}),
  };
}

/** Message labels never overwrite the stored basename for other senders of the same content. */
function withLabels(ref: AttachmentRef, options: { name?: string; caption?: string }): AttachmentRef {
  const name = cleanName(options.name);
  const caption = options.caption?.trim();
  return { ...ref, ...(name ? { name } : {}), ...(caption ? { caption } : {}) };
}

interface DataUrlCacheEntry {
  dataUrl: string;
  bytes: number;
}

export interface WorkspaceAttachmentStoreOptions {
  /** Per-file limit for workspace images and staged image or UTF-8 attachments. */
  maxImageBytes?: number;
  maxCacheEntries?: number;
  maxCacheBytes?: number;
}

/** Explicit delivery snapshots files by content; ordinary workspace image inspection remains zero-copy. */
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

  private async loadStaged(input: string, signal?: AbortSignal, withName = true) {
    signal?.throwIfAborted();
    const { parsed, file } = await stagedLocation(this.workspace, input, signal);
    const bytes = await readChecked(file, input, this.maxImageBytes, signal);
    if (!bytes) throw new Error(`Invalid staged attachment: ${input}`);
    const image = snapshotImage(bytes, parsed.id, parsed.mime === TEXT_MIME);
    const info = describe(bytes, image);
    if (info.sha256 !== parsed.sha256 || info.mime !== parsed.mime) {
      throw new Error(`Staged attachment integrity mismatch for ${input}`);
    }
    const name = withName ? await storedName(file) : undefined;
    signal?.throwIfAborted();
    const ref: AttachmentRef = { ...info, kind: 'staged', id: parsed.id, uri: parsed.uri, ...(name ? { name } : {}) };
    return { ref, bytes };
  }

  /** Only staged addresses are readable here; local paths must go through workspace policy. */
  async open(input: string, signal?: AbortSignal): Promise<{ ref: AttachmentRef; bytes: Uint8Array }> {
    return this.loadStaged(normalizeInput(input), signal);
  }

  private async workspaceImage(input: string, signal?: AbortSignal) {
    const { root, target, resolved } = await resolveLocalPath(this.workspace, input);
    const bytes = await readChecked(resolved, input, this.maxImageBytes, signal, probe => {
      if (inspectImageHeader(probe)) return true;
      if (hasSupportedImageExtension(input)) throw invalidImage(input);
      return false;
    });
    if (!bytes) return undefined;
    const image = inspectImageHeader(bytes);
    if (!image) throw invalidImage(input);
    const uri = path.relative(root, target).split(path.sep).join('/');
    const ref: AttachmentRef = { ...describe(bytes, image), kind: 'workspace', uri, name: path.basename(uri) };
    return { ref, bytes };
  }

  private async stage(
    bytes: Buffer, name: string | undefined, allowText: boolean, signal?: AbortSignal,
  ): Promise<AttachmentRef> {
    const info = describe(bytes, snapshotImage(bytes, name, allowText));
    const label = cleanName(name);
    await storeFile(this.workspace, info.id, bytes, label, signal);
    return { ...info, kind: 'staged', uri: `${ATTACHMENT_URI_PREFIX}${info.id}`, ...(label ? { name: label } : {}) };
  }

  /** Stage raw host-provided image bytes. Never retain a mutable view of the caller's buffer across awaits. */
  async stageBytes(
    bytes: Uint8Array,
    options: { name?: string; caption?: string; mime?: string } = {},
  ): Promise<AttachmentRef> {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new Error('Attachment image bytes must be non-empty');
    if (bytes.length > this.maxImageBytes) {
      throw new Error(`Image is too large (${bytes.length} bytes; limit ${this.maxImageBytes}). Resize it and try again.`);
    }
    return withLabels(await this.stage(Buffer.from(bytes), options.name, false), options);
  }

  /** Trusted host input may reference external image paths. Model tools must use snapshot instead. */
  async resolveInput(
    inputPath: string,
    options: { name?: string; caption?: string; signal?: AbortSignal } = {},
  ): Promise<AttachmentRef> {
    const input = normalizeInput(inputPath);
    if (isStagedAddress(input)) return withLabels((await this.loadStaged(input, options.signal)).ref, options);
    const file = await realpath(path.resolve(this.workspace, input)).catch(error => notFound(error, input));
    const bytes = await readChecked(file, input, this.maxImageBytes, options.signal);
    if (!bytes) throw invalidImage(input);
    return withLabels(await this.stage(bytes, path.basename(file), false, options.signal), options);
  }

  /** Fix the exact bytes delivered by send. Staged references are validated, never copied again. */
  async snapshot(inputPath: string, signal?: AbortSignal): Promise<AttachmentRef> {
    signal?.throwIfAborted();
    const input = normalizeInput(inputPath);
    if (isStagedAddress(input)) return (await this.loadStaged(input, signal)).ref;
    if (path.win32.parse(input).root) throw new Error('Attachment paths must be relative to the workspace');
    const { resolved } = await resolveLocalPath(this.workspace, input);
    const bytes = await readChecked(resolved, input, this.maxImageBytes, signal);
    if (!bytes) throw new Error(`Expected a regular attachment file: ${input}`);
    return this.stage(bytes, path.basename(input), true, signal);
  }

  /** Workspace inspection never stages a file or returns text. Explicit staged references may also resolve to text. */
  async inspect(uri: string, signal?: AbortSignal): Promise<AttachmentRef | undefined> {
    const input = normalizeInput(uri);
    if (isStagedAddress(input)) return (await this.loadStaged(input, signal)).ref;
    return (await this.workspaceImage(input, signal))?.ref;
  }

  /** Lazily hydrate an AttachmentRef into a `data:<mime>;base64,...` URL with LRU caching and optional base64 budget check. */
  async toDataUrl(
    ref: AttachmentRef,
    options: { signal?: AbortSignal; maxBase64Bytes?: number } = {},
  ): Promise<string> {
    options.signal?.throwIfAborted();
    if (!ref.mime.startsWith('image/')) throw invalidImage(ref.uri);
    const cacheKey = `${ref.kind}:${ref.uri}:${ref.sha256}`;
    let dataUrl = this.cacheGet(cacheKey);
    if (!dataUrl) {
      const loaded = ref.kind === 'staged' || isStagedAddress(ref.uri)
        ? await this.loadStaged(ref.uri, options.signal, false)
        : await this.workspaceImage(ref.uri, options.signal);
      if (!loaded || !loaded.ref.mime.startsWith('image/')) throw invalidImage(ref.uri);
      if (loaded.ref.sha256 !== ref.sha256) {
        throw new Error(`Attachment changed since it was read: ${ref.uri}. Read it again to refresh the reference.`);
      }
      dataUrl = `data:${loaded.ref.mime};base64,${loaded.bytes.toString('base64')}`;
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

  /** Only staged references may expose text. Workspace previews remain image-only. */
  async readBytes(
    idOrUri: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mime: string; sha256: string; name?: string } | undefined> {
    if (typeof idOrUri !== 'string' || !idOrUri.trim()) return undefined;
    const input = idOrUri.trim();
    const parsed = parseAttachmentUri(input, true);
    try {
      const loaded = parsed || isStagedAddress(input)
        ? await this.loadStaged(parsed?.uri ?? input, signal)
        : await this.workspaceImage(input, signal);
      if (!loaded) return undefined;
      const { bytes, ref } = loaded;
      return { bytes, mime: ref.mime, sha256: ref.sha256, name: ref.name ?? ref.id };
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  }
}

export function createAttachmentStore(
  workspace: string,
  options?: WorkspaceAttachmentStoreOptions,
): WorkspaceAttachmentStore {
  return new WorkspaceAttachmentStore(workspace, options);
}
