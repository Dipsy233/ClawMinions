import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import type { LedgerSummary, RunMetaFile } from '../adapters/telemetry/index.js';
import type { JsonObject, RuntimeEvent } from '../core/types/index.js';
import { APP_VERSION } from '../shared/update.js';
import {
  isRecord,
  legacyWorkspaceRunsDir,
  workspaceRunsDir,
  writeFileAtomic,
} from './paths.js';
import { buildRunSummaryFromState, upsertRunIndexEntry } from './runs-index.js';
import type { RecentRunSummary } from './types.js';

export const RUN_ARCHIVE_SCHEMA = 'clawminions.run-archive' as const;
export const RUN_ARCHIVE_VERSION = 1 as const;
export const DEFAULT_MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;

const SAFE_RUN_ID_RE = /^[a-zA-Z0-9._-]+$/;

export interface ClawRunArchiveV1 {
  schema: typeof RUN_ARCHIVE_SCHEMA;
  version: typeof RUN_ARCHIVE_VERSION;
  exportedAt: string;
  appVersion: string;
  runId: string;
  meta: RunMetaFile;
  state: JsonObject;
  summary?: LedgerSummary;
  events: RuntimeEvent[];
}

export interface ExportRunArchiveOptions {
  workspace: string;
  runId: string;
  directory?: string;
  appVersion?: string;
}

export interface ImportRunArchiveOptions {
  workspace: string;
  archive: unknown;
  maxBytes?: number;
}

function assertSafeRunId(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value === '.' || value === '..' || value.includes('..') || !SAFE_RUN_ID_RE.test(value)) {
    throw new Error(`Invalid runId "${String(raw ?? '')}": must match /^[a-zA-Z0-9._-]+$/ without path traversal`);
  }
  return value;
}

function assertInsideDirectory(parentDir: string, childPath: string): string {
  const absParent = resolve(parentDir);
  const absChild = resolve(childPath);
  const rel = relative(absParent, absChild);
  if (!rel || rel === '..' || rel.startsWith('..') || resolve(absParent, rel) !== absChild) {
    throw new Error(`Refusing path outside "${absParent}": "${childPath}"`);
  }
  return absChild;
}

function normalizeIso(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

function normalizeGoal(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
}

function normalizePreview(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, 160);
  return cleaned || undefined;
}

function extractLastPreview(state: JsonObject): string | undefined {
  if (typeof state.output === 'string' && state.output.trim()) {
    return normalizePreview(state.output);
  }
  if (Array.isArray(state.userMessages) && state.userMessages.length > 0) {
    const last = state.userMessages[state.userMessages.length - 1];
    if (isRecord(last) && typeof last.content === 'string') {
      return normalizePreview(last.content);
    }
  }
  return undefined;
}

function normalizeMeta(
  rawMeta: unknown,
  state: JsonObject,
  runId: string,
  fallbackIso: string,
  summary?: LedgerSummary,
): RunMetaFile {
  const metaObj = isRecord(rawMeta) ? rawMeta : undefined;
  const stateUsage = isRecord(state.usage) ? state.usage : undefined;
  const stateTokens = typeof stateUsage?.totalTokens === 'number' && Number.isFinite(stateUsage.totalTokens)
    ? stateUsage.totalTokens
    : 0;
  const summaryTokens = typeof summary?.usage?.totalTokens === 'number' && Number.isFinite(summary.usage.totalTokens)
    ? summary.usage.totalTokens
    : 0;
  const metaTokens = typeof metaObj?.totalTokens === 'number' && Number.isFinite(metaObj.totalTokens) && metaObj.totalTokens >= 0
    ? metaObj.totalTokens
    : undefined;
  const totalTokens = Math.max(metaTokens ?? 0, summaryTokens, stateTokens);

  const minionsArr = Array.isArray(state.minions) ? state.minions : [];
  const metaMinions = typeof metaObj?.minionCount === 'number' && Number.isSafeInteger(metaObj.minionCount) && metaObj.minionCount >= 0
    ? metaObj.minionCount
    : minionsArr.length;

  const updatedAt = normalizeIso(metaObj?.updatedAt ?? state.updatedAt, fallbackIso);
  const createdAt = normalizeIso(metaObj?.createdAt ?? state.createdAt, updatedAt);
  const status = typeof metaObj?.status === 'string' && metaObj.status.trim()
    ? metaObj.status.trim()
    : (typeof state.status === 'string' && state.status.trim() ? state.status.trim() : 'stopped');
  const goal = normalizeGoal(metaObj?.goal ?? state.goal);
  const lastPreview = normalizePreview(metaObj?.lastPreview) ?? extractLastPreview(state);

  return {
    runId,
    goal,
    status,
    createdAt,
    updatedAt,
    totalTokens,
    minionCount: metaMinions,
    ...(lastPreview ? { lastPreview } : {}),
  };
}

