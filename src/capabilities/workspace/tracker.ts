import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';

const HASH_LIMIT = 16 * 1024 * 1024;

export interface WorkspaceSliceRef {
  path: string;
  startLine?: number;
  endLine?: number;
}

interface TrackedFile {
  version: number;
  lastWriter: string;
  relPath: string;
  diskDigest?: string | null;
  seenBy: Map<string, number>;
  seenDigest: Map<string, string | null>;
  /** A write is a CAS observation but does not deliver image content to the writer. */
  readBy: Set<string>;
}

interface ReadSliceRecord {
  startLine: number;
  endLine: number;
  actualEndLine: number;
  digest: string;
  truncated: boolean;
}

export async function fingerprint(filePath: string, signal?: AbortSignal, displayPath = filePath): Promise<{ digest: string | null; bytes?: Buffer }> {
  signal?.throwIfAborted();
  try {
    const info = await stat(filePath);
    signal?.throwIfAborted();
    if (!info.isFile()) throw new Error(`Cannot read ${info.isDirectory() ? 'directory' : 'non-file'} "${displayPath}"; pass a file path.`);
    if (info.size > HASH_LIMIT) return { digest: `stat:${info.size}:${info.mtimeMs}` };
    const bytes = await readFile(filePath, { signal });
    return { digest: createHash('sha256').update(bytes).digest('hex'), bytes };
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { digest: null };
  }
}

/** Compute a fast content digest (SHA-256 up to 16 MiB, stat fingerprint above, null when absent). */
export async function computeFileDigest(filePath: string, signal?: AbortSignal): Promise<string | null> {
  return (await fingerprint(filePath, signal)).digest;
}

