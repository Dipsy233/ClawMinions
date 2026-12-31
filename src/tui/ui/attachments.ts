import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { hasSupportedImageExtension } from '../../platform/index.js';
import type { AttachmentRef } from '../../core/types/index.js';
import type { AttachmentView } from '../../presentation/view/index.js';

const execFileAsync = promisify(execFile);

export type AttachmentLike = Pick<AttachmentView, 'id' | 'kind' | 'uri' | 'mime' | 'bytes' | 'width' | 'height' | 'name' | 'caption'>;

export function formatAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

/** Format an attachment chip concisely, e.g. `[image #1: screenshot.png (1280x720, 84 KiB)]`. */
export function formatAttachmentChip(att: AttachmentLike, index?: number): string {
  const label = att.name?.trim()
    || (att.kind === 'workspace' ? basename(att.uri) : att.id.slice(0, 12));
  const type = att.mime === 'text/plain' ? 'text' : 'image';
  const dims = type === 'image' && att.width && att.height ? `${att.width}x${att.height}, ` : '';
  const size = formatAttachmentBytes(att.bytes);
  const prefix = index !== undefined ? `${type} #${index + 1}` : type;
  return `[${prefix}: ${label} (${dims}${size})]`;
}

export function formatAttachmentChipsLine(attachments: readonly AttachmentLike[]): string {
  return attachments.map((a, idx) => formatAttachmentChip(a, idx)).join(' ');
}

/** Unwrap surrounding quotes, `file://` URLs, or backslash-escaped spaces from a dropped/typed file path. */
export function normalizeDroppedImagePath(raw: string): string {
  let s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (s.toLowerCase().startsWith('file://')) {
    try {
      s = fileURLToPath(s);
    } catch {
      /* keep raw */
    }
  } else if (process.platform !== 'win32' && s.includes('\\ ')) {
    s = s.replace(/\\ /g, ' ');
  }
  return s;
}

/**
 * Detect when a pasted terminal chunk is a single existing local image path (e.g. terminal drag-and-drop).
 * Returns the normalized path if it exists and has a supported image extension, otherwise `undefined`
 * so normal text paste proceeds untouched.
 */
export function detectDroppedImagePath(pastedText: string, workspace?: string): string | undefined {
  if (!pastedText || pastedText.includes('\n') || pastedText.length > 1024) return undefined;
  const candidate = normalizeDroppedImagePath(pastedText);
  if (!candidate || !hasSupportedImageExtension(candidate)) return undefined;
  if (existsSync(candidate)) return candidate;
  if (workspace) {
    const inWs = join(workspace, candidate);
    if (existsSync(inWs)) return inWs;
  }
  return undefined;
}

export interface ClipboardImageResult {
  bytes?: Uint8Array;
  path?: string;
  name?: string;
  mime?: string;
}

/**
 * Best-effort OS-native clipboard image reader (zero external npm dependencies):
 * - Windows: PowerShell `Get-Clipboard -Format Image` (or Clipboard FileDropList image path)
 * - macOS: `pngpaste` if installed, falling back to `osascript` (`«class PNGf»` / `TIFF`)
 * - Linux: `wl-paste` (Wayland) or `xclip` (X11)
 */
