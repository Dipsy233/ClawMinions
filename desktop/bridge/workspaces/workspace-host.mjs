/**
 * Long-lived Multi-Workspace Host & Registry for ClawMinions Desktop Bridge.
 *
 * Manages:
 * - Opaque `workspaceKey` (`ws_<sha256[:16]>`) and `sessionKey` (`<workspaceKey>__<runId>`)
 * - Server-side `WorkspaceRegistry` (validates directories, never exposes disk paths over LAN)
 * - Lazy per-workspace `WorkspaceWorker` subprocess pool (zero overhead for idle registered workspaces)
 * - Cross-workspace routing & live frame fan-in with full session identity tagging
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { readFile, rm, unlink } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sameWorkspace,
  readWorkspaceRunPage,
  safeResolveRunDir,
  readRunEventsFile,
} from '../files/workspace-files.mjs';
import {
  computeEventsLastSeq,
  slimStateForUi,
} from '../lan/lan-projector.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const WORKSPACE_KEY_RE = /^ws_[0-9a-f]{16}$/;
export const RUN_ID_RE = /^[a-zA-Z0-9._-]+$/;
export const SESSION_KEY_RE = /^(ws_[0-9a-f]{16})__([a-zA-Z0-9._-]+)$/;

export function normalizeWorkspace(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) throw Object.assign(new Error('Workspace directory is required'), { code: 'INVALID_WORKSPACE', status: 400 });
  return resolve(trimmed);
}

export function canonicalWorkspace(value) {
  const normalized = normalizeWorkspace(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function workspaceKeyFor(value) {
  const hash = createHash('sha256').update(canonicalWorkspace(value)).digest('hex').slice(0, 16);
  return `ws_${hash}`;
}

export function sessionKeyFor(workspaceKeyOrPath, runId) {
  const rid = String(runId ?? '').trim();
  if (!rid || !RUN_ID_RE.test(rid) || rid === '.' || rid === '..') return undefined;
  const wsKey = WORKSPACE_KEY_RE.test(String(workspaceKeyOrPath ?? ''))
    ? String(workspaceKeyOrPath)
    : workspaceKeyFor(workspaceKeyOrPath);
  return `${wsKey}__${rid}`;
}

export function parseSessionKey(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(SESSION_KEY_RE);
  if (!m) return null;
  const runId = m[2];
  if (runId === '.' || runId === '..') return null;
  return { workspaceKey: m[1], runId };
}

export function isValidWorkspaceKey(value) {
  return typeof value === 'string' && WORKSPACE_KEY_RE.test(value.trim());
}

export function isValidSessionKey(value) {
  return parseSessionKey(value) !== null;
}

function isExistingDirectory(dirPath) {
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

class WorkspaceWorker {
  constructor({ workspace, workspaceKey, name, cliEntry, workerScript, stopTimeoutMs = 1500 }) {
    this.workspace = workspace;
    this.workspaceKey = workspaceKey;
    this.name = name;
    this.cliEntry = cliEntry;
    this.workerScript = workerScript;
    this.stopTimeoutMs = stopTimeoutMs;
    this.child = null;
    this.ready = null;
    this.runningRunIds = [];
    this.pending = new Map();
    this.requestSeq = 0;
    this.frameListeners = new Set();
    this.exitPromise = null;
    this.startPromise = null;
    this.stopPromise = null;
    this.stopping = false;
    this.closed = false;
    this.lastExitReason = '';
    this.settingsStale = false;
    this.settingsRefresh = null;
  }

  get alive() {
    return Boolean(this.child && !this.closed && this.child.exitCode === null && !this.child.killed);
  }

  async start() {
    if (this.alive && this.ready) return { payload: this.ready, started: false };
    if (this.startPromise) return this.startPromise;
    this.startPromise = this._spawnAndWait();
    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  async _spawnAndWait() {
    const args = [this.workerScript, '--workspace', this.workspace];
    if (this.cliEntry) args.push('--cli-entry', this.cliEntry);
    this.stopping = false;
    this.closed = false;
    this.lastExitReason = '';
    const child = spawn(process.execPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CLAW_BRIDGE_WORKER: '1' },
      windowsHide: true,
    });
    this.child = child;
    this.ready = null;
    this.runningRunIds = [];

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Handled per-write callback and worker teardown; prevent unhandled 'error' event crash.
      });
    }
    if (child.stderr) {
      child.stderr.on('error', () => {});
    }

    const lines = child.stdout ? createInterface({ input: child.stdout }) : null;
    const handleWorkerLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let frame;
      try { frame = JSON.parse(trimmed); } catch { return; }
      if (frame.type === 'response' && frame.id !== undefined) {
        const waiter = this.pending.get(String(frame.id));
        if (waiter) {
          this.pending.delete(String(frame.id));
          if (frame.ok) waiter.resolve(frame.result);
          else {
            const err = new Error(frame.error || 'Workspace bridge RPC failed');
            if (frame.code) err.code = frame.code;
            if (frame.status) err.status = frame.status;
            waiter.reject(err);
          }
          // Let all Promise microtask continuations of the RPC caller (including writing
          // the Host's NDJSON response frame) complete before dispatching subsequent
          // worker frames that arrived in the same stdout chunk.
          return new Promise((resolveTurn) => setImmediate(resolveTurn));
        }
      }
      if (frame.type === 'ready' && frame.payload) {
        this.ready = frame.payload;
        this.runningRunIds = Array.isArray(frame.payload.runningRunIds) ? [...frame.payload.runningRunIds] : [];
      } else if (frame.type === 'background_runs' && Array.isArray(frame.runningRunIds)) {
        this.runningRunIds = [...frame.runningRunIds];
        if (this.ready) this.ready = { ...this.ready, runningRunIds: [...this.runningRunIds] };
      } else if (frame.type === 'runs_updated' && Array.isArray(frame.runningRunIds)) {
        this.runningRunIds = [...frame.runningRunIds];
        if (this.ready) {
          this.ready = {
            ...this.ready,
            runningRunIds: [...this.runningRunIds],
            ...(Array.isArray(frame.recentRuns) ? { recentRuns: frame.recentRuns } : {}),
          };
        }
      } else if (frame.type === 'models_updated' && this.ready) {
        this.ready = {
          ...this.ready,
          ...(frame.models !== undefined ? { models: frame.models } : {}),
          ...(frame.profiles !== undefined ? { profiles: frame.profiles } : {}),
          ...(frame.limits !== undefined ? { limits: frame.limits } : {}),
          ...(frame.resources !== undefined ? { resources: frame.resources } : {}),
          ...(frame.pluginCommands !== undefined ? { pluginCommands: frame.pluginCommands } : {}),
        };
      }
      for (const listener of this.frameListeners) {
        try { listener(frame, this); } catch { /* isolate host projections */ }
      }
    };
    let lineQueue = Promise.resolve();
    let resolveLinesClosed;
    const linesClosedPromise = lines
      ? new Promise((resolveClose) => { resolveLinesClosed = resolveClose; })
      : Promise.resolve();
    if (lines) {
      lines.on('line', (line) => {
        lineQueue = lineQueue.then(() => handleWorkerLine(line)).catch(() => {});
      });
      lines.once('close', () => {
        resolveLinesClosed?.();
      });
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        for (const listener of this.frameListeners) {
          try { listener({ type: 'stderr', line: String(chunk) }, this); } catch { /* isolate host projections */ }
        }
      });
    }

    this.exitPromise = new Promise((resolveExit) => {
      let finalized = false;
      let spawnError = null;
      let exitCode = null;
      let exitSignal = null;

      const finalize = async () => {
        if (finalized) return;
        finalized = true;

        // Wait for stdout/readline to finish delivering any buffered tail frames before
        // rejecting remaining pending requests or clearing running state.
        if (lines) {
          await Promise.race([
            linesClosedPromise,
            new Promise((resolveTimeout) => setTimeout(resolveTimeout, 250)),
          ]);
          try { lines.close(); } catch { /* ignore */ }
        }
        await lineQueue.catch(() => {});

        const wasStopping = this.stopping;
        const hadReady = Boolean(this.ready);
        const previousRunningRunIds = [...this.runningRunIds];
        const focusedRunId = basename(this.ready?.runDir || '') || '';
        const reasonDetail = spawnError
          ? (spawnError instanceof Error ? spawnError.message : String(spawnError))
          : `${exitCode ?? exitSignal ?? 'unknown'}`;
        this.lastExitReason = spawnError
          ? `Workspace bridge error (${reasonDetail})`
          : `Workspace bridge exited (${reasonDetail})`;

        this.closed = true;
        if (this.child === child) this.child = null;
        this.runningRunIds = [];
        if (this.ready) {
          this.ready = { ...this.ready, runningRunIds: [] };
        }

        for (const waiter of this.pending.values()) {
          waiter.reject(new Error(this.lastExitReason));
        }
        this.pending.clear();
        resolveExit();

        const exitFrame = {
          type: 'exit',
          workspace: this.workspace,
          workspaceKey: this.workspaceKey,
          intentional: wasStopping,
          hadReady,
          code: exitCode,
          signal: exitSignal,
          reason: this.lastExitReason,
          previousRunningRunIds,
          focusedRunId,
          ...(spawnError ? { spawnError: reasonDetail } : {}),
        };
        for (const listener of this.frameListeners) {
          try { listener(exitFrame, this); } catch { /* isolate */ }
        }
      };

      // readline forwards input stream failures to the Interface. Losing stdout
      // makes all future RPC replies impossible, so let normal exit cleanup run.
      lines?.on('error', (error) => {
        spawnError = error;
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
      });
      child.once('error', (err) => {
        spawnError = err;
        resolveLinesClosed?.();
        void finalize();
      });
      child.once('close', (code, signal) => {
        if (exitCode === null) exitCode = code;
        if (exitSignal === null) exitSignal = signal;
        resolveLinesClosed?.();
        void finalize();
      });
      child.once('exit', (code, signal) => {
        exitCode = code;
        exitSignal = signal;
        // Fallback in case stdio handles are inherited by grandchildren and 'close' lags
        setTimeout(() => {
          if (!finalized) {
            resolveLinesClosed?.();
            void finalize();
          }
        }, 200).unref?.();
      });
    });

    try {
      await this.waitForReady();
      return { payload: this.ready, started: true };
    } catch (error) {
      if (!this.closed) await this.stop();
      throw error;
    }
  }

  async waitForReady() {
    if (this.ready) return this.ready;
    if (this.closed) {
      throw new Error(this.lastExitReason || 'Workspace bridge exited before ready');
    }
    return new Promise((resolveReady, rejectReady) => {
      const onFrame = (frame) => {
        if (frame.type === 'ready') resolveReady(frame.payload);
        else if (frame.type === 'bridge_error' && frame.fatal) rejectReady(new Error(frame.error || 'Workspace bridge failed'));
        else if (frame.type === 'exit') rejectReady(new Error(frame.spawnError ? frame.reason : 'Workspace bridge exited before ready'));
        else return;
        clearTimeout(timer);
        this.frameListeners.delete(onFrame);
      };
      const timer = setTimeout(() => {
        this.frameListeners.delete(onFrame);
        rejectReady(new Error('Workspace bridge did not become ready within 60s'));
      }, 60_000);
      timer.unref?.();
      this.frameListeners.add(onFrame);
    });
  }

  onFrame(listener) {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  request(method, params = {}, remote = false) {
    if (!this.child?.stdin || !this.alive || this.child.stdin.destroyed || !this.child.stdin.writable) {
      return Promise.reject(new Error('Workspace bridge is not running'));
    }
    const id = `host-${++this.requestSeq}`;
    const message = { id, method, params, ...(remote ? { remote: true } : {}) };
    return new Promise((resolveRequest, rejectRequest) => {
      this.pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
      try {
        this.child.stdin.write(`${JSON.stringify(message)}\n`, (err) => {
          if (err && this.pending.has(id)) {
            this.pending.delete(id);
            rejectRequest(err);
          }
        });
      } catch (error) {
        this.pending.delete(id);
        rejectRequest(error);
      }
    });
  }

  async stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    const child = this.child;
    const exitPromise = this.exitPromise;
    if (!child && !exitPromise) return;
    this.stopPromise = (async () => {
      let killTimer = null;
      const deadlinePromise = new Promise((resolveDeadline) => {
        killTimer = setTimeout(() => {
          if (child && child.exitCode === null && !child.killed) {
            try { child.kill(); } catch { /* ignore */ }
          }
          resolveDeadline('timeout');
        }, this.stopTimeoutMs);
        killTimer.unref?.();
      });

      // Dispatch graceful shutdown without awaiting it unconditionally before starting the timer.
      if (child?.stdin && this.alive && !child.stdin.destroyed && child.stdin.writable) {
        void this.request('shutdown').catch(() => {});
      }

      if (exitPromise) {
        const outcome = await Promise.race([exitPromise.then(() => 'exited'), deadlinePromise]);
        if (outcome === 'timeout') {
          if (child && child.exitCode === null) {
            try { child.kill('SIGKILL'); } catch {
              try { child.kill(); } catch { /* ignore */ }
            }
          }
          await Promise.race([
            exitPromise,
            new Promise((resolveForce) => {
              const t = setTimeout(resolveForce, 500);
              t.unref?.();
            }),
          ]);
        }
      }
      if (killTimer) clearTimeout(killTimer);
    })().finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }
}