async function resolveExportDirectory(options: ExportRunArchiveOptions): Promise<{ runId: string; dir: string }> {
  const runId = assertSafeRunId(options.runId);
  if (options.directory) {
    const dir = resolve(options.directory);
    if (!existsSync(dir)) {
      throw new Error(`Run directory does not exist: ${dir}`);
    }
    return { runId, dir };
  }
  const primaryRuns = workspaceRunsDir(options.workspace);
  const primaryDir = assertInsideDirectory(primaryRuns, join(primaryRuns, runId));
  if (existsSync(primaryDir)) return { runId, dir: primaryDir };

  const legacyRuns = legacyWorkspaceRunsDir(options.workspace);
  const legacyDir = assertInsideDirectory(legacyRuns, join(legacyRuns, runId));
  if (existsSync(legacyDir)) return { runId, dir: legacyDir };

  throw new Error(`Run "${runId}" not found in workspace "${options.workspace}"`);
}

async function readEventsJsonl(filePath: string): Promise<RuntimeEvent[]> {
  if (!existsSync(filePath)) return [];
  const raw = await readFile(filePath, 'utf8');
  const events: RuntimeEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isRecord(parsed) || typeof parsed.type !== 'string') continue;
      if (parsed.ephemeral === true) continue;
      events.push(parsed as unknown as RuntimeEvent);
    } catch {
      // Tolerate truncated trailing JSONL line from crashed runs.
    }
  }
  return events;
}

/**
 * Export a single run into a self-contained, credential-free `.clawrun.json` v1 archive.
 * Reads only the run ledger artifacts (`state.json`, `meta.json`, `summary.json`, `events.jsonl`).
 */
export async function exportRunArchive(options: ExportRunArchiveOptions): Promise<ClawRunArchiveV1> {
  const { runId, dir } = await resolveExportDirectory(options);
  const statePath = join(dir, 'state.json');
  if (!existsSync(statePath)) {
    throw new Error(`Run "${runId}" is missing state.json`);
  }

  const [stateRaw, stateStat, metaRaw, summaryRaw, events] = await Promise.all([
    readFile(statePath, 'utf8'),
    stat(statePath),
    readFile(join(dir, 'meta.json'), 'utf8').catch(() => undefined),
    readFile(join(dir, 'summary.json'), 'utf8').catch(() => undefined),
    readEventsJsonl(join(dir, 'events.jsonl')),
  ]);

  let parsedState: unknown;
  try {
    parsedState = JSON.parse(stateRaw);
  } catch (err) {
    throw new Error(`Failed to parse state.json for run "${runId}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(parsedState)) {
    throw new Error(`Invalid state.json for run "${runId}": expected a JSON object`);
  }

  let parsedMeta: unknown;
  if (metaRaw) {
    try { parsedMeta = JSON.parse(metaRaw); } catch { /* synthesize from state */ }
  }

  let parsedSummary: LedgerSummary | undefined;
  if (summaryRaw) {
    try {
      const candidate: unknown = JSON.parse(summaryRaw);
      if (isRecord(candidate)) parsedSummary = candidate as unknown as LedgerSummary;
    } catch { /* ignore malformed summary.json */ }
  }

  const fallbackIso = stateStat.mtime.toISOString();
  const meta = normalizeMeta(parsedMeta, parsedState as JsonObject, runId, fallbackIso, parsedSummary);

  return {
    schema: RUN_ARCHIVE_SCHEMA,
    version: RUN_ARCHIVE_VERSION,
    exportedAt: new Date().toISOString(),
    appVersion: options.appVersion ?? APP_VERSION,
    runId,
    meta,
    state: parsedState as JsonObject,
    ...(parsedSummary ? { summary: parsedSummary } : {}),
    events,
  };
}

function parseArchiveInput(archive: unknown, maxBytes: number): Record<string, unknown> {
  if (typeof archive === 'string') {
    const byteLength = Buffer.byteLength(archive, 'utf8');
    if (byteLength > maxBytes) {
      throw new Error(`Archive exceeds maximum allowed size (${byteLength} > ${maxBytes} bytes)`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(archive);
    } catch (err) {
      throw new Error(`Invalid archive JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!isRecord(parsed)) {
      throw new Error('Invalid run archive: root value must be a JSON object');
    }
    return parsed;
  }

  if (!isRecord(archive)) {
    throw new Error('Invalid run archive: expected a JSON object or JSON string');
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify(archive), 'utf8');
  if (serializedBytes > maxBytes) {
    throw new Error(`Archive exceeds maximum allowed size (${serializedBytes} > ${maxBytes} bytes)`);
  }
  return archive;
}

function chooseAvailableRunId(runsRoot: string, baseRunId: string): { finalRunId: string; targetDir: string } {
  const initialDir = assertInsideDirectory(runsRoot, join(runsRoot, baseRunId));
  if (!existsSync(initialDir)) {
    return { finalRunId: baseRunId, targetDir: initialDir };
  }
  for (let attempt = 0; attempt < 32; attempt++) {
    const suffix = randomBytes(2).toString('hex');
    const candidateId = `${baseRunId}-import-${suffix}`;
    const candidateDir = assertInsideDirectory(runsRoot, join(runsRoot, candidateId));
    if (!existsSync(candidateDir)) {
      return { finalRunId: candidateId, targetDir: candidateDir };
    }
  }
  const fallbackId = `${baseRunId}-import-${Date.now().toString(36)}`;
  return {
    finalRunId: fallbackId,
    targetDir: assertInsideDirectory(runsRoot, join(runsRoot, fallbackId)),
  };
}

