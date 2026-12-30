/**
 * Zero-dependency Web API image normalization & pre-upload resizing (`createImageBitmap` + `<canvas>`).
 *
 * Shared by Desktop (`desktop/src/`) and Mobile (`mobile/src/` via `@desktop-lib/imageResize`).
 * - Leaves animated GIFs untouched unless they exceed the 8 MiB hard limit.
 * - Downscales oversized photos (> 2000px longest side or > 3.5 MiB) before staging/upload
 *   so provider wire budgets (e.g. Anthropic 5 MiB base64 ceiling) are never exceeded.
 */

export const MAX_IMAGE_FILE_BYTES = 8 * 1024 * 1024;
export const TARGET_IMAGE_BYTES = Math.floor(3.5 * 1024 * 1024);
export const MAX_IMAGE_DIMENSION = 2000;

export const SUPPORTED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

export interface PreparedImagePayload {
  bytes: Uint8Array;
  blob: Blob;
  mime: string;
  name: string;
  width?: number;
  height?: number;
  resized: boolean;
}

export function formatAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

export function inferMimeFromFilename(name: string): string | undefined {
  const lower = name.trim().toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  return undefined;
}

function replaceExtension(name: string, nextMime: string): string {
  const ext = nextMime === 'image/jpeg'
    ? '.jpg'
    : nextMime === 'image/webp'
      ? '.webp'
      : nextMime === 'image/gif'
        ? '.gif'
        : '.png';
  const base = name.replace(/\.[a-z0-9]{2,5}$/i, '') || 'image';
  return `${base}${ext}`;
}

async function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality?: number): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('无法编码图片数据'));
      },
      mime,
      quality,
    );
  });
}

/**
 * Inspect and optionally downscale/compress an image `File` or `Blob` using native browser APIs.
 */
export async function prepareImageForUpload(
  file: Blob,
  options: {
    name?: string;
    maxDimension?: number;
    targetBytes?: number;
    hardLimitBytes?: number;
  } = {},
): Promise<PreparedImagePayload> {
  const maxDim = options.maxDimension ?? MAX_IMAGE_DIMENSION;
  const targetBytes = options.targetBytes ?? TARGET_IMAGE_BYTES;
  const hardLimit = options.hardLimitBytes ?? MAX_IMAGE_FILE_BYTES;
  const rawName = options.name || (file instanceof File && file.name ? file.name : 'pasted-image.png');
  const rawMime = (file.type || inferMimeFromFilename(rawName) || 'image/png').toLowerCase();

  // Preserve GIFs untouched (avoid flattening animations on <canvas>) unless above hard ceiling
  if (rawMime === 'image/gif') {
    if (file.size > hardLimit) {
      throw new Error(`GIF 图片过大（${formatAttachmentBytes(file.size)}，上限 8 MB），请压缩后再试`);
    }
    const buf = await file.arrayBuffer();
    return {
      bytes: new Uint8Array(buf),
      blob: file,
      mime: 'image/gif',
      name: rawName,
      resized: false,
    };
  }

  const canUseDomCanvas = typeof document !== 'undefined' && typeof createImageBitmap === 'function';
  if (!canUseDomCanvas) {
    if (file.size > hardLimit) {
      throw new Error(`图片过大（${formatAttachmentBytes(file.size)}，上限 8 MB）`);
    }
    const buf = await file.arrayBuffer();
    return {
      bytes: new Uint8Array(buf),
      blob: file,
      mime: SUPPORTED_IMAGE_MIMES.has(rawMime) ? rawMime : 'image/png',
      name: rawName,
      resized: false,
    };
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`无法解析图片文件“${rawName}”，请使用 PNG、JPEG、GIF 或 WebP 格式`);
  }

  try {
    const origW = bitmap.width;
    const origH = bitmap.height;
    const needsResize =
      origW > maxDim
      || origH > maxDim
      || file.size > targetBytes
      || !SUPPORTED_IMAGE_MIMES.has(rawMime);

    if (!needsResize && file.size <= hardLimit) {
      const buf = await file.arrayBuffer();
      return {
        bytes: new Uint8Array(buf),
        blob: file,
        mime: rawMime,
        name: rawName,
        width: origW,
        height: origH,
        resized: false,
      };
    }

    const scale = Math.min(1, maxDim / Math.max(origW, origH, 1));
    let targetW = Math.max(1, Math.round(origW * scale));
    let targetH = Math.max(1, Math.round(origH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持 Canvas 2D 图像处理');
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);

    // Prefer WebP or JPEG for photographic compression; keep PNG if original was PNG and fits easily
    let outMime = rawMime === 'image/png' && file.size <= targetBytes ? 'image/png' : 'image/webp';
    let blob = await canvasToBlob(canvas, outMime, outMime === 'image/png' ? undefined : 0.86);
    if (outMime === 'image/webp' && blob.type !== 'image/webp') {
      outMime = 'image/jpeg';
      blob = await canvasToBlob(canvas, outMime, 0.86);
    }
    if (blob.size > targetBytes && outMime === 'image/png') {
      outMime = 'image/jpeg';
      blob = await canvasToBlob(canvas, outMime, 0.86);
    }

    // Step down quality / dimensions if still above targetBytes
    for (const quality of [0.76, 0.64]) {
      if (blob.size <= targetBytes) break;
      outMime = blob.type === 'image/webp' ? 'image/webp' : 'image/jpeg';
      blob = await canvasToBlob(canvas, outMime, quality);
    }
    if (blob.size > hardLimit) {
      targetW = Math.max(1, Math.round(targetW * 0.72));
      targetH = Math.max(1, Math.round(targetH * 0.72));
      canvas.width = targetW;
      canvas.height = targetH;
      ctx.drawImage(bitmap, 0, 0, targetW, targetH);
      outMime = 'image/jpeg';
      blob = await canvasToBlob(canvas, outMime, 0.72);
    }
    if (blob.size > hardLimit) {
      throw new Error(`图片压缩后仍超过 8 MB（${formatAttachmentBytes(blob.size)}），请裁剪后再试`);
    }

    const finalMime = SUPPORTED_IMAGE_MIMES.has(blob.type) ? blob.type : outMime;
    const buf = await blob.arrayBuffer();
    return {
      bytes: new Uint8Array(buf),
      blob,
      mime: finalMime,
      name: replaceExtension(rawName, finalMime),
      width: targetW,
      height: targetH,
      resized: true,
    };
  } finally {
    bitmap.close?.();
  }
}

export function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}