export function createWorkspaceHost({
  workspace,
  cliEntry,
  claw = {},
  workerScript = resolve(__dirname, 'workspace-worker.mjs'),
  stopTimeoutMs = 1500,
}) {
  // Map<workspaceKey, { workspaceKey, workspace, name, worker: WorkspaceWorker | null }>
  const registry = new Map();
  const frameListeners = new Set();
  const eventListeners = new Set();
  const stateListeners = new Set();
  const activeRunsListeners = new Set();
  const resourceListeners = new Set();
  const runDeletedListeners = new Set();
  const runsUpdatedListeners = new Set();
  let activeKey = '';

  const tagRunSummary = (entry, run) => {
    if (!run || typeof run !== 'object') return run;
    const rid = typeof run.runId === 'string' ? run.runId.trim() : '';
    const sk = rid ? sessionKeyFor(entry.workspaceKey, rid) : undefined;
    return {
      ...run,
      workspaceKey: entry.workspaceKey,
      workspaceName: entry.name,
      ...(sk ? { sessionKey: sk } : {}),
    };
  };

  const registerEntry = (rawPath) => {
    const normalized = normalizeWorkspace(rawPath);
    if (!isExistingDirectory(normalized)) {
      throw Object.assign(new Error(`Workspace directory does not exist: ${normalized}`), {
        code: 'INVALID_WORKSPACE',
        status: 400,
      });
    }
    const wsKey = workspaceKeyFor(normalized);
    let entry = registry.get(wsKey);
    let added = false;
    if (!entry) {
      entry = {
        workspaceKey: wsKey,
        workspace: normalized,
        name: basename(normalized) || normalized,
        worker: null,
      };
      registry.set(wsKey, entry);
      added = true;
    }
    return { entry, added };
  };

  const collectAllRunningSessionKeys = () => {
    const keys = [];
    for (const entry of registry.values()) {
      const runningIds = entry.worker?.runningRunIds ?? [];
      for (const rid of runningIds) {
        const sk = sessionKeyFor(entry.workspaceKey, rid);
        if (sk) keys.push(sk);
      }
    }
    return keys;
  };

  const collectActiveRunningRunIds = () => {
    const active = registry.get(activeKey);
    return active?.worker ? [...active.worker.runningRunIds] : [];
  };

  const collectAllRunningRunIds = () => {
    const ids = new Set();
    for (const entry of registry.values()) {
      for (const rid of entry.worker?.runningRunIds ?? []) ids.add(rid);
    }
    return [...ids];
  };

  const forwardFrame = (entry, worker, frame) => {
    if (frame.type === 'stderr' && frame.line) {
      process.stderr.write(frame.line);
      return;
    }
    if (frame.type === 'exit') {
      const wasCurrentWorker = entry.worker === worker;
      if (wasCurrentWorker) entry.worker = null;
      if (wasCurrentWorker && !frame.intentional && frame.hadReady) {
        const wsMeta = {
          workspaceKey: entry.workspaceKey,
          workspaceName: entry.name,
          workspace: entry.workspace,
        };
        const errorMessage = frame.reason || 'Workspace bridge exited unexpectedly';
        const affectedRunIds = new Set(Array.isArray(frame.previousRunningRunIds) ? frame.previousRunningRunIds : []);
        if (affectedRunIds.size === 0 && typeof frame.focusedRunId === 'string' && frame.focusedRunId.trim()) {
          affectedRunIds.add(frame.focusedRunId.trim());
        }
        if (affectedRunIds.size > 0) {
          for (const rid of affectedRunIds) {
            const sk = sessionKeyFor(entry.workspaceKey, rid);
            for (const listener of frameListeners) {
              try {
                listener({
                  type: 'bridge_error',
                  runId: rid,
                  workspaceKey: entry.workspaceKey,
                  ...(sk ? { sessionKey: sk } : {}),
                  error: errorMessage,
                }, wsMeta);
              } catch { /* isolate */ }
            }
          }
        } else {
          for (const listener of frameListeners) {
            try {
              listener({
                type: 'bridge_error',
                workspaceKey: entry.workspaceKey,
                error: errorMessage,
              }, wsMeta);
            } catch { /* isolate */ }
          }
        }
        for (const listener of activeRunsListeners) {
          try {
            listener({
              workspaceKey: entry.workspaceKey,
              workspaceRunningRunIds: [],
              activeRunningRunIds: collectActiveRunningRunIds(),
              allRunningRunIds: collectAllRunningRunIds(),
              runningSessionKeys: collectAllRunningSessionKeys(),
            });
          } catch { /* isolate */ }
        }
        for (const listener of runsUpdatedListeners) {
          try {
            listener({
              workspaceKey: entry.workspaceKey,
              runningRunIds: [],
            });
          } catch { /* isolate */ }
        }
      }
      return;
    }
    const wsMeta = {
      workspaceKey: entry.workspaceKey,
      workspaceName: entry.name,
      workspace: entry.workspace,
    };

    if (frame.type === 'event' && frame.event) {
      const evRunId = (typeof frame.runId === 'string' && frame.runId.trim())
        ? frame.runId.trim()
        : (typeof frame.event.runId === 'string' && frame.event.runId.trim())
          ? frame.event.runId.trim()
          : basename(worker.ready?.runDir || '') || '';
      const sk = evRunId ? sessionKeyFor(entry.workspaceKey, evRunId) : undefined;
      for (const listener of eventListeners) {
        try {
          listener(frame.event, {
            ...wsMeta,
            runId: evRunId || undefined,
            sessionKey: sk,
            isActiveWorkspace: entry.workspaceKey === activeKey,
          });
        } catch { /* isolate */ }
      }
    } else if (frame.type === 'events_batch' && Array.isArray(frame.events)) {
      const batchRunId = (typeof frame.runId === 'string' && frame.runId.trim())
        ? frame.runId.trim()
        : (typeof frame.events[0]?.runId === 'string' && frame.events[0].runId.trim())
          ? frame.events[0].runId.trim()
          : basename(worker.ready?.runDir || '') || '';
      const sk = batchRunId ? sessionKeyFor(entry.workspaceKey, batchRunId) : undefined;
      for (const listener of frameListeners) {
        try {
          listener({
            ...frame,
            ...(batchRunId ? { runId: batchRunId } : {}),
            workspaceKey: entry.workspaceKey,
            ...(sk ? { sessionKey: sk } : {}),
          }, wsMeta);
        } catch { /* isolate */ }
      }
      return;
    } else if (frame.type === 'state' && frame.state) {
      const stRunId = (typeof frame.runId === 'string' && frame.runId.trim())
        ? frame.runId.trim()
        : basename(worker.ready?.runDir || '') || '';
      const sk = stRunId ? sessionKeyFor(entry.workspaceKey, stRunId) : undefined;
      for (const listener of stateListeners) {
        try {
          listener(stRunId, frame.state, {
            ...wsMeta,
            runId: stRunId || undefined,
            sessionKey: sk,
            isActiveWorkspace: entry.workspaceKey === activeKey,
          });
        } catch { /* isolate */ }
      }
    } else if (frame.type === 'background_runs' && Array.isArray(frame.runningRunIds)) {
      for (const listener of activeRunsListeners) {
        try {
          listener({
            workspaceKey: entry.workspaceKey,
            workspaceRunningRunIds: [...frame.runningRunIds],
            activeRunningRunIds: collectActiveRunningRunIds(),
            allRunningRunIds: collectAllRunningRunIds(),
            runningSessionKeys: collectAllRunningSessionKeys(),
          });
        } catch { /* isolate */ }
      }
    } else if (frame.type === 'runs_updated') {
      for (const listener of runsUpdatedListeners) {
        try { listener({ workspaceKey: entry.workspaceKey, recentRuns: frame.recentRuns, runningRunIds: frame.runningRunIds }); } catch { /* isolate */ }
      }
    } else if (frame.type === 'run_deleted') {
      const delRunId = typeof frame.runId === 'string' ? frame.runId.trim() : '';
      const sk = delRunId ? sessionKeyFor(entry.workspaceKey, delRunId) : undefined;
      for (const listener of runDeletedListeners) {
        try { listener({ runId: delRunId, workspaceKey: entry.workspaceKey, sessionKey: sk }); } catch { /* isolate */ }
      }
    } else if (frame.type === 'models_updated') {
      for (const listener of resourceListeners) {
        try { listener(frame, wsMeta); } catch { /* isolate */ }
      }
    } else if (frame.type === 'git_updated' || frame.type === 'bridge_error' || frame.type === 'session_reset') {
      const targetRunId = typeof frame.runId === 'string' && frame.runId.trim() ? frame.runId.trim() : undefined;
      const sk = targetRunId ? sessionKeyFor(entry.workspaceKey, targetRunId) : undefined;
      for (const listener of frameListeners) {
        try {
          listener({
            ...frame,
            workspaceKey: entry.workspaceKey,
            ...(frame.type === 'git_updated' ? { workspace: entry.workspace } : {}),
            ...(sk ? { sessionKey: sk } : {}),
          }, wsMeta);
        } catch { /* isolate */ }
      }
    } else if (frame.type !== 'ready' && frame.type !== 'response') {
      // Forward custom/diagnostic worker frames (e.g., from test SDKs) for the active workspace
      for (const listener of frameListeners) {
        try { listener(frame, wsMeta); } catch { /* isolate */ }
      }
    }
  };

  const ensureWorkerForEntry = async (entry, select = false) => {
    let created = false;
    if (!entry.worker || !entry.worker.alive) {
      const worker = new WorkspaceWorker({
        workspace: entry.workspace,
        workspaceKey: entry.workspaceKey,
        name: entry.name,
        cliEntry,
        workerScript,
        stopTimeoutMs,
      });
      entry.worker = worker;
      created = true;
      worker.onFrame((frame) => forwardFrame(entry, worker, frame));
    }
    const worker = entry.worker;
    const started = await worker.start();
    if (worker.settingsStale && !worker.settingsRefresh) {
      worker.settingsStale = false;
      worker.settingsRefresh = worker.request('reloadResources', { fromSettings: true })
        .catch(error => { worker.settingsStale = true; throw error; })
        .finally(() => { worker.settingsRefresh = null; });
    }
    if (worker.settingsRefresh) await worker.settingsRefresh;
    if (select) activeKey = entry.workspaceKey;
    return { entry, worker, created, started: started.started, payload: worker.ready ?? started.payload };
  };

  const ensureWorker = async (target, select = false) => {
    const { entry } = registerEntry(target);
    return ensureWorkerForEntry(entry, select);
  };

  const activeEntry = () => {
    const entry = registry.get(activeKey);
    if (!entry) throw new Error('No active workspace');
    return entry;
  };

  const activeWorker = () => {
    const entry = activeEntry();
    if (!entry.worker || !entry.worker.alive) throw new Error('Active workspace bridge is not running');
    return entry.worker;
  };

  const getEntryByKey = (wsKey) => {
    if (!isValidWorkspaceKey(wsKey)) return null;
    return registry.get(wsKey.trim()) ?? null;
  };

  const listRunsForEntry = async (entry, limit) => {
    let runs;
    if (!entry.worker?.alive && typeof claw.listRecentRuns === 'function') {
      runs = await claw.listRecentRuns(entry.workspace, limit);
    } else {
      const worker = entry.worker?.alive ? entry.worker : (await ensureWorkerForEntry(entry, false)).worker;
      runs = await worker.request('listRecentRuns', { limit });
    }
    return runs.map((r) => tagRunSummary(entry, r));
  };

  /**
   * Resolve a session target from explicit `sessionKey`, `workspaceKey` + `runId`,
   * desktop-only `workspace`, or fallback to active workspace.
   * Rejects unregistered `workspaceKey` / `sessionKey` with 404.
   */
  const resolveEntry = ({ sessionKey, workspaceKey, workspace: explicitWorkspace, runId, allowUnregisteredPath = false } = {}) => {
    if (sessionKey !== undefined && sessionKey !== null && String(sessionKey).trim() !== '') {
      const parsed = parseSessionKey(String(sessionKey));
      if (!parsed) {
        throw Object.assign(new Error('Invalid sessionKey'), { code: 'INVALID_SESSION', status: 400 });
      }
      const entry = registry.get(parsed.workspaceKey);
      if (!entry) {
        throw Object.assign(new Error('Unknown workspace'), { code: 'UNKNOWN_WORKSPACE', status: 404 });
      }
      if (workspaceKey && String(workspaceKey).trim() && String(workspaceKey).trim() !== parsed.workspaceKey) {
        throw Object.assign(new Error('sessionKey does not match workspaceKey'), { code: 'INVALID_SESSION', status: 400 });
      }
      if (runId && String(runId).trim() && String(runId).trim() !== parsed.runId) {
        throw Object.assign(new Error('sessionKey does not match runId'), { code: 'INVALID_SESSION', status: 400 });
      }
      return {
        entry,
        workspaceKey: entry.workspaceKey,
        runId: parsed.runId,
        sessionKey: `${entry.workspaceKey}__${parsed.runId}`,
      };
    }

    if (workspaceKey !== undefined && workspaceKey !== null && String(workspaceKey).trim() !== '') {
      const key = String(workspaceKey).trim();
      if (!WORKSPACE_KEY_RE.test(key)) {
        throw Object.assign(new Error('Invalid workspaceKey'), { code: 'INVALID_WORKSPACE', status: 400 });
      }
      const entry = registry.get(key);
      if (!entry) {
        throw Object.assign(new Error('Unknown workspace'), { code: 'UNKNOWN_WORKSPACE', status: 404 });
      }
      const rid = typeof runId === 'string' && runId.trim() ? runId.trim() : undefined;
      return {
        entry,
        workspaceKey: entry.workspaceKey,
        runId: rid,
        sessionKey: rid ? sessionKeyFor(entry.workspaceKey, rid) : undefined,
      };
    }

    if (allowUnregisteredPath && typeof explicitWorkspace === 'string' && explicitWorkspace.trim()) {
      const { entry } = registerEntry(explicitWorkspace.trim());
      const rid = typeof runId === 'string' && runId.trim() ? runId.trim() : undefined;
      return {
        entry,
        workspaceKey: entry.workspaceKey,
        runId: rid,
        sessionKey: rid ? sessionKeyFor(entry.workspaceKey, rid) : undefined,
      };
    }

    const entry = activeEntry();
    const rid = typeof runId === 'string' && runId.trim() ? runId.trim() : undefined;
    return {
      entry,
      workspaceKey: entry.workspaceKey,
      runId: rid,
      sessionKey: rid ? sessionKeyFor(entry.workspaceKey, rid) : undefined,
    };
  };

  /**
   * Read a run snapshot from a registered workspace entry (live worker if running,
   * else direct disk read via claw SDK, falling back to lazy worker spawn for mock SDKs).
   */
  const loadRunSnapshotForEntry = async (entry, targetRunId) => {
    const rid = String(targetRunId ?? '').trim();
    if (!rid || rid === 'latest' || rid === '.' || rid === '..' || !RUN_ID_RE.test(rid)) {
      throw Object.assign(new Error('Invalid run id'), { code: 'INVALID_RUN', status: 400 });
    }
    const sk = sessionKeyFor(entry.workspaceKey, rid);
    if (entry.worker?.alive) {
      const snap = await entry.worker.request('getRunSnapshot', { runId: rid });
      const normalizedState = snap?.state ? slimStateForUi(snap.state) : undefined;
      const events = Array.isArray(snap?.events) ? snap.events : [];
      return {
        runId: snap.runId || rid,
        workspaceKey: entry.workspaceKey,
        workspaceName: entry.name,
        sessionKey: sk,
        workspace: entry.workspace,
        runDir: snap.runDir || '',
        ...(normalizedState ? { state: normalizedState } : {}),
        events,
        lastSeq: typeof snap.lastSeq === 'number' && Number.isSafeInteger(snap.lastSeq)
          ? snap.lastSeq
          : computeEventsLastSeq(events),
        running: Boolean(snap.running) || entry.worker.runningRunIds.includes(rid),
      };
    }

    // Idle registered workspace without a live worker: prefer zero-subprocess disk read
    let resolvedDir = '';
    try {
      const candidate = safeResolveRunDir(entry.workspace, rid, '');
      if (existsSync(candidate)) resolvedDir = candidate;
    } catch { /* ignore */ }
    if (!resolvedDir && typeof claw.resolveRunDirectory === 'function') {
      resolvedDir = await claw.resolveRunDirectory(rid, entry.workspace).catch(() => '');
    }
    let diskState;
    if (resolvedDir && existsSync(join(resolvedDir, 'state.json'))) {
      try {
        diskState = JSON.parse(await readFile(join(resolvedDir, 'state.json'), 'utf8'));
      } catch { /* ignore */ }
    }
    const events = resolvedDir ? await readRunEventsFile(resolvedDir, rid) : [];
    if (!diskState && events.length === 0) {
      if (typeof claw.listRecentRuns === 'function') {
        const runs = await claw.listRecentRuns(entry.workspace).catch(() => []);
        if (!runs.some((r) => r.runId === rid)) {
          throw Object.assign(new Error('Unknown session in this workspace'), { code: 'RUN_NOT_FOUND', status: 404 });
        }
      } else {
        // Mock SDK without listRecentRuns: lazily spawn worker to serve in-memory runs
        const { worker } = await ensureWorkerForEntry(entry, false);
        const snap = await worker.request('getRunSnapshot', { runId: rid });
        const normalizedState = snap?.state ? slimStateForUi(snap.state) : undefined;
        const workerEvents = Array.isArray(snap?.events) ? snap.events : [];
        return {
          runId: snap.runId || rid,
          workspaceKey: entry.workspaceKey,
          workspaceName: entry.name,
          sessionKey: sk,
          workspace: entry.workspace,
          runDir: snap.runDir || '',
          ...(normalizedState ? { state: normalizedState } : {}),
          events: workerEvents,
          lastSeq: typeof snap.lastSeq === 'number' && Number.isSafeInteger(snap.lastSeq)
            ? snap.lastSeq
            : computeEventsLastSeq(workerEvents),
          running: Boolean(snap.running) || worker.runningRunIds.includes(rid),
        };
      }
    }
    const normalizedState = diskState ? slimStateForUi(diskState) : undefined;
    return {
      runId: rid,
      workspaceKey: entry.workspaceKey,
      workspaceName: entry.name,
      sessionKey: sk,
      workspace: entry.workspace,
      runDir: resolvedDir,
      ...(normalizedState ? { state: normalizedState } : {}),
      events,
      lastSeq: computeEventsLastSeq(events),
      running: false,
    };
  };

  /**
   * Delete a run on a registered workspace (delegates to live worker if alive,
   * otherwise cleans disk directly without spawning a worker).
   */
  const deleteRunForEntry = async (entry, runId, explicitDir = '') => {
    const rid = String(runId ?? '').trim();
    if (!rid && !explicitDir) {
      throw Object.assign(new Error('Invalid run id'), { code: 'INVALID_RUN', status: 400 });
    }
    if (rid && (!RUN_ID_RE.test(rid) || rid === '.' || rid === '..')) {
      throw Object.assign(new Error('Invalid run id'), { code: 'INVALID_RUN', status: 400 });
    }
    let wasActive = false;
    if (entry.worker?.alive) {
      const res = await entry.worker.request('deleteRun', {
        runId: rid,
        ...(explicitDir ? { directory: explicitDir } : {}),
      });
      wasActive = Boolean(res?.wasActive);
    } else {
      const targetDir = safeResolveRunDir(entry.workspace, rid, explicitDir);
      if (existsSync(targetDir)) {
        await rm(targetDir, { recursive: true, force: true });
      }
      if (rid && typeof claw.removeRunIndexEntry === 'function') {
        await claw.removeRunIndexEntry(entry.workspace, rid).catch(() => {});
      }
      for (const latestFile of [
        join(entry.workspace, '.clawminions', 'latest.json'),
        join(entry.workspace, '.claw', 'latest.json'),
      ]) {
        if (!existsSync(latestFile)) continue;
        try {
          const latest = JSON.parse(await readFile(latestFile, 'utf8'));
          const latestMatch =
            (rid && latest?.runId === rid) ||
            (typeof latest?.directory === 'string' && sameWorkspace(latest.directory, targetDir));
          if (latestMatch) await unlink(latestFile).catch(() => {});
        } catch { /* ignore */ }
      }
    }
    return {
      ok: true,
      wasActive,
      runId: rid,
      workspaceKey: entry.workspaceKey,
      sessionKey: rid ? sessionKeyFor(entry.workspaceKey, rid) : undefined,
    };
  };

  const callActive = (method, params = {}, remote = false) => activeWorker().request(method, params, remote);

  const callTarget = async (targetSpec, method, params = {}, remote = false) => {
    const resolved = resolveEntry(targetSpec);
    const { worker } = await ensureWorkerForEntry(resolved.entry, false);
    const forwardParams = { ...params };
    delete forwardParams.sessionKey;
    delete forwardParams.workspaceKey;
    if (resolved.runId && !forwardParams.runId && method !== 'switchSessionToRun' && method !== 'startGoal' && method !== 'startNewSession') {
      forwardParams.runId = resolved.runId;
    }
    const result = await worker.request(method, forwardParams, remote);
    return { result, resolved, entry: resolved.entry, worker };
  };

  // Serialize writes from all windows/workers: settings.json is shared and uses read-modify-write.
  let settingsWrites = Promise.resolve();
  const callSettings = async (target, method, params, write) => {
    const { workspaceKey } = resolveEntry(target);
    const run = async () => {
      const { result } = await callTarget({ workspaceKey }, method, params);
      if (write && params.scope !== 'project' && params.scope !== 'inherit') {
        // Refresh on next use, without restarting background plugins during a running task.
        for (const other of registry.values()) {
          if (other.workspaceKey !== workspaceKey && other.worker?.alive) other.worker.settingsStale = true;
        }
      }
      return result;
    };
    const pending = settingsWrites.then(run);
    if (write) settingsWrites = pending.catch(() => {});
    return pending;
  };

  const hostAppVersion = (typeof claw?.APP_VERSION === 'string' && claw.APP_VERSION.trim()) || undefined;

  const decorateReadyPayload = (entry, rawPayload) => {
    const recentRuns = Array.isArray(rawPayload?.recentRuns)
      ? rawPayload.recentRuns.map((r) => tagRunSummary(entry, r))
      : [];
    const runningRunIds = Array.isArray(rawPayload?.runningRunIds)
      ? [...rawPayload.runningRunIds]
      : (entry.worker ? [...entry.worker.runningRunIds] : []);
    const appVersion = (typeof rawPayload?.appVersion === 'string' && rawPayload.appVersion.trim())
      || hostAppVersion;
    return {
      ...rawPayload,
      ...(appVersion ? { appVersion } : {}),
      workspace: entry.workspace,
      workspaceKey: entry.workspaceKey,
      projectName: rawPayload?.projectName || entry.name,
      recentRuns,
      runningRunIds,
      runningSessionKeys: collectAllRunningSessionKeys(),
    };
  };

  const bridge = {
    get appVersion() {
      return activeEntry().worker?.ready?.appVersion || hostAppVersion;
    },
    get workspace() { return activeEntry().workspace; },
    get workspaceKey() { return activeEntry().workspaceKey; },
    get workspaceName() { return activeEntry().name; },
    get runDir() { return activeEntry().worker?.ready?.runDir || ''; },
    get models() { return activeEntry().worker?.ready?.models || {}; },
    onFrame(listener) { frameListeners.add(listener); return () => frameListeners.delete(listener); },
    onEvent(listener) { eventListeners.add(listener); return () => eventListeners.delete(listener); },
    onRunEvent(listener) { return bridge.onEvent(listener); },
    onState(listener) { stateListeners.add(listener); return () => stateListeners.delete(listener); },
    onRunState(listener) { return bridge.onState(listener); },
    onActiveRunsChange(listener) { activeRunsListeners.add(listener); return () => activeRunsListeners.delete(listener); },
    onResourcesChange(listener) { resourceListeners.add(listener); return () => resourceListeners.delete(listener); },
    onRunDeleted(listener) { runDeletedListeners.add(listener); return () => runDeletedListeners.delete(listener); },
    onRunsUpdated(listener) { runsUpdatedListeners.add(listener); return () => runsUpdatedListeners.delete(listener); },

    sessionKeyFor,
    workspaceKeyFor,
    parseSessionKey,
    resolveEntry,
    getEntryByKey,
    getActiveEntry: () => activeEntry(),
    listRegisteredWorkspaces: () =>
      [...registry.values()].map((e) => ({
        workspaceKey: e.workspaceKey,
        workspace: e.workspace,
        name: e.name,
        active: e.workspaceKey === activeKey,
        runningCount: e.worker ? e.worker.runningRunIds.length : 0,
      })),

    registerWorkspaces: (workspaces = []) => {
      const added = [];
      for (const raw of Array.isArray(workspaces) ? workspaces : []) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const normalized = normalizeWorkspace(raw);
        if (!isExistingDirectory(normalized)) continue;
        const { entry, added: wasAdded } = registerEntry(normalized);
        if (wasAdded) added.push(entry);
      }
      return {
        addedCount: added.length,
        workspaces: [...registry.values()].map((e) => ({
          workspaceKey: e.workspaceKey,
          workspace: e.workspace,
          name: e.name,
        })),
      };
    },

    unregisterWorkspace: async ({ workspace: rawPath, workspaceKey: rawKey } = {}) => {
      let key = typeof rawKey === 'string' && WORKSPACE_KEY_RE.test(rawKey.trim()) ? rawKey.trim() : '';
      if (!key && typeof rawPath === 'string' && rawPath.trim()) {
        key = workspaceKeyFor(rawPath);
      }
      if (!key || key === activeKey) return { ok: true, removed: false };
      const entry = registry.get(key);
      if (!entry) return { ok: true, removed: false };
      if (entry.worker && entry.worker.runningRunIds.length > 0) {
        return { ok: true, removed: false };
      }
      if (entry.worker) {
        await entry.worker.stop().catch(() => {});
        entry.worker = null;
      }
      registry.delete(key);
      return { ok: true, removed: true };
    },

    listActiveRunIds: () => collectActiveRunningRunIds(),
    listAllRunningRunIds: () => collectAllRunningRunIds(),
    listAllRunningSessionKeys: () => collectAllRunningSessionKeys(),

    listRecentRuns: async (targetWorkspaceKey) => {
      if (targetWorkspaceKey) {
        const entry = getEntryByKey(targetWorkspaceKey);
        if (!entry) throw Object.assign(new Error('Unknown workspace'), { code: 'UNKNOWN_WORKSPACE', status: 404 });
        return listRunsForEntry(entry).catch(() => []);
      }
      return listRunsForEntry(activeEntry()).catch(() => []);
    },

    listAllRecentRuns: async (filterWorkspaceKey) => {
      let entries;
      if (filterWorkspaceKey) {
        const entry = getEntryByKey(filterWorkspaceKey);
        if (!entry) throw Object.assign(new Error('Unknown workspace'), { code: 'UNKNOWN_WORKSPACE', status: 404 });
        entries = [entry];
      } else {
        entries = [...registry.values()];
      }
      const perWorkspace = await Promise.all(
        entries.map(async (entry) => ({
          entry,
          runs: await listRunsForEntry(entry).catch(() => []),
        })),
      );
      const merged = perWorkspace.flatMap(({ runs }) => runs);
      if (perWorkspace.length > 1) {
        merged.sort((a, b) => {
          const ta = Date.parse(a?.updatedAt || '') || 0;
          const tb = Date.parse(b?.updatedAt || '') || 0;
          return tb - ta;
        });
      }
      const workspaces = [...registry.values()].map((e) => {
        const found = perWorkspace.find((item) => item.entry.workspaceKey === e.workspaceKey);
        return {
          workspaceKey: e.workspaceKey,
          name: e.name,
          active: e.workspaceKey === activeKey,
          ...(found ? { runCount: found.runs.length } : {}),
          runningCount: e.worker ? e.worker.runningRunIds.length : 0,
        };
      });
      return { runs: merged, workspaces };
    },

    listWorkspaceRuns: async (workspaces = [], limits) => {
      const targets = [];
      const seen = new Set();
      let newlyAdded = 0;
      for (const raw of [activeEntry().workspace, ...(Array.isArray(workspaces) ? workspaces : [])]) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const normalized = normalizeWorkspace(raw);
        const wsKey = workspaceKeyFor(normalized);
        if (seen.has(wsKey)) continue;
        seen.add(wsKey);
        if (!isExistingDirectory(normalized)) continue;
        const { entry, added } = registerEntry(normalized);
        if (added) newlyAdded++;
        targets.push(entry);
      }
      const groups = await Promise.all(
        targets.map(async (entry) => ({
          workspace: entry.workspace,
          workspaceKey: entry.workspaceKey,
          name: entry.name,
          ...await readWorkspaceRunPage(entry.workspace, limits, limit => listRunsForEntry(entry, limit)),
        })),
      );
      return { groups, newlyAdded };
    },

    getRunSnapshotForTarget: async (targetSpec) => {
      const resolved = resolveEntry(targetSpec);
      if (!resolved.runId) {
        throw Object.assign(new Error('Invalid run id'), { code: 'INVALID_RUN', status: 400 });
      }
      return loadRunSnapshotForEntry(resolved.entry, resolved.runId);
    },

    getRunEventsSinceForTarget: async (targetSpec, sinceSeq) => {
      const resolved = resolveEntry(targetSpec);
      if (!resolved.runId || !resolved.entry.worker?.alive) return null;
      const res = await resolved.entry.worker.request('getRunEventsSince', { runId: resolved.runId, sinceSeq }).catch(() => null);
      return Array.isArray(res?.delta) ? res.delta : null;
    },

    deleteRunForTarget: async (targetSpec, explicitDir = '') => {
      const resolved = resolveEntry(targetSpec);
      return deleteRunForEntry(resolved.entry, resolved.runId, explicitDir);
    },

    callForTarget: callTarget,
    callSettings,

    getRunSnapshot: (runId) => loadRunSnapshotForEntry(activeEntry(), runId),
    getSnapshotPayload: async (targetWorkspaceKey) => {
      const entry = targetWorkspaceKey ? getEntryByKey(targetWorkspaceKey) : activeEntry();
      if (!entry) throw Object.assign(new Error('Unknown workspace'), { code: 'UNKNOWN_WORKSPACE', status: 404 });
      const { worker } = await ensureWorkerForEntry(entry, false);
      const raw = await worker.request('getSnapshot');
      return decorateReadyPayload(entry, raw);
    },

    selectWorkspace: async (target) => {
      const { entry, worker, created, payload } = await ensureWorker(target, true);
      const rawPayload = created
        ? payload
        : await worker.request('getSnapshot').catch(() => payload || worker.ready || {});
      worker.ready = { ...(worker.ready || {}), ...rawPayload };
      return decorateReadyPayload(entry, rawPayload);
    },

    switchSessionToRun: async (runIdOrDir, targetSpec = {}) => {
      const { result, entry, worker } = await callTarget(targetSpec, 'switchSessionToRun', { runIdOrDir });
      if (result?.runDir) worker.ready = { ...(worker.ready || {}), runDir: result.runDir };
      const rid = result?.runDir ? basename(result.runDir) : (typeof runIdOrDir === 'string' && RUN_ID_RE.test(runIdOrDir) ? runIdOrDir : '');
      return {
        ...result,
        workspaceKey: entry.workspaceKey,
        workspaceName: entry.name,
        ...(rid ? { runId: rid, sessionKey: sessionKeyFor(entry.workspaceKey, rid) } : {}),
      };
    },

    startGoal: async (goal, options = {}) => {
      const targetSpec = { workspaceKey: options.workspaceKey, workspace: options.workspace, allowUnregisteredPath: Boolean(options.allowUnregisteredPath) };
      const { result, entry, worker } = await callTarget(
        targetSpec,
        'startGoal',
        {
          goal,
          ...(options.detached ? { detached: true } : {}),
          ...(Array.isArray(options.attachments) && options.attachments.length ? { attachments: options.attachments } : {}),
        },
        Boolean(options.remote),
      );
      if (result?.runDir) worker.ready = { ...(worker.ready || {}), runDir: result.runDir };
      const rid = typeof result === 'string'
        ? result
        : (typeof result?.runId === 'string' && result.runId ? result.runId : basename(result?.runDir || worker.ready?.runDir || ''));
      return {
        ok: true,
        ...(rid ? { runId: rid, sessionKey: sessionKeyFor(entry.workspaceKey, rid) } : {}),
        workspaceKey: entry.workspaceKey,
        workspaceName: entry.name,
        ...(result?.runDir ? { runDir: result.runDir } : {}),
      };
    },

    startNewSession: async (goal, options = {}) => {
      const targetSpec = { workspaceKey: options.workspaceKey, workspace: options.workspace, allowUnregisteredPath: Boolean(options.allowUnregisteredPath) };
      const { result, entry, worker } = await callTarget(
        targetSpec,
        'startNewSession',
        {
          ...(goal ? { goal } : {}),
          ...(Array.isArray(options.attachments) && options.attachments.length ? { attachments: options.attachments } : {}),
        },
        Boolean(options.remote),
      );
      if (result?.runDir) worker.ready = { ...(worker.ready || {}), runDir: result.runDir };
      const rid = result?.runDir ? basename(result.runDir) : '';
      return {
        ok: true,
        workspaceKey: entry.workspaceKey,
        workspaceName: entry.name,
        ...(rid ? { runId: rid, sessionKey: sessionKeyFor(entry.workspaceKey, rid) } : {}),
        ...(result?.runDir ? { runDir: result.runDir } : {}),
      };
    },

    replyQuestion: (answer, runId, targetSpec = {}, attachments) =>
      callTarget(
        { ...targetSpec, runId },
        'replyQuestion',
        {
          answer,
          ...(runId ? { runId } : {}),
          ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
        },
      ),
    continueRun: (followUp, overrides = {}, targetSpec = {}) =>
      callTarget({ ...targetSpec, runId: overrides.runId }, 'continueRun', { followUp, ...overrides }),
    sendFromUser: (content, target, runId, targetSpec = {}, attachments) =>
      callTarget(
        { ...targetSpec, runId },
        'sendFromUser',
        {
          content,
          ...(Array.isArray(target) ? { targetIds: target } : target ? { targetId: target } : {}),
          ...(runId ? { runId } : {}),
          ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
        },
      ),
    stop: (reason, runId, targetSpec = {}) =>
      callTarget({ ...targetSpec, runId }, 'stop', { reason, ...(runId ? { runId } : {}) }),
    stopMinion: (targetId, reason, runId, targetSpec = {}) =>
      callTarget({ ...targetSpec, runId }, 'stopMinion', { targetId, reason, ...(runId ? { runId } : {}) }).then((r) => r.result),
    retryMinion: (targetId, runId, targetSpec = {}) =>
      callTarget({ ...targetSpec, runId }, 'retryMinion', { targetId, ...(runId ? { runId } : {}) }).then((r) => r.result),
    compactMinion: (targetId, options = {}, targetSpec = {}) =>
      callTarget({ ...targetSpec, runId: options.runId }, 'compactMinion', { targetId, ...options }).then((r) => r.result),
    exportRunArchive: (runId, directory, targetSpec = {}) =>
      callTarget({ ...targetSpec, runId }, 'exportRunArchive', { runId, ...(directory ? { directory } : {}) }).then((r) => r.result),
    importRunArchive: (archive, targetSpec = {}) =>
      callTarget(targetSpec, 'importRunArchive', { archive }).then((r) => r.result),
    listModelProfiles: () => activeEntry().worker?.ready?.profiles || [],
    getLimitsConfig: () => activeEntry().worker?.ready?.limits || {},
    getResourceStatus: () => activeEntry().worker?.ready?.resources || null,
    listPluginCommands: () => activeEntry().worker?.ready?.pluginCommands || [],
    getCompactConfig: () => callActive('getCompactConfig'),

    runPluginCommand: (name, args) => callActive('runPluginCommand', { name, args }),

    expandSkillCommand: (skillName, taskText) => callActive('expandSkillCommand', { skillName, taskText }),
    expandSkill: (skillName, taskText) => callActive('expandSkill', { skillName, taskText }),
    exportTraceReport: (outputPath, targetRunId, targetSpec = {}) =>
      callTarget({ ...targetSpec, runId: targetRunId }, 'exportTraceReport', {
        ...(outputPath ? { outputPath } : {}),
        ...(targetRunId ? { runId: targetRunId } : {}),
      }).then((r) => r.result?.path ?? r.result),

    async stopHost() {
      const workers = [...registry.values()].map((e) => e.worker).filter(Boolean);
      await Promise.all(workers.map((w) => w.stop().catch(() => {})));
      for (const e of registry.values()) e.worker = null;
    },
  };

  return {
    bridge,
    async start() {
      const { entry, payload } = await ensureWorker(workspace, true);
      return decorateReadyPayload(entry, payload);
    },
    async selectWorkspace(target) { return bridge.selectWorkspace(target); },
    async stop() { await bridge.stopHost(); },
    get registry() { return registry; },
    get activeWorkspace() { return activeEntry().workspace; },
    get activeWorkspaceKey() { return activeEntry().workspaceKey; },
  };
}
