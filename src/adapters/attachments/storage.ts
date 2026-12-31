import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { notFound, WORKSPACE_STATE_DIR } from '../../workspace/index.js';

async function infoIfPresent(file: string) {
  return lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

/** Only validated hex prefixes reach here. Never create or follow a link inside runtime storage. */
export async function attachmentBucket(workspace: string, prefix: string, create = false): Promise<string> {
  let dir = await realpath(workspace);
  for (const part of [WORKSPACE_STATE_DIR, 'attachments', prefix.slice(0, 2)]) {
    dir = path.join(dir, part);
    let info = await infoIfPresent(dir);
    if (!info && create) {
      await mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      info = await lstat(dir);
    }
    if (!info) throw new Error(`Attachment not found: ${prefix}`);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Attachment storage must be a real directory, not a symlink');
  }
  return dir;
}

/** Probe workspace files before allocating: ordinary text reads must not pay for a second full read. */
export async function readChecked(
  file: string, display: string, maxBytes: number, signal?: AbortSignal,
  acceptProbe?: (probe: Buffer) => boolean,
): Promise<Buffer | undefined> {
  signal?.throwIfAborted();
  const entry = await lstat(file).catch(error => notFound(error, display));
  if (entry.isSymbolicLink()) throw new Error(`Cannot read attachment through a symlink: ${display}`);
  if (!entry.isFile()) return undefined;
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(file, flags).catch(error => notFound(error, display));
  try {
    const info = await handle.stat();
    if (!info.isFile()) return undefined;
    if (acceptProbe) {
      const probe = Buffer.alloc(Math.min(info.size, 64));
      if (probe.length) await handle.read(probe, 0, probe.length, 0);
      signal?.throwIfAborted();
      if (!acceptProbe(probe)) return undefined;
    }
    if (info.size > maxBytes) {
      throw new Error(`${acceptProbe ? 'Image' : 'Attachment'} is too large to read (${info.size} bytes; limit ${maxBytes}): ${display}.`);
    }
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const { bytesRead: extra } = await handle.read(Buffer.alloc(1), 0, 1, info.size);
    signal?.throwIfAborted();
    if (offset !== bytes.length || extra) throw new Error(`Attachment changed while being read: ${display}. Retry the read.`);
    return bytes;
  } finally {
    await handle.close();
  }
}

/** A label is display-only, never a path. Treat sidecars as untrusted, including those written on another OS. */
export function cleanName(value: unknown): string | undefined {
  if (typeof value !== 'string' || /^data:/i.test(value.trim())) return undefined;
  const name = path.win32.basename(value).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '').trim().slice(0, 255);
  return name && name !== '.' && name !== '..' && !/^data:/i.test(name) ? name : undefined;
}

export async function storedName(file: string): Promise<string | undefined> {
  try {
    const data = await readChecked(`${file}.json`, 'attachment name', 2048);
    return data && cleanName(JSON.parse(data.toString('utf8'))?.name);
  } catch {
    return undefined; // Legacy blobs and damaged/unsafe optional metadata remain readable.
  }
}

/** Atomic content-addressed blobs, with the first available basename only. Captions belong to individual messages. */
export async function storeFile(
  workspace: string, id: string, bytes: Buffer, name?: string, signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const dir = await attachmentBucket(workspace, id, true);
  const target = path.join(dir, id);
  async function verifyExisting() {
    const existing = await readChecked(target, id, bytes.length, signal);
    if (!existing?.equals(bytes)) throw new Error(`Staged attachment integrity mismatch for ${id}`);
  }
  if (await infoIfPresent(target)) {
    await verifyExisting();
  } else {
    const tmp = path.join(dir, `.claw-att-${randomUUID()}`);
    try {
      await writeFile(tmp, bytes, { mode: 0o600, flag: 'wx', signal });
      signal?.throwIfAborted();
      await rename(tmp, target).catch(async error => {
        // A concurrent writer of the same digest may have won the race on Windows.
        if (!(await infoIfPresent(target))) throw error;
        await verifyExisting();
      });
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }
  if (name) {
    await writeFile(`${target}.json`, JSON.stringify({ name }), { mode: 0o600, flag: 'wx' })
      .catch(error => { if (error.code !== 'EEXIST') throw error; });
  }
  signal?.throwIfAborted();
}
