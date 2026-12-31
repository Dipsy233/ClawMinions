import type { CapabilityContext, CapabilityGrant, JsonObject, MinionSpec } from '../../core/types/index.js';
import { prepareTrackedRead, readWorkspaceSlice, type WorkspaceSliceRef, type WorkspaceTrackerPort } from '../workspace/index.js';
import { string } from './schemas.js';

export const clip = (value: string, size: number): string => value.length > size ? `${value.slice(0, size)}…` : value;
export const MAX_SEED_TOTAL_CHARS = 12_000;
export const MAX_SEED_FILE_CHARS = 4_000;

export function normalizeSeedRefs(raw: unknown): WorkspaceSliceRef[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('seedFiles must be an array');
  return raw.map(item => {
    if (typeof item === 'string' && item.trim()) return { path: item };
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const entry = item as JsonObject;
      return {
        path: string(entry, 'path'),
        ...(entry.startLine === undefined || entry.startLine === null ? {} : { startLine: entry.startLine as number }),
        ...(entry.endLine === undefined || entry.endLine === null || entry.endLine === 0 ? {} : { endLine: entry.endLine as number }),
      };
    }
    throw new Error('Each seedFiles entry must be a file path string or { path, startLine?, endLine? }');
  });
}

/** Drop null values and blank-string placeholders on optional spec fields produced by strict-filling gateways. */
export function cleanSpawnSpec(raw: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    if ((k === 'manager' || k === 'start' || k === 'waitMode' || k === 'initialMessage') && typeof v === 'string' && !v.trim()) continue;
    out[k] = v;
  }
  return out;
}

export type SeedSlice = Awaited<ReturnType<typeof readWorkspaceSlice>> & { digest: string | null; requestedEnd: number };

/** One launch only: cache bounded text and its read-time fingerprint, never whole files or live tracker state. */
export function seedBatch(ctx: CapabilityContext, tracker?: WorkspaceTrackerPort) {
  const cache = new Map<string, SeedSlice>();
  return async (raw: JsonObject, common: WorkspaceSliceRef[] = []) => {
    if (raw.initialMessage !== undefined && typeof raw.initialMessage !== 'string') throw new Error('initialMessage must be a string');
    const refs = raw.seedFiles === undefined ? common : [...common, ...normalizeSeedRefs(raw.seedFiles)];
    if (refs.length) ctx.requireCapability?.('read');
    const seen = new Set<string>();
    const slices: SeedSlice[] = [];
    const blocks: string[] = [];
    let remaining = MAX_SEED_TOTAL_CHARS;
    for (const ref of refs) {
      const range = JSON.stringify(ref);
      if (seen.has(range)) continue;
      seen.add(range);
      if (remaining <= 0) {
        blocks.push(`[Remaining seedFiles omitted: ${MAX_SEED_TOTAL_CHARS}-char preload limit reached]`);
        break;
      }
      const limit = Math.min(MAX_SEED_FILE_CHARS, remaining);
      const key = `${limit}:${range}`;
      let slice = cache.get(key);
      if (!slice) {
        const prepared = tracker && await prepareTrackedRead(ctx.workspace, ref, ctx.signal);
        const data = prepared ? await prepared.read(limit, { strictText: true })
          : await readWorkspaceSlice(ctx.workspace, ref, { limit, signal: ctx.signal, strictText: true });
        slice = { ...data, digest: prepared?.digest ?? null, requestedEnd: ref.endLine ?? Number.MAX_SAFE_INTEGER };
        cache.set(key, slice);
      }
      slices.push(slice);
      remaining -= slice.content.length;
      blocks.push(`--- ${slice.path} (lines ${slice.startLine}-${slice.endLine}) ---\n${slice.content}`);
    }
    const { seedFiles: _refs, ...spec } = raw;
    if (blocks.length) {
      const base = typeof spec.initialMessage === 'string' ? spec.initialMessage : 'Begin the task described in your instructions.';
      spec.initialMessage = `${base}\n\n[Seeded workspace files]\n${blocks.join('\n\n')}`;
    }
    return { spec: spec as unknown as MinionSpec, slices };
  };
}

export function recordSeeds(tracker: WorkspaceTrackerPort, id: string, slices: SeedSlice[]): void {
  for (const s of slices) {
    tracker.recordRead(s.resolvedPath, id, s.digest);
    tracker.recordReadSlice(s.resolvedPath, id, s.startLine, s.requestedEnd, s.endLine, s.digest, s.truncated);
  }
}

/** Allow omitted delegable (defaults to false) or bare capability name strings for ergonomic spawning. */
export function normalizeGrants(raw: unknown): CapabilityGrant[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    return trimmed.split(/[\s,]+/).filter(Boolean).map(name => ({ name, delegable: false }));
  }
  if (!Array.isArray(raw)) throw new Error('capabilities must be an array of tool names (e.g. ["read", "write"])');
  return raw.map(item => {
    if (typeof item === 'string' && item.trim()) return { name: item.trim(), delegable: false };
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid capabilities entry');
    const { name, delegable, deferred } = item as Record<string, unknown>;
    if (typeof name !== 'string' || !name.trim()) throw new Error('Capability name must be a nonempty string');
    if (delegable != null && typeof delegable !== 'boolean') throw new Error('delegable must be a boolean');
    if (deferred != null && typeof deferred !== 'boolean') throw new Error('deferred must be a boolean');
    return { name: name.trim(), delegable: delegable ?? false, ...(deferred == null ? {} : { deferred }) };
  });
}

export function mergeTeamGrants(common: CapabilityGrant[], individual: CapabilityGrant[]): CapabilityGrant[] {
  const merged = new Map<string, CapabilityGrant>();
  for (const g of common) merged.set(g.name, { ...g });
  for (const g of individual) {
    const prev = merged.get(g.name);
    if (!prev) {
      merged.set(g.name, { ...g });
    } else {
      merged.set(g.name, {
        name: g.name,
        delegable: prev.delegable || g.delegable,
        ...(prev.deferred && g.deferred === true ? { deferred: true } : {}),
      });
    }
  }
  return [...merged.values()];
}

/** Optional capability enabling minions to lazily load deferred capability bundles into their active tool schemas. */