/**
 * Validate and import a `.clawrun.json` v1 archive into `<workspace>/.clawminions/runs/<runId>/`,
 * resolving runId collisions safely and registering the run in `runs-index.json`.
 */
export async function importRunArchive(options: ImportRunArchiveOptions): Promise<RecentRunSummary> {
  const maxBytes = typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? Math.floor(options.maxBytes)
    : DEFAULT_MAX_ARCHIVE_BYTES;

  const parsed = parseArchiveInput(options.archive, maxBytes);

  if (parsed.schema !== RUN_ARCHIVE_SCHEMA) {
    throw new Error(`Unsupported archive schema "${String(parsed.schema ?? '')}": expected "${RUN_ARCHIVE_SCHEMA}"`);
  }
  if (parsed.version !== RUN_ARCHIVE_VERSION) {
    throw new Error(`Unsupported archive version "${String(parsed.version ?? '')}": expected ${RUN_ARCHIVE_VERSION}`);
  }
  if (!isRecord(parsed.state)) {
    throw new Error('Invalid run archive: "state" must be a JSON object');
  }
  if (typeof parsed.state.rootId !== 'string' || !parsed.state.rootId.trim()) {
    throw new Error('Invalid run archive: "state.rootId" must be a non-empty string');
  }
  if (!Array.isArray(parsed.state.minions)) {
    throw new Error('Invalid run archive: "state.minions" must be an array');
  }
  for (let i = 0; i < parsed.state.minions.length; i++) {
    const item = parsed.state.minions[i];
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) {
      throw new Error(`Invalid run archive: "state.minions[${i}]" must be an object with a non-empty string id`);
    }
  }
  if (!Array.isArray(parsed.events)) {
    throw new Error('Invalid run archive: "events" must be an array');
  }

  const baseRunId = assertSafeRunId(parsed.runId);
  const runsRoot = workspaceRunsDir(options.workspace);
  await mkdir(runsRoot, { recursive: true });
  const { finalRunId, targetDir } = chooseAvailableRunId(runsRoot, baseRunId);

  const nowIso = new Date().toISOString();
  const nextState: JsonObject = structuredClone(parsed.state) as JsonObject;
  nextState.runId = finalRunId;
  // Imported archives have no live backing process; normalize active "running" status to "stopped".
  if (nextState.status === 'running') {
    nextState.status = 'stopped';
    if (typeof nextState.reason !== 'string' || !nextState.reason.trim()) {
      nextState.reason = 'Imported from archive';
    }
  }

  const nextSummary: LedgerSummary | undefined = isRecord(parsed.summary)
    ? { ...(structuredClone(parsed.summary) as unknown as LedgerSummary), runId: finalRunId }
    : undefined;

  const nextMeta = normalizeMeta(parsed.meta, nextState, finalRunId, nowIso, nextSummary);
  if (nextMeta.status === 'running') nextMeta.status = 'stopped';

  const nextEvents: Array<RuntimeEvent & { runId: string }> = [];
  for (const item of parsed.events) {
    if (!isRecord(item) || typeof item.type !== 'string' || !item.type.trim()) continue;
    if (item.ephemeral === true) continue;
    nextEvents.push({
      ...(structuredClone(item) as unknown as RuntimeEvent),
      runId: finalRunId,
    });
  }

  const eventsPayload = nextEvents.length
    ? `${nextEvents.map(ev => JSON.stringify(ev)).join('\n')}\n`
    : '';

  await mkdir(targetDir, { recursive: true });
  await Promise.all([
    writeFileAtomic(join(targetDir, 'state.json'), `${JSON.stringify(nextState)}\n`),
    writeFileAtomic(join(targetDir, 'meta.json'), `${JSON.stringify(nextMeta)}\n`),
    ...(nextSummary ? [writeFileAtomic(join(targetDir, 'summary.json'), `${JSON.stringify(nextSummary, null, 2)}\n`)] : []),
    writeFileAtomic(join(targetDir, 'events.jsonl'), eventsPayload),
  ]);

  const summary = buildRunSummaryFromState({
    runId: finalRunId,
    directory: targetDir,
    state: nextState,
    totalTokens: nextMeta.totalTokens,
    createdAt: nextMeta.createdAt,
    updatedAt: nextMeta.updatedAt,
  });
  summary.goal = nextMeta.goal;
  summary.status = nextMeta.status;
  summary.minions = nextMeta.minionCount;
  if (nextMeta.lastPreview) summary.lastPreview = nextMeta.lastPreview;

  await upsertRunIndexEntry(options.workspace, summary);
  return summary;
}