export async function readClipboardImage(options: { timeoutMs?: number } = {}): Promise<ClipboardImageResult | undefined> {
  const timeout = options.timeoutMs ?? 6000;
  const tempDir = await mkdtemp(join(tmpdir(), 'claw-clip-'));
  const outPng = join(tempDir, 'clipboard.png');
  try {
    if (process.platform === 'win32') {
      const psScript = [
        '$ErrorActionPreference = "Stop"',
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type -AssemblyName System.Drawing',
        'if ([System.Windows.Forms.Clipboard]::ContainsImage()) {',
        '  $img = [System.Windows.Forms.Clipboard]::GetImage()',
        '  if ($null -ne $img) {',
        '    $img.Save($args[0], [System.Drawing.Imaging.ImageFormat]::Png)',
        '    $img.Dispose()',
        '    Write-Output "SAVED"',
        '    exit 0',
        '  }',
        '}',
        'if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {',
        '  $files = [System.Windows.Forms.Clipboard]::GetFileDropList()',
        '  if ($files.Count -gt 0) { Write-Output ("FILE:" + $files[0]); exit 0 }',
        '}',
      ].join('; ');
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript, outPng],
        { timeout, windowsHide: true },
      );
      const line = stdout.trim().split(/\r?\n/).pop()?.trim() ?? '';
      if (line === 'SAVED' && existsSync(outPng)) {
        const buf = await readFile(outPng);
        if (buf.length > 0) return { bytes: new Uint8Array(buf), name: 'clipboard.png', mime: 'image/png' };
      }
      if (line.startsWith('FILE:')) {
        const filePath = line.slice('FILE:'.length).trim();
        if (filePath && hasSupportedImageExtension(filePath) && existsSync(filePath)) {
          return { path: filePath, name: basename(filePath) };
        }
      }
      return undefined;
    }

    if (process.platform === 'darwin') {
      try {
        await execFileAsync('pngpaste', [outPng], { timeout });
        if (existsSync(outPng)) {
          const buf = await readFile(outPng);
          if (buf.length > 0) return { bytes: new Uint8Array(buf), name: 'clipboard.png', mime: 'image/png' };
        }
      } catch {
        /* fallback to osascript */
      }
      const osa = [
        'on run argv',
        '  set outPath to item 1 of argv',
        '  try',
        '    set imgData to the clipboard as «class PNGf»',
        '  on error',
        '    return "NONE"',
        '  end try',
        '  set fp to open for access POSIX file outPath with write permission',
        '  set eof fp to 0',
        '  write imgData to fp',
        '  close access fp',
        '  return "SAVED"',
        'end run',
      ].join('\n');
      const { stdout } = await execFileAsync('osascript', ['-e', osa, outPng], { timeout }).catch(() => ({ stdout: '' }));
      if (stdout.trim() === 'SAVED' && existsSync(outPng)) {
        const buf = await readFile(outPng);
        if (buf.length > 0) return { bytes: new Uint8Array(buf), name: 'clipboard.png', mime: 'image/png' };
      }
      return undefined;
    }

    // Linux / Wayland / X11
    if (process.env.WAYLAND_DISPLAY) {
      const typesOut = await execFileAsync('wl-paste', ['--list-types'], { timeout }).then(r => r.stdout).catch(() => '');
      const mime = ['image/png', 'image/webp', 'image/jpeg', 'image/gif'].find(m => typesOut.includes(m));
      if (mime) {
        const { stdout } = await execFileAsync('wl-paste', ['--no-newline', '--type', mime], {
          timeout,
          encoding: 'buffer',
          maxBuffer: 12 * 1024 * 1024,
        });
        if (stdout.length > 0) {
          const ext = mime.split('/')[1] ?? 'png';
          return { bytes: new Uint8Array(stdout), name: `clipboard.${ext}`, mime };
        }
      }
    }
    if (process.env.DISPLAY) {
      const targetsOut = await execFileAsync('xclip', ['-selection', 'clipboard', '-t', 'TARGETS', '-o'], { timeout })
        .then(r => r.stdout)
        .catch(() => '');
      const mime = ['image/png', 'image/webp', 'image/jpeg', 'image/gif'].find(m => targetsOut.includes(m));
      if (mime) {
        const { stdout } = await execFileAsync('xclip', ['-selection', 'clipboard', '-t', mime, '-o'], {
          timeout,
          encoding: 'buffer',
          maxBuffer: 12 * 1024 * 1024,
        });
        if (stdout.length > 0) {
          const ext = mime.split('/')[1] ?? 'png';
          return { bytes: new Uint8Array(stdout), name: `clipboard.${ext}`, mime };
        }
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function stageClipboardAttachment(
  stage: (input: { path?: string; bytes?: Uint8Array; name?: string; mime?: string; caption?: string }) => Promise<AttachmentRef>,
  reader: () => Promise<ClipboardImageResult | undefined> = () => readClipboardImage(),
): Promise<AttachmentRef | undefined> {
  const clip = await reader();
  if (!clip) return undefined;
  if (clip.bytes && clip.bytes.length > 0) {
    return stage({ bytes: clip.bytes, name: clip.name ?? 'clipboard.png', mime: clip.mime });
  }
  if (clip.path) {
    return stage({ path: clip.path, name: clip.name });
  }
  return undefined;
}
