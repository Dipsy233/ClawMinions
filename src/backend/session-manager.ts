import { resolve } from 'node:path';
import { WorkspaceTracker, type WorkspaceTrackerPort } from '../capabilities/workspace/index.js';
import type { LiveSession } from './session-types.js';

export interface SessionManagerOptions {
  /** Maximum number of completed/stopped warm sessions kept resident in memory (LRU). Default: 5. */
  maxWarmSessions?: number;
  /** Optional idle timeout (ms) after which non-running/non-waiting warm sessions are evicted. Default: 0 (disabled). */
  warmSessionTtlMs?: number;
  /** Clock provider for deterministic testing. */
  now?: () => number;
}

function normalizeDir(dir: string): string {
  const norm = resolve(dir).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

/**
 * Create a lightweight run-scoped facade over a shared workspace `WorkspaceTracker`:
 * - Cross-session CAS versions & disk digests are shared through `shared` using namespaced actor keys (`${runId}:${minionId}`),
 *   so two concurrent sessions editing the same file detect each other's writes instead of silently clobbering.
 * - Per-run `touchedFiles()` / `allTouchedFiles()` / `hydrateTouched()` remain isolated to this session so one run's ledger
 *   never leaks touched files into another run.
 */
class SessionScopedWorkspaceTracker implements WorkspaceTrackerPort {
  private readonly localTouched = new Map<string, Set<string>>();

  constructor(
    private readonly shared: WorkspaceTrackerPort,
    private readonly runId: string,
  ) {}

  private scopeActor(minionId: string): string {
    return `${this.runId}:${minionId}`;
  }

  private addTouched(minionId: string, relPath: string): void {
    if (!minionId || !relPath) return;
    let set = this.localTouched.get(minionId);
    if (!set) {
      set = new Set<string>();
      this.localTouched.set(minionId, set);
    }
    set.add(relPath);
  }

  getDiskDigest(resolvedPath: string): string | null | undefined {
    return this.shared.getDiskDigest(resolvedPath);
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
    this.shared.recordReadSlice(resolvedPath, this.scopeActor(minionId), startLine, endLine, actualEndLine, digest, truncated);
  }

  findUnchangedSlice(
    resolvedPath: string,
    minionId: string,
    startLine: number,
    endLine: number,
    currentDigest: string | null,
  ): { actualEndLine: number } | undefined {
    return this.shared.findUnchangedSlice(resolvedPath, this.scopeActor(minionId), startLine, endLine, currentDigest);
  }

  hasSeenDigest(resolvedPath: string, minionId: string, currentDigest: string | null | undefined): boolean {
    return this.shared.hasSeenDigest(resolvedPath, this.scopeActor(minionId), currentDigest);
  }

  clearMinionReads(minionId: string): void {
    this.shared.clearMinionReads(this.scopeActor(minionId));
  }

  resetPaths(resolvedPaths: string[]): void {
    this.shared.resetPaths(resolvedPaths);
  }

  recordRead(resolvedPath: string, minionId: string, diskDigest?: string | null): void {
    this.shared.recordRead(resolvedPath, this.scopeActor(minionId), diskDigest);
  }

  assertFreshForWrite(
    resolvedPath: string,
    rawPath: string,
    minionId: string,
    onConflict?: (info: { path: string; lastWriter: string; expectedVersion: number; actualVersion: number }) => void,
    currentDiskDigest?: string | null,
    formatActor?: (id: string) => string,
  ): void {
    const prefix = `${this.runId}:`;
    const stripScope = (id: string): string => {
      if (id.startsWith(prefix)) {
        const localId = id.slice(prefix.length);
        return formatActor ? formatActor(localId) : localId;
      }
      const sep = id.indexOf(':');
      if (sep > 0) {
        return `another session (${id.slice(0, sep)})`;
      }
      return formatActor ? formatActor(id) : id;
    };
    this.shared.assertFreshForWrite(
      resolvedPath,
      rawPath,
      this.scopeActor(minionId),
      onConflict
        ? info => {
            const cleanWriter = info.lastWriter.startsWith(prefix)
              ? info.lastWriter.slice(prefix.length)
              : info.lastWriter;
            onConflict({ ...info, lastWriter: cleanWriter });
          }
        : undefined,
      currentDiskDigest,
      stripScope,
    );
  }

  recordWrite(resolvedPath: string, relPath: string, minionId: string, diskDigest?: string | null): void {
    this.shared.recordWrite(resolvedPath, relPath, this.scopeActor(minionId), diskDigest);
    this.addTouched(minionId, relPath);
  }

  recordDelete(resolvedPath: string, relPath: string, minionId: string): void {
    this.shared.recordDelete(resolvedPath, relPath, this.scopeActor(minionId));
    this.addTouched(minionId, relPath);
  }

  touchedFiles(minionId: string): string[] {
    const set = this.localTouched.get(minionId);
    return set ? [...set].sort() : [];
  }

  allTouchedFiles(): string[] {
    const all = new Set<string>();
    for (const set of this.localTouched.values()) for (const p of set) all.add(p);
    return [...all].sort();
  }

  hydrateTouched(snapshot?: unknown): void {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return;
    for (const [minionId, paths] of Object.entries(snapshot as Record<string, unknown>)) {
      if (!Array.isArray(paths)) continue;
      for (const p of paths) if (typeof p === 'string' && p.trim()) this.addTouched(minionId, p);
    }
  }

  resetConflicts(): void {
    this.shared.resetConflicts();
  }
}

export function createScopedWorkspaceTracker(shared: WorkspaceTrackerPort, runId: string): WorkspaceTrackerPort {
  return new SessionScopedWorkspaceTracker(shared, runId);
}

/**
 * Multi-session lifecycle registry for a workspace:
 * - Tracks live `Runtime` sessions with LRU/TTL eviction for completed/stopped warm sessions (never evicts `running` or `waiting`).
 * - Shares one workspace-wide CAS `WorkspaceTracker` across concurrent sessions while isolating per-run touched-file ledgers.
 * - Reports protected run directories accurately so `runsMaxCount` GC is never permanently blocked by completed sessions.
 */
export class SessionManager {
  private readonly sessions = new Map<string, LiveSession>();
  private readonly lastTouchedAt = new Map<string, number>();
  private readonly sharedTracker = new WorkspaceTracker();
  private readonly reservations = new WeakMap<LiveSession, number>();
  private readonly drained = new WeakMap<LiveSession, () => void>();
  private readonly closing = new Map<LiveSession, Promise<void>>();
  private history: Promise<void> = Promise.resolve();
  private readonly maxWarmSessions: number;
  private readonly warmSessionTtlMs: number;
  private readonly now: () => number;

  constructor(options: SessionManagerOptions = {}) {
    this.maxWarmSessions = typeof options.maxWarmSessions === 'number' && Number.isSafeInteger(options.maxWarmSessions) && options.maxWarmSessions >= 0
      ? options.maxWarmSessions
      : 5;
    this.warmSessionTtlMs = typeof options.warmSessionTtlMs === 'number' && Number.isFinite(options.warmSessionTtlMs) && options.warmSessionTtlMs > 0
      ? options.warmSessionTtlMs
      : 0;
    this.now = options.now ?? (() => Date.now());
  }

  /** Shared workspace tracker used for cross-session CAS conflict detection. */
  getSharedWorkspaceTracker(): WorkspaceTracker {
    return this.sharedTracker;
  }

  /** Return a run-scoped tracker backed by the shared workspace CAS tracker. */
  createTrackerForRun(runId: string): WorkspaceTrackerPort {
    return createScopedWorkspaceTracker(this.sharedTracker, runId);
  }

  get size(): number {
    return this.sessions.size;
  }

  values(): IterableIterator<LiveSession> {
    return this.sessions.values();
  }

  has(runId: string): boolean {
    return this.sessions.has(runId);
  }

  get(runId: string): LiveSession | undefined {
    const session = this.sessions.get(runId);
    if (session) this.touch(runId);
    return session;
  }

  matches(target: string, runId: string, directory: string): boolean {
    if (target.trim() === runId) return true;
    const path = normalizeDir(target.trim());
    return path === normalizeDir(directory) || path === normalizeDir(resolve(directory, 'state.json'));
  }

  /** Find a live session by runId or directory path, refreshing its LRU timestamp when found. */
  find(runIdOrDir: string): LiveSession | undefined {
    const trimmed = runIdOrDir.trim();
    if (!trimmed) return undefined;
    const direct = this.sessions.get(trimmed);
    if (direct) {
      this.touch(direct.runId);
      return direct;
    }
    for (const s of this.sessions.values()) {
      if (this.matches(trimmed, s.runId, s.stateDirectory)) {
        this.touch(s.runId);
        return s;
      }
    }
    return undefined;
  }

  /** Serialize disk lookup/publication with GC, not the runtime drives or event replay. */
  withHistory<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.history.then(operation);
    this.history = result.then(() => {}, () => {});
    return result;
  }

  /** Register a newly created or hydrated live session and enforce warm-session LRU bounds. */
  register(session: LiveSession, pinnedRunId?: string): string[] {
    if (this.sessions.get(session.runId) === session) return [];
    if (this.find(session.runId) || this.find(session.stateDirectory)) {
      throw new Error(`Run "${session.runId}" is already registered`);
    }
    this.sessions.set(session.runId, session);
    this.lastTouchedAt.set(session.runId, this.now());
    return this.evictWarmSessions(pinnedRunId ? new Set([session.runId, pinnedRunId]) : new Set([session.runId]));
  }

  /** Mark a session as recently accessed (e.g. viewed or resumed). */
  touch(runId: string): void {
    if (!this.sessions.has(runId)) return;
    this.lastTouchedAt.set(runId, this.now());
  }

  assertOpen(session: LiveSession): void {
    if (this.closing.has(session) || this.sessions.get(session.runId) !== session) {
      throw new Error(`Run "${session.runId}" is closing or closed`);
    }
  }

  /** Keep a session resident while a host operation awaits acceptance, even before a drive exists. */
  async withReservation<T>(session: LiveSession, operation: () => Promise<T>): Promise<T> {
    this.assertOpen(session);
    this.reservations.set(session, (this.reservations.get(session) ?? 0) + 1);
    try {
      return await operation();
    } finally {
      const pending = this.reservations.get(session)! - 1;
      if (pending) this.reservations.set(session, pending);
      else {
        this.reservations.delete(session);
        this.drained.get(session)?.();
        this.drained.delete(session);
      }
    }
  }

  /** Whether a session is actively executing or paused waiting for user input (ineligible for eviction). */
  isActiveOrWaiting(session: LiveSession): boolean {
    if (session.running || session.activeTurn) return true;
    const status = typeof session.latestPersistedState?.status === 'string'
      ? session.latestPersistedState.status
      : session.finalStatus;
    return status === 'running' || status === 'waiting' || session.pendingHydratedWaiting;
  }

  /** Return runIds of sessions currently executing in memory. */
  listRunningRunIds(): string[] {
    return [...this.sessions.values()].filter(s => s.running).map(s => s.runId);
  }

  /**
   * Directories protected from `runsMaxCount` GC:
   * active (`running`/`waiting`) sessions plus currently resident warm sessions (evicted warm sessions become GC-eligible).
   */
  getProtectedRunDirectories(pinnedRunId?: string): string[] {
    this.evictWarmSessions(pinnedRunId ? new Set([pinnedRunId]) : undefined);
    const dirs: string[] = [];
    for (const s of this.sessions.values()) {
      dirs.push(s.stateDirectory);
    }
    return dirs;
  }

  /**
   * Evict completed/stopped warm sessions exceeding `warmSessionTtlMs` or `maxWarmSessions` (oldest-touched first).
   * Never evicts `running`, `waiting`, or explicitly pinned sessions (pinned warm sessions still count toward the warm budget).
   */
  evictWarmSessions(pinnedRunIds?: ReadonlySet<string>): string[] {
    const now = this.now();
    const warmCandidates: Array<{ session: LiveSession; touchedAt: number; pinned: boolean }> = [];
    for (const session of this.sessions.values()) {
      if (this.closing.has(session) || this.reservations.has(session) || this.isActiveOrWaiting(session)) continue;
      warmCandidates.push({
        session,
        touchedAt: this.lastTouchedAt.get(session.runId) ?? 0,
        pinned: Boolean(pinnedRunIds?.has(session.runId)),
      });
    }
    // Pinned warm sessions are kept first, followed by newest-touched warm sessions.
    warmCandidates.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.touchedAt - a.touchedAt;
    });
    const evicted: string[] = [];
    let kept = 0;
    for (const entry of warmCandidates) {
      if (entry.pinned) {
        kept++;
        continue;
      }
      const expired = this.warmSessionTtlMs > 0 && (now - entry.touchedAt) >= this.warmSessionTtlMs;
      if (!expired && kept < this.maxWarmSessions) {
        kept++;
        continue;
      }
      const { session } = entry;
      this.unregister(session);
      void this.close(session).catch(() => {});
      evicted.push(session.runId);
    }
    return evicted;
  }

  /** Evicted sessions are no longer resident but their ledger can still have pending writes. */
  getFlushingDirectories(): string[] {
    return [...this.closing.keys()].map(session => session.stateDirectory);
  }

  private unregister(session: LiveSession): void {
    if (this.sessions.get(session.runId) !== session) return;
    this.sessions.delete(session.runId);
    this.lastTouchedAt.delete(session.runId);
  }

  private closingSession(target: string): LiveSession | undefined {
    return [...this.closing.keys()].find(session => this.matches(target, session.runId, session.stateDirectory));
  }

  /** Check for evictions under the history lock, but wait outside it: a last write can itself publish history. */
  async withLoadHistory<T>(target: string, load: () => Promise<T>): Promise<T> {
    for (;;) {
      const result = await this.withHistory<{ value: T } | { closing: Promise<void> }>(async () => {
        const closing = this.closingSession(target);
        if (!closing) return { value: await load() };
        // Sessions being removed (not evicted) are still registered and must not be reopened.
        if (this.sessions.get(closing.runId) === closing) this.assertOpen(closing);
        return { closing: this.closing.get(closing)! };
      });
      if ('value' in result) return result.value;
      await result.closing;
    }
  }

  async flush(session: LiveSession): Promise<void> {
    await session.runtime.flushPersistence?.();
    await session.telemetry.flush();
  }

  private close(session: LiveSession, reason?: string): Promise<void> {
    const existing = this.closing.get(session);
    if (existing) return existing;
    // Publish the closing marker before stop() can synchronously notify subscribers.
    const pending = Promise.resolve().then(async () => {
      if (reason !== undefined) {
        const drive = session.activeTurn;
        const waiting = session.pendingHydratedWaiting || session.latestPersistedState?.status === 'waiting';
        if (!session.settling && (!waiting || session.running || drive)) session.runtime.stop(reason);
        // A manual compact holds its reservation until the runner responds to cancellation.
        await session.runtime.cancelCompactions?.(reason);
        if (this.reservations.has(session)) {
          await new Promise<void>(resolve => this.drained.set(session, resolve));
        }
        // Acceptance may have started a drive after the first stop.
        if (session.activeTurn && session.activeTurn !== drive) session.runtime.stop(reason);
        await session.activeTurn?.catch(() => {});
        session.running = false;
      }
      await this.flush(session);
    }).finally(() => {
      this.unregister(session);
      this.closing.delete(session);
      session.releaseExtensions?.();
    });
    this.closing.set(session, pending);
    return pending;
  }

  /** Stop, flush, and remove a specific live session from memory. */
  async stopAndRemove(runIdOrDir: string, reason = 'Session removed'): Promise<LiveSession | undefined> {
    const live = this.find(runIdOrDir) ?? this.closingSession(runIdOrDir);
    if (!live) return undefined;
    await this.close(live, reason);
    return live;
  }

  /** Interrupt active turns only; a pending question must remain resumable on disk. */
  async stopAll(reason = 'Interrupted by user'): Promise<void> {
    await Promise.all([...this.sessions.values()].map(async s => {
      if (this.closing.has(s)) return;
      if (!s.settling && (s.running || s.activeTurn)) s.runtime.stop(reason);
      await s.runtime.cancelCompactions?.(reason);
      await s.activeTurn?.catch(() => {});
      await this.flush(s).catch(() => {});
    }));
    await Promise.allSettled(this.closing.values());
  }
}