/** Keep post-write CAS in the same digest domain as the next disk fingerprint. */
export async function digestAfterWrite(filePath: string, text: string, bytes = Buffer.byteLength(text)): Promise<string | null> {
  return bytes > HASH_LIMIT ? computeFileDigest(filePath) : createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface WorkspaceTrackerPort {
  getDiskDigest(resolvedPath: string): string | null | undefined;
  recordReadSlice(
    resolvedPath: string,
    minionId: string,
    startLine: number,
    endLine: number,
    actualEndLine: number,
    digest: string | null,
    truncated: boolean,
  ): void;
  findUnchangedSlice(
    resolvedPath: string,
    minionId: string,
    startLine: number,
    endLine: number,
    currentDigest: string | null,
  ): { actualEndLine: number } | undefined;
  hasSeenDigest(resolvedPath: string, minionId: string, currentDigest: string | null | undefined): boolean;
  clearMinionReads(minionId: string): void;
  resetPaths(resolvedPaths: string[]): void;
  recordRead(resolvedPath: string, minionId: string, diskDigest?: string | null): void;
  assertFreshForWrite(
    resolvedPath: string,
    rawPath: string,
    minionId: string,
    onConflict?: (info: { path: string; lastWriter: string; expectedVersion: number; actualVersion: number }) => void,
    currentDiskDigest?: string | null,
    formatActor?: (id: string) => string,
  ): void;
  recordWrite(resolvedPath: string, relPath: string, minionId: string, diskDigest?: string | null): void;
  recordDelete(resolvedPath: string, relPath: string, minionId: string): void;
  touchedFiles(minionId: string): string[];
  allTouchedFiles(): string[];
  hydrateTouched(snapshot?: unknown): void;
  resetConflicts(): void;
}

/**
 * Lightweight per-run workspace tracker providing:
 * 1. Optimistic conflict detection (CAS): blocks silent clobbering when another minion, workspace.shell, or external editor modified a file after you last read it.
 * 2. Objective touched-file records per minion (including workspace.shell file creations/edits) for coordinator settlement & handoff summaries.
 * 3. Per-minion unchanged read-slice deduplication (Delta Read) so re-reading an untouched range does not re-inject bulky text into append-only history.
 */
export class WorkspaceTracker implements WorkspaceTrackerPort {
  private readonly files = new Map<string, TrackedFile>();
  private readonly touched = new Map<string, Set<string>>();
  private readonly seenSlices = new Map<string, ReadSliceRecord[]>();

  private key(resolvedPath: string): string {
    return process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
  }

  private sliceKey(minionId: string, resolvedPath: string): string {
    return `${minionId}\0${this.key(resolvedPath)}`;
  }

  getDiskDigest(resolvedPath: string): string | null | undefined {
    return this.files.get(this.key(resolvedPath))?.diskDigest;
  }

  recordReadSlice(
    resolvedPath: string,
    minionId: string,
    startLine: number,
    endLine: number,
    actualEndLine: number,
    digest: string | null,
    truncated: boolean,
  ): void {
    if (!digest) return;
    const sk = this.sliceKey(minionId, resolvedPath);
    const prev = this.seenSlices.get(sk)?.filter(s => s.digest === digest) ?? [];
    prev.push({ startLine, endLine, actualEndLine, digest, truncated });
    // Keep bounded per-file slice entries.
    this.seenSlices.set(sk, prev.slice(-8));
  }

  findUnchangedSlice(
    resolvedPath: string,
    minionId: string,
    startLine: number,
    endLine: number,
    currentDigest: string | null,
  ): { actualEndLine: number } | undefined {
    if (!currentDigest) return undefined;
    const records = this.seenSlices.get(this.sliceKey(minionId, resolvedPath));
    if (!records?.length) return undefined;
    for (const s of records) {
      if (s.digest === currentDigest && !s.truncated && s.startLine <= startLine && s.endLine >= endLine) {
        return { actualEndLine: s.actualEndLine };
      }
    }
    return undefined;
  }

  /** Check whether a minion has already seen the exact current digest of a path/attachment. */
  hasSeenDigest(resolvedPath: string, minionId: string, currentDigest: string | null | undefined): boolean {
    if (!currentDigest) return false;
    const entry = this.files.get(this.key(resolvedPath));
    return !!entry?.readBy.has(minionId) && entry.seenDigest.get(minionId) === currentDigest;
  }

  clearMinionReads(minionId: string): void {
    const prefix = `${minionId}\0`;
    for (const k of this.seenSlices.keys()) {
      if (k.startsWith(prefix)) this.seenSlices.delete(k);
    }
    for (const entry of this.files.values()) {
      entry.seenDigest.delete(minionId);
      entry.readBy.delete(minionId);
    }
  }

  // Rollback invalidates writer versions and deduplication, not peers' last observations.
  // The target's history reset clears its own observations separately via clearMinionReads.
  private resetVersion(key: string): void {
    const entry = this.files.get(key);
    if (!entry) return;
    entry.version = 0;
    entry.lastWriter = '';
    delete entry.diskDigest;
    entry.seenBy.clear();
    entry.readBy.clear();
  }

  /** Clear version and read-slice state only for specific resolved paths (scoped restore). */
  resetPaths(resolvedPaths: string[]): void {
    const keys = new Set(resolvedPaths.map(p => this.key(p)));
    for (const k of keys) this.resetVersion(k);
    for (const sk of this.seenSlices.keys()) {
      const sep = sk.indexOf('\0');
      if (sep >= 0 && keys.has(sk.slice(sep + 1))) this.seenSlices.delete(sk);
    }
  }

  recordRead(resolvedPath: string, minionId: string, diskDigest?: string | null): void {
    const k = this.key(resolvedPath);
    const entry = this.files.get(k);
    if (entry) {
      entry.seenBy.set(minionId, entry.version);
      entry.readBy.add(minionId);
      if (diskDigest !== undefined) {
        entry.diskDigest = diskDigest;
        entry.seenDigest.set(minionId, diskDigest);
      }
    } else if (diskDigest !== undefined) {
      this.files.set(k, {
        version: 0,
        lastWriter: '',
        relPath: '',
        diskDigest,
        seenBy: new Map([[minionId, 0]]),
        readBy: new Set([minionId]),
        seenDigest: new Map([[minionId, diskDigest]]),
      });
    }
  }

  assertFreshForWrite(
    resolvedPath: string,
    rawPath: string,
    minionId: string,
    onConflict?: (info: { path: string; lastWriter: string; expectedVersion: number; actualVersion: number }) => void,
    currentDiskDigest?: string | null,
    formatActor?: (id: string) => string,
  ): void {
    const entry = this.files.get(this.key(resolvedPath));
    if (!entry) return;
    const displayActor = (id: string): string => formatActor?.(id) ?? id;
    if (entry.version > 0 && entry.lastWriter !== minionId) {
      const seen = entry.seenBy.get(minionId) ?? 0;
      if (seen < entry.version) {
        onConflict?.({
          path: entry.relPath || rawPath,
          lastWriter: entry.lastWriter,
          expectedVersion: seen,
          actualVersion: entry.version,
        });
        throw new Error(
          `Conflict: "${rawPath}" was modified by ${displayActor(entry.lastWriter)} since you last read it. Re-read it with read before editing or overwriting.`,
        );
      }
    }
    if (currentDiskDigest !== undefined && entry.seenDigest.has(minionId)) {
      const expectedDigest = entry.seenDigest.get(minionId);
      if (expectedDigest !== currentDiskDigest) {
        const writer = entry.lastWriter && entry.lastWriter !== minionId && entry.diskDigest === currentDiskDigest
          ? entry.lastWriter
          : 'shell or external process';
        const writerLabel = writer === 'shell or external process' ? writer : displayActor(writer);
        const expectedVer = entry.seenBy.get(minionId) ?? entry.version;
        const actualVer = Math.max(entry.version, expectedVer + 1);
        onConflict?.({
          path: entry.relPath || rawPath,
          lastWriter: writer,
          expectedVersion: expectedVer,
          actualVersion: actualVer,
        });
        throw new Error(
          `Conflict: "${rawPath}" was modified by ${writerLabel} since you last read it. Re-read it with read before editing or overwriting.`,
        );
      }
    }
  }

  recordWrite(resolvedPath: string, relPath: string, minionId: string, diskDigest?: string | null): void {
    const k = this.key(resolvedPath);
    const prev = this.files.get(k);
    const nextVersion = (prev?.version ?? 0) + 1;
    const seenBy = prev?.seenBy ?? new Map<string, number>();
    const seenDigest = prev?.seenDigest ?? new Map<string, string | null>();
    const readBy = prev?.readBy ?? new Set<string>();
    readBy.delete(minionId);
    seenBy.set(minionId, nextVersion);
    if (diskDigest !== undefined) seenDigest.set(minionId, diskDigest);
    this.files.set(k, {
      version: nextVersion,
      lastWriter: minionId,
      relPath: relPath || prev?.relPath || '',
      ...(diskDigest !== undefined ? { diskDigest } : (prev?.diskDigest !== undefined ? { diskDigest: prev.diskDigest } : {})),
      seenBy,
      readBy,
      seenDigest,
    });
    if (relPath) {
      let set = this.touched.get(minionId);
      if (!set) { set = new Set<string>(); this.touched.set(minionId, set); }
      set.add(relPath);
    }
  }

  recordDelete(resolvedPath: string, relPath: string, minionId: string): void {
    const k = this.key(resolvedPath);
    const prev = this.files.get(k);
    const nextVersion = (prev?.version ?? 0) + 1;
    const seenBy = prev?.seenBy ?? new Map<string, number>();
    const seenDigest = prev?.seenDigest ?? new Map<string, string | null>();
    const readBy = prev?.readBy ?? new Set<string>();
    readBy.delete(minionId);
    seenBy.set(minionId, nextVersion);
    seenDigest.set(minionId, null);
    this.files.set(k, {
      version: nextVersion,
      lastWriter: minionId,
      relPath: relPath || prev?.relPath || '',
      diskDigest: null,
      seenBy,
      readBy,
      seenDigest,
    });
    if (minionId && relPath) {
      let set = this.touched.get(minionId);
      if (!set) { set = new Set<string>(); this.touched.set(minionId, set); }
      set.add(relPath);
    }
  }

  /** Return sorted relative POSIX paths written/edited by a minion. */
  touchedFiles(minionId: string): string[] {
    const set = this.touched.get(minionId);
    return set ? [...set].sort() : [];
  }

  /** Return sorted union of relative POSIX paths written/edited across all minions. */
  allTouchedFiles(): string[] {
    const all = new Set<string>();
    for (const set of this.touched.values()) for (const p of set) all.add(p);
    return [...all].sort();
  }

  /** Seed historical per-minion file ownership from a persisted state.json snapshot on multi-turn resume. */
  hydrateTouched(snapshot?: unknown): void {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return;
    for (const [minionId, paths] of Object.entries(snapshot as Record<string, unknown>)) {
      if (!Array.isArray(paths)) continue;
      let set = this.touched.get(minionId);
      if (!set) { set = new Set<string>(); this.touched.set(minionId, set); }
      for (const p of paths) if (typeof p === 'string' && p.trim()) set.add(p);
    }
  }

  /** Clear version/writer state after a workspace snapshot restore so post-rollback edits do not hit stale conflicts. */
  resetConflicts(): void {
    for (const k of this.files.keys()) this.resetVersion(k);
    this.seenSlices.clear();
  }
}

