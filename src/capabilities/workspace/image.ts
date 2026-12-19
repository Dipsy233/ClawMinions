import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { CapabilityContentResult } from '../../core/types/index.js';
import { checkAbort, notFound } from './text.js';

export const MAX_WORKSPACE_IMAGE_BYTES = 8 * 1024 * 1024;

const IMAGE_SIGNATURES: Array<{ mimeType: string; extensions: string[]; matches: (header: Buffer) => boolean }> = [
  { mimeType: 'image/png', extensions: ['.png'], matches: header => header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mimeType: 'image/jpeg', extensions: ['.jpg', '.jpeg'], matches: header => header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff },
  { mimeType: 'image/gif', extensions: ['.gif'], matches: header => header.subarray(0, 6).toString('ascii') === 'GIF87a' || header.subarray(0, 6).toString('ascii') === 'GIF89a' },
  { mimeType: 'image/webp', extensions: ['.webp'], matches: header => header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'WEBP' },
];

export async function readWorkspaceImage(filePath: string, displayPath: string, signal: AbortSignal): Promise<{ result: CapabilityContentResult; digest: string } | undefined> {
  checkAbort(signal);
  const handle = await open(filePath, 'r').catch(error => notFound(error, displayPath));
  try {
    const info = await handle.stat();
    if (!info.isFile()) return undefined;
    const header = Buffer.alloc(12);
    const { bytesRead: headerLength } = await handle.read(header, 0, header.length, 0);
    const imageHeader = header.subarray(0, headerLength);
    checkAbort(signal);
    const format = IMAGE_SIGNATURES.find(candidate => candidate.matches(imageHeader));
    if (!format) {
      const lowerPath = displayPath.toLowerCase();
      if (IMAGE_SIGNATURES.some(candidate => candidate.extensions.some(ext => lowerPath.endsWith(ext)))) {
        throw new Error(`Unsupported or invalid image: ${displayPath}. Supported formats are PNG, JPEG, GIF, and WebP.`);
      }
      return undefined;
    }
    if (info.size > MAX_WORKSPACE_IMAGE_BYTES) {
      throw new Error(`Image is too large to read (${info.size} bytes; limit ${MAX_WORKSPACE_IMAGE_BYTES}): ${displayPath}. Resize it and try again.`);
    }
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      checkAbort(signal);
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    const extra = Buffer.alloc(1);
    const { bytesRead: extraBytes } = await handle.read(extra, 0, 1, info.size);
    checkAbort(signal);
    if (offset !== bytes.length || extraBytes > 0) throw new Error(`Image changed while being read: ${displayPath}. Retry the read.`);
    const dataUrl = `data:${format.mimeType};base64,${bytes.toString('base64')}`;
    const sizeKb = Math.ceil(bytes.length / 1024);
    return {
      digest: createHash('sha256').update(bytes).digest('hex'),
      result: {
        kind: 'content',
        content: `Image read from ${displayPath} (${format.mimeType}, ${sizeKb} KiB).`,
        contentParts: [
          { type: 'text', text: `Image content from workspace file ${displayPath}.` },
          { type: 'image_url', image_url: { url: dataUrl, detail: 'auto' } },
        ],
      },
    };
  } finally {
    await handle.close();
  }
}
