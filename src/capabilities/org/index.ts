import { readFile, stat } from 'node:fs/promises';
import type { AcceptanceGate, Capability, CapabilityContext, CapabilityGrant, JsonObject, Message, Minion, MinionSpec, SnapshotAdapter, WaitMode } from '../../core/types/index.js';
import {
  listWorkspaceRelativeFiles, localPath, prepareTrackedRead, readWorkspaceSlice, runShell, snapshotProtectedDigests,
  type WorkspaceSliceRef, type WorkspaceTracker,
} from '../workspace/index.js';

const string = (args: JsonObject, key: string): string => {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} must be a nonempty string`);
  return value;
};
const schema = (properties: JsonObject, required: string[] = []): JsonObject => ({ type: 'object', properties, required, additionalProperties: false });
const text = { type: 'string' };
const positive = { type: 'integer', minimum: 1 };
const grants = {
  type: 'array',
  description: 'Tool names (e.g. ["workspace.read"]) or {name, delegable?, deferred?} objects.',
  items: {
    anyOf: [
      text,
      {
        type: 'object',
        properties: { name: text, delegable: { type: 'boolean' }, deferred: { type: 'boolean' } },
        required: ['name'],
        additionalProperties: false,
      },
    ],
  },
};
const seedFileItem = {
  type: 'object',
  properties: { path: text, startLine: positive, endLine: positive },
  required: ['path'],
  additionalProperties: false,
};
const seedFilesSchema = {
  type: 'array',
  description: 'Optional workspace paths or {path, startLine?, endLine?} preloaded into initialMessage.',
  items: { anyOf: [text, seedFileItem] },
};
const waitModeEnum = {
  type: 'string',
  enum: ['all', 'any'],
  description: '"all" (default) waits for every target; "any" wakes on the first settled target.',
};
const gateSchema = {
  type: 'object',
  description: 'Objective acceptance checks verified automatically before org.complete succeeds.',
  properties: {
    requiredFiles: { type: 'array', items: text },
    forbiddenPatterns: { type: 'array', items: text },
    protectedPaths: { type: 'array', items: text },
    command: text,
    clear: { type: 'boolean' },
  },
  additionalProperties: false,
};
const specProperties = {
  name: text,
  brief: { type: 'string', description: 'Shared mission and interface contracts.' },
  instructions: text,
  model: text,
  writablePaths: {
    type: 'array',
    items: text,
    description: 'Relative path/glob write boundary; prefix "!" to exclude (e.g. ["src/", "!*.test.ts"]).',
  },
  capabilities: grants,
  contacts: {
    type: 'array',
    items: text,
    description: 'Additional live peer IDs or unique names to connect bi-directionally (e.g. linking new members to existing peers).',
  },
  initialMessage: text,
};
const configurePatchProperties = {
  ...specProperties,
  addCapabilities: {
    ...grants,
    description: 'Additive tool grants merged onto existing capabilities without revoking current tools (upgrading delegable/deferred as needed).',
  },
  addWritablePaths: {
    type: 'array',
    items: text,
    description: 'Additive relative paths/globs appended to existing writablePaths without removing current scope.',
  },
  addContacts: {
    type: 'array',
    items: text,
    description: 'Additive live peer IDs or unique names to connect without removing existing contacts.',
  },
  waitFor: { type: 'array', items: text, description: 'Peer IDs or unique names to await at 0 tokens before waking.' },
  waitMode: { ...waitModeEnum, description: 'Wait for all (default) or any. Without waitFor, switch an active wait in place, keeping progress.' },
};
const stepBackSchema = {
  type: 'boolean',
  description: 'Sleep after launch. This grants nothing: for direct final delivery include org.complete in the chosen member’s capabilities.',
};
const spawnProperties = {
  ...specProperties,
  manager: {
    type: 'string',
    description: 'Live member ID/name (or peer name in the same spawn_team batch) who becomes parentId, owning configure/retire and receiving failure alerts instead of caller.',
  },
  start: {
    type: 'string',
    enum: ['now', 'standby'],
    description: '"now" (default) wakes immediately; "standby" sleeps at 0 tokens until messaged.',
  },
  waitFor: { type: 'array', items: text, description: 'Peer IDs or unique names to await at 0 tokens before waking.' },
  waitMode: waitModeEnum,
  seedFiles: seedFilesSchema,
  gate: gateSchema,
  stepBack: stepBackSchema,
};
const spawnSchema = schema(spawnProperties, ['name', 'instructions', 'model', 'capabilities']);
const memberProperties = (() => {
  const { gate: _gate, stepBack: _stepBack, ...rest } = spawnProperties;
  return rest;
})();
const spawnTeamSchema = schema({
  brief: { type: 'string', description: 'Shared mission and interface contracts injected once across all team members.' },
  sharedCapabilities: { type: 'array', items: text, description: 'Common tool names (delegable:false) granted to every member; per-member capabilities add extra tools (including delegable:true or "bundle:<name>").' },
  seedFiles: { ...seedFilesSchema, description: 'Preload common workspace slices before member seedFiles, except standby members without waitFor.' },
  members: { type: 'array', minItems: 1, items: schema(memberProperties, ['name', 'instructions', 'model']) },
  linkPeers: { type: 'boolean', description: 'Connect batch members (default true). Sending also requires org.send.' },
  gate: gateSchema,
  stepBack: stepBackSchema,
}, ['members']);
const clip = (value: string, size: number): string => value.length > size ? `${value.slice(0, size)}…` : value;
const MAX_SEED_TOTAL_CHARS = 12_000;
const MAX_SEED_FILE_CHARS = 4_000;

function normalizeSeedRefs(raw: unknown): WorkspaceSliceRef[] {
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
function cleanSpawnSpec(raw: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    if ((k === 'manager' || k === 'start' || k === 'waitMode' || k === 'initialMessage') && typeof v === 'string' && !v.trim()) continue;
    out[k] = v;
  }
  return out;
}

type SeedSlice = Awaited<ReturnType<typeof readWorkspaceSlice>> & { digest: string | null; requestedEnd: number };

/** One launch only: cache bounded text and its read-time fingerprint, never whole files or live tracker state. */
function seedBatch(ctx: CapabilityContext, tracker?: WorkspaceTracker) {
  const cache = new Map<string, SeedSlice>();
  return async (raw: JsonObject, common: WorkspaceSliceRef[] = []) => {
    const refs = raw.seedFiles === undefined ? common : [...common, ...normalizeSeedRefs(raw.seedFiles)];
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
        const data = prepared ? await prepared.read(limit) : await readWorkspaceSlice(ctx.workspace, ref, { limit, signal: ctx.signal });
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

function recordSeeds(tracker: WorkspaceTracker, id: string, slices: SeedSlice[]): void {
  for (const s of slices) {
    tracker.recordRead(s.resolvedPath, id, s.digest);
    tracker.recordReadSlice(s.resolvedPath, id, s.startLine, s.requestedEnd, s.endLine, s.digest, s.truncated);
  }
}

/** Allow omitted delegable (defaults to false) or bare capability name strings for ergonomic spawning. */
function normalizeGrants(raw: unknown): CapabilityGrant[] {
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(/[\s,]+/).filter(Boolean).map(name => ({ name, delegable: false }));
  }
  if (!Array.isArray(raw)) throw new Error('capabilities must be an array of tool names (e.g. ["workspace.read", "workspace.write"])');
  return raw.map(item => {
    if (typeof item === 'string') return { name: item, delegable: false };
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const entry = item as Record<string, unknown>;
      return {
        name: entry.name as string,
        delegable: entry.delegable === undefined || entry.delegable === null ? false : entry.delegable as boolean,
        ...(entry.deferred === undefined || entry.deferred === null ? {} : { deferred: entry.deferred as boolean }),
      };
    }
    return item as CapabilityGrant;
  });
}

/** Optional capability enabling minions to lazily load deferred capability bundles into their active tool schemas. */
export function createDiscoveryCapability(): Capability {
  return {
    name: 'cap.activate',
    description: 'Load deferred capability bundle(s) or tool names you already hold so their schemas appear on the next step.',
    parameters: schema({
      bundle: text,
      names: { type: 'array', items: text },
    }),
    async execute(args, ctx) {
      const bundle = typeof args.bundle === 'string' && args.bundle.trim() ? args.bundle.trim() : undefined;
      let names: string[] | undefined;
      if (args.names !== undefined && args.names !== null) {
        if (!Array.isArray(args.names) || args.names.some(n => typeof n !== 'string' || !n.trim())) {
          throw new Error('names must be an array of nonempty strings');
        }
        if (args.names.length > 0) names = args.names as string[];
      }
      if (!bundle && !names?.length) throw new Error('Provide bundle or names to activate');
      return ctx.runtime.activateCapabilities(ctx.minionId, { bundle, names });
    },
  };
}

/** Optional capability enabling minions to emit non-blocking stage progress updates to the user UI without pausing the run. */
export function createNotifyUserCapability(): Capability {
  return {
    name: 'org.notify_user',
    description: 'Send a brief non-blocking progress note to the user without pausing the team.',
    parameters: schema({ message: text }, ['message']),
    readOnly: true,
    async execute(args, ctx) {
      const message = string(args, 'message');
      ctx.emit({ type: 'user.notify', minionId: ctx.minionId, data: { message } });
      return { notified: true };
    },
  };
}

function stringList(raw: unknown, label: string): string[] {
  if (!Array.isArray(raw) || raw.some(v => typeof v !== 'string' || !v.trim())) {
    throw new Error(`${label} must be an array of nonempty strings`);
  }
  return raw.map(v => (v as string).trim());
}

async function buildAcceptanceGate(workspace: string, raw: unknown, signal: AbortSignal): Promise<AcceptanceGate | null | undefined> {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('gate must be an object');
  const entry = raw as JsonObject;
  if (entry.clear === true) return null;
  const gate: AcceptanceGate = {};
  if (entry.requiredFiles !== undefined && entry.requiredFiles !== null) {
    const files = stringList(entry.requiredFiles, 'gate.requiredFiles');
    for (const rel of files) await localPath(workspace, rel);
    if (files.length) gate.requiredFiles = files;
  }
  if (entry.forbiddenPatterns !== undefined && entry.forbiddenPatterns !== null) {
    const patterns = stringList(entry.forbiddenPatterns, 'gate.forbiddenPatterns');
    for (const pat of patterns) {
      try { new RegExp(pat); } catch (error) { throw new Error(`Invalid regex in gate.forbiddenPatterns "${pat}": ${(error as Error).message}`); }
    }
    if (patterns.length) gate.forbiddenPatterns = patterns;
  }
  if (entry.protectedPaths !== undefined && entry.protectedPaths !== null) {
    const paths = stringList(entry.protectedPaths, 'gate.protectedPaths');
    if (paths.length) {
      gate.protectedPaths = paths;
      gate.protectedDigests = await snapshotProtectedDigests(workspace, paths, signal);
    }
  }
  if (entry.command !== undefined && entry.command !== null) {
    if (typeof entry.command !== 'string') throw new Error('command must be a nonempty string');
    if (entry.command.trim()) gate.command = entry.command;
  }
  if (!gate.requiredFiles?.length && !gate.forbiddenPatterns?.length && !gate.protectedPaths?.length && !gate.command) {
    return undefined;
  }
  return gate;
}

async function verifyAcceptanceGate(
  gate: AcceptanceGate,
  ctx: CapabilityContext,
  tracker?: WorkspaceTracker,
  commandTimeoutMs = 120_000,
): Promise<void> {
  const failures: string[] = [];
  for (const rel of gate.requiredFiles ?? []) {
    const resolved = await localPath(ctx.workspace, rel);
    const info = await stat(resolved).catch(() => null);
    if (!info || !info.isFile() || info.size === 0) {
      failures.push(`required file missing or empty: "${rel}"`);
    }
  }
  if (gate.protectedPaths?.length) {
    const expected = gate.protectedDigests ?? {};
    const current = await snapshotProtectedDigests(ctx.workspace, gate.protectedPaths, ctx.signal);
    for (const [rel, hash] of Object.entries(expected)) {
      if (!(rel in current)) failures.push(`protected file was deleted: "${rel}"`);
      else if (current[rel] !== hash) failures.push(`protected file was modified: "${rel}"`);
    }
    for (const rel of Object.keys(current)) {
      if (!(rel in expected)) failures.push(`unexpected new file in protectedPaths: "${rel}"`);
    }
  }
  if (gate.forbiddenPatterns?.length) {
    const compiled = gate.forbiddenPatterns.map(pat => ({ pat, re: new RegExp(pat) }));
    const scannedFiles = tracker
      ? tracker.allTouchedFiles()
      : await listWorkspaceRelativeFiles(ctx.workspace, ctx.signal).catch(() => []);
    const targets = [...new Set([...(gate.requiredFiles ?? []), ...scannedFiles])];
    let hits = 0;
    for (const rel of targets) {
      if (hits >= 10) break;
      const resolved = await localPath(ctx.workspace, rel).catch(() => null);
      if (!resolved) continue;
      const info = await stat(resolved).catch(() => null);
      if (!info || !info.isFile() || info.size > 2 * 1024 * 1024) continue;
      const buf = await readFile(resolved, { signal: ctx.signal }).catch(() => null);
      if (!buf || buf.subarray(0, 4096).includes(0)) continue;
      const lines = buf.toString('utf8').split('\n');
      for (let i = 0; i < lines.length && hits < 10; i++) {
        const line = lines[i]!.replace(/\r$/, '');
        for (const { pat, re } of compiled) {
          if (re.test(line)) {
            failures.push(`forbidden pattern /${pat}/ matched in ${rel}:${i + 1}: ${clip(line.trim(), 160)}`);
            hits++;
            if (hits >= 10) break;
          }
        }
      }
    }
  }
  if (gate.command) {
    const run = await runShell(gate.command, ctx, commandTimeoutMs, 8_000);
    if (run.aborted) ctx.signal.throwIfAborted();
    if (run.timedOut) {
      failures.push(`verification command "${gate.command}" timed out after ${Math.round(commandTimeoutMs / 1000)}s`);
    } else if (run.exitCode !== 0) {
      const detail = [run.stdout.trim(), run.stderr.trim()].filter(Boolean).join('\n');
      failures.push(`verification command "${gate.command}" failed (exit ${String(run.exitCode)})${detail ? `:\n${clip(detail, 2500)}` : ''}`);
    }
  }
  if (failures.length) {
    ctx.emit({ type: 'gate.rejected', minionId: ctx.minionId, data: { count: failures.length, failures: failures.map(f => clip(f, 300)) } });
    throw new Error(`Acceptance gate failed (${failures.length} check${failures.length === 1 ? '' : 's'}):\n- ${failures.join('\n- ')}\nFix the issue(s) above before calling org.complete.`);
  }
  ctx.emit({ type: 'gate.passed', minionId: ctx.minionId });
}

/**
 * Tool results are re-sent with every later request of the caller, so they stay compact:
 * no history and no instructions unless one member is requested explicitly.
 */
export function compactMember(member: Minion): JsonObject {
  const delegable = member.capabilities.filter(grant => grant.delegable).map(grant => grant.name);
  return {
    id: member.id, name: member.name, model: member.model,
    ...(member.brief ? { hasBrief: true } : {}),
    ...(member.writablePaths?.length ? { writablePaths: member.writablePaths } : {}),
    status: member.status,
    ...(member.parentId ? { parentId: member.parentId } : {}),
    capabilities: member.capabilities.map(grant => grant.name),
    ...(delegable.length ? { delegable } : {}),
    contacts: member.contacts ?? [],
    ...(member.note ? { note: clip(member.note, 160) } : {}),
    ...(member.lastError ? { lastError: clip(member.lastError, 300) } : {}),
  };
}
const undeliveredView = (message: Message): JsonObject => ({ id: message.id, from: message.from, content: clip(message.content, 2000) });

/**
 * All organizational actions are ordinary registered capabilities. Snapshot tools are included
 * only when a snapshot adapter is supplied, so a no-rollback setup does not pay for their schemas.
 */
export function createOrgCapabilities(
  snapshot?: SnapshotAdapter,
  options: { tracker?: WorkspaceTracker; commandTimeoutMs?: number } = {},
): Capability[] {
  const tracker = options.tracker;
  const gateTimeoutMs = options.commandTimeoutMs ?? 120_000;
  const tool = (name: string, description: string, parameters: JsonObject, execute: Capability['execute'], readOnly?: boolean): Capability => ({
    name, description, parameters, ...(readOnly ? { readOnly: true } : {}), execute,
  });
  const org = [
    tool('org.list', 'List team members (compact summary; pass id or unique name for full spec).', schema({ id: text }), async (args, ctx) => {
      if (typeof args.id === 'string' && args.id.trim()) {
        const { history: _history, compact: _compact, ...member } = ctx.runtime.get(args.id);
        return member;
      }
      return ctx.runtime.list().map(compactMember);
    }, true),
    tool('org.spawn', 'Spawn one minion (auto-links manager and waitFor peers).', spawnSchema, async (args, ctx) => {
      string(args, 'name'); string(args, 'instructions'); string(args, 'model');
      if (args.brief !== undefined && args.brief !== null && typeof args.brief !== 'string') throw new Error('brief must be a string');
      const { gate: rawGate, stepBack: rawStepBack, ...rawSpec } = args;
      const parsedGate = rawGate !== undefined ? await buildAcceptanceGate(ctx.workspace, rawGate, ctx.signal) : undefined;
      const { spec, slices } = await seedBatch(ctx, tracker)(cleanSpawnSpec(rawSpec));
      spec.capabilities = normalizeGrants(args.capabilities);
      const stepBack = rawStepBack === true;
      const spawned = await ctx.runtime.spawn(ctx.minionId, spec, {
        ...(stepBack ? { stepBack: true } : {}),
        ...(parsedGate !== undefined ? { gate: parsedGate } : {}),
        ...(tracker && slices.length ? { onCreated: (id: string) => recordSeeds(tracker, id, slices) } : {}),
      });
      const view = compactMember(spawned);
      if (parsedGate === undefined && !stepBack) return view;
      return {
        ...view,
        ...(parsedGate !== undefined ? { gateActive: parsedGate !== null } : {}),
        ...(stepBack ? { steppingBack: true } : {}),
      };
    }),
    tool('org.spawn_team', 'Atomically create peers. Specify sharedCapabilities once and only additional capabilities per member, or use per-member lists alone.', spawnTeamSchema, async (args, ctx) => {
      if (!Array.isArray(args.members) || !args.members.length) throw new Error('members must be a nonempty array');
      if (args.brief !== undefined && args.brief !== null && typeof args.brief !== 'string') throw new Error('brief must be a string');
      if (args.linkPeers !== undefined && args.linkPeers !== null && typeof args.linkPeers !== 'boolean') throw new Error('linkPeers must be a boolean');
      const shared = args.sharedCapabilities === null ? undefined : args.sharedCapabilities;
      if (shared !== undefined && (!Array.isArray(shared) || shared.some(name => typeof name !== 'string' || !name.trim()))) {
        throw new Error('sharedCapabilities must be an array of tool names');
      }
      const common: CapabilityGrant[] = (shared ?? []).map((name: string) => ({ name, delegable: false }));
      if (new Set(common.map(g => g.name)).size !== common.length) throw new Error('Duplicate capability grant in sharedCapabilities');
      const teamBrief = typeof args.brief === 'string' && args.brief.trim() ? args.brief.trim() : undefined;
      const linkPeers = typeof args.linkPeers === 'boolean' ? args.linkPeers : true;
      const parsedGate = args.gate !== undefined ? await buildAcceptanceGate(ctx.workspace, args.gate, ctx.signal) : undefined;
      const specs: MinionSpec[] = [];
      const seed = seedBatch(ctx, tracker);
      const sharedRefs = args.seedFiles === undefined || args.seedFiles === null ? [] : normalizeSeedRefs(args.seedFiles);
      const seededByIndex: SeedSlice[][] = [];
      for (const raw of args.members) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Each team member must be an object');
        const entry = cleanSpawnSpec(raw as JsonObject);
        string(entry, 'name'); string(entry, 'instructions'); string(entry, 'model');
        if (entry.brief !== undefined && typeof entry.brief !== 'string') throw new Error('member brief must be a string');
        const dormant = entry.start === 'standby' && !(Array.isArray(entry.waitFor) && entry.waitFor.length);
        const { spec, slices } = await seed(entry, dormant ? [] : sharedRefs);
        const individual = entry.capabilities === undefined && common.length ? [] : normalizeGrants(entry.capabilities);
        // A member may repeat the common list. Collapse only identical grants across layers;
        // duplicate entries within a list and conflicting grant flags still fail validation.
        const inherited = common.filter(g => !individual.some(item => item?.name === g.name && item.delegable === false && !item.deferred));
        specs.push({ ...spec, capabilities: [...inherited, ...individual] });
        seededByIndex.push(slices);
      }
      const stepBack = args.stepBack === true;
      const spawned = await ctx.runtime.spawnTeam(ctx.minionId, specs, {
        ...(stepBack ? { stepBack: true } : {}),
        linkPeers,
        ...(teamBrief ? { brief: teamBrief } : {}),
        ...(parsedGate !== undefined ? { gate: parsedGate } : {}),
        ...(tracker ? { onCreated: (id: string, i: number) => recordSeeds(tracker, id, seededByIndex[i]!) } : {}),
      });
      return {
        members: spawned.map(compactMember),
        peersLinked: linkPeers && spawned.length > 1,
        ...(teamBrief ? { briefShared: true } : {}),
        ...(parsedGate !== undefined ? { gateActive: parsedGate !== null } : {}),
        ...(stepBack ? { steppingBack: true } : {}),
      };
    }),
    tool('org.configure', 'Update a managed minion spec, waitFor dependencies, or acceptance gate. Use addCapabilities/addWritablePaths/addContacts to expand scope without overwriting existing grants.', schema({ targetId: text, patch: { type: 'object', properties: configurePatchProperties, additionalProperties: false }, gate: gateSchema }, ['targetId', 'patch']), async (args, ctx) => {
      if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch)) throw new Error('patch must be an object');
      const targetId = string(args, 'targetId');
      const parsedGate = args.gate !== undefined ? await buildAcceptanceGate(ctx.workspace, args.gate, ctx.signal) : undefined;
      const rawPatch = args.patch as Record<string, unknown>;
      const cleanedPatch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawPatch)) {
        if (v === undefined || v === null) continue;
        // Blank strings for required identity/execution fields or empty waitMode/initialMessage are strict-schema placeholders, not valid replacements.
        if ((k === 'name' || k === 'model' || k === 'instructions' || k === 'initialMessage' || k === 'waitMode') && typeof v === 'string' && !v.trim()) continue;
        cleanedPatch[k] = v;
      }
      const { addCapabilities, addWritablePaths, addContacts, ...basePatch } = cleanedPatch;
      const hasNonEmpty = (v: unknown): boolean => v !== undefined && !(Array.isArray(v) && v.length === 0);
      const needsExisting = hasNonEmpty(addCapabilities) || hasNonEmpty(addWritablePaths) || hasNonEmpty(addContacts);
      const existing = needsExisting ? ctx.runtime.get(targetId) : undefined;

      if (hasNonEmpty(addCapabilities)) {
        if (basePatch.capabilities !== undefined) throw new Error('specify either capabilities or addCapabilities, not both');
        const additions = normalizeGrants(addCapabilities);
        const merged = new Map<string, CapabilityGrant>();
        for (const g of existing!.capabilities) merged.set(g.name, { ...g });
        const bundles: CapabilityGrant[] = [];
        for (const item of additions) {
          if (item.name.startsWith('bundle:')) {
            bundles.push(item);
            continue;
          }
          const prev = merged.get(item.name);
          if (!prev) {
            merged.set(item.name, { ...item });
          } else {
            const next: CapabilityGrant = {
              name: item.name,
              delegable: prev.delegable || item.delegable,
              ...(prev.deferred && item.deferred === true ? { deferred: true } : {}),
            };
            merged.set(item.name, next);
          }
        }
        basePatch.capabilities = [...merged.values(), ...bundles];
      }
      if (hasNonEmpty(addWritablePaths)) {
        if (basePatch.writablePaths !== undefined) throw new Error('specify either writablePaths or addWritablePaths, not both');
        const additions = stringList(addWritablePaths, 'patch.addWritablePaths');
        // Keep an unrestricted minion unrestricted; append only when it already has a write boundary.
        if (existing!.writablePaths?.length) {
          basePatch.writablePaths = [...new Set([...existing!.writablePaths, ...additions])];
        }
      }
      if (hasNonEmpty(addContacts)) {
        if (basePatch.contacts !== undefined) throw new Error('specify either contacts or addContacts, not both');
        const additions = stringList(addContacts, 'patch.addContacts');
        basePatch.contacts = [...new Set([...(existing!.contacts ?? []), ...additions])];
      }

      const patch: Partial<MinionSpec> = {
        ...(basePatch as Partial<MinionSpec>),
        ...(basePatch.capabilities !== undefined ? { capabilities: normalizeGrants(basePatch.capabilities) } : {}),
      };
      const configureOpts = parsedGate !== undefined ? { gate: parsedGate } : undefined;
      return compactMember(await ctx.runtime.configure(ctx.minionId, targetId, patch, configureOpts));
    }),
    tool('org.retire', 'Retire a managed minion (and descendants if recursive:true), returning unfinished messages.', schema({ targetId: text, recursive: { type: 'boolean', description: 'If true, also retire all live descendants.' } }, ['targetId']), async (args, ctx) => {
      const recursive = args.recursive === true;
      const { undelivered, inProgress, retiredIds } = await ctx.runtime.retire(
        ctx.minionId,
        string(args, 'targetId'),
        recursive ? { recursive: true } : undefined,
      );
      return {
        retired: true,
        ...(recursive && retiredIds ? { retiredIds } : {}),
        ...(inProgress.length ? { inProgress: inProgress.map(undeliveredView) } : {}),
        ...(undelivered.length ? { undelivered: undelivered.map(undeliveredView) } : {}),
      };
    }),
    tool('org.connect', 'Connect two live minions with a bidirectional mailbox link.', schema({ leftId: text, rightId: text }, ['leftId', 'rightId']), async (args, ctx) => { ctx.runtime.connect(ctx.minionId, string(args, 'leftId'), string(args, 'rightId')); return { connected: true }; }),
    tool('org.send', 'Send a message to connected peer(s) via toId or toIds (set yield:true to sleep immediately).', schema({ toId: text, toIds: { type: 'array', items: text }, content: text, yield: { type: 'boolean', description: 'If true, sleep immediately at 0 tokens after sending.' } }, ['content']), async (args, ctx) => {
      const content = string(args, 'content');
      const targets: string[] = [];
      if (typeof args.toId === 'string' && args.toId.trim()) targets.push(args.toId);
      if (args.toIds !== undefined && args.toIds !== null) {
        if (!Array.isArray(args.toIds) || args.toIds.some(id => typeof id !== 'string' || !id.trim())) {
          throw new Error('toIds must be an array of nonempty strings');
        }
        for (const id of args.toIds as string[]) if (!targets.includes(id)) targets.push(id);
      }
      if (!targets.length) throw new Error('Provide toId or toIds');
      const explicitYield = typeof args.yield === 'boolean' ? args.yield : undefined;
      const shouldYield = explicitYield === true;
      const statuses: Record<string, string> = {};
      for (let i = 0; i < targets.length; i++) {
        const toId = targets[i]!;
        let before: string | undefined;
        try { before = ctx.runtime.get(toId).status; } catch { /* let send report validation error */ }
        const isLast = i === targets.length - 1;
        const sendOpts = explicitYield === false
          ? { yield: false }
          : (shouldYield && isLast ? { yield: true } : undefined);
        ctx.runtime.send(ctx.minionId, toId, content, undefined, sendOpts);
        statuses[toId] = before === 'idle' || before === 'failed' ? 'waking' : (before ?? 'queued');
      }
      if (targets.length === 1) {
        return { queued: true, recipientStatus: statuses[targets[0]!], ...(shouldYield ? { yielding: true } : {}) };
      }
      return { queued: true, recipients: statuses, ...(shouldYield ? { yielding: true } : {}) };
    }),
    tool('org.wait', 'Collect unread final replies and sleep until minionIds (default: direct children) settle ("all" or "any").', schema({ minionIds: { type: 'array', items: text }, mode: waitModeEnum }), async (args, ctx) => {
      let ids: string[] | undefined;
      if (args.minionIds !== undefined && args.minionIds !== null) {
        if (!Array.isArray(args.minionIds) || args.minionIds.some(id => typeof id !== 'string' || !id.trim())) {
          throw new Error('minionIds must be an array of nonempty strings');
        }
        if (args.minionIds.length > 0) ids = args.minionIds as string[];
      }
      const rawMode = args.mode === null || args.mode === '' ? undefined : args.mode;
      const mode: WaitMode = rawMode === 'any' ? 'any' : (rawMode === undefined || rawMode === 'all' ? 'all' : (() => { throw new Error('mode must be "all" or "any"'); })());
      return ctx.runtime.wait(ctx.minionId, ids, mode);
    }),
    tool('org.ask_user', 'Ask the user a necessary clarification and pause until answered.', schema({ question: text }, ['question']), async (args, ctx) => { ctx.runtime.askUser(ctx.minionId, string(args, 'question')); return { waitingForUser: true }; }),
    tool('org.complete', 'Deliver the final result for the entire user goal. After gate checks, ends the run and cancels active peers. Not a subtask report.', schema({ output: text }, ['output']), async (args, ctx) => {
      const output = string(args, 'output');
      const gate = ctx.runtime.getGate();
      if (gate) await verifyAcceptanceGate(gate, ctx, tracker, gateTimeoutMs);
      ctx.runtime.complete(ctx.minionId, output);
      return { delivered: true };
    }),
  ];
  if (!snapshot) return org;
  return [
    ...org,
    tool('org.snapshot', 'Capture workspace state without changing the user branch or index.', schema({ label: text }), async (args, ctx) => ({ id: await snapshot.capture(typeof args.label === 'string' && args.label.trim() ? args.label : undefined, ctx.signal) })),
    tool('org.diff', 'Summarize workspace changes since a snapshot.', schema({ snapshotId: text }, ['snapshotId']), async (args, ctx) => ({ diff: await snapshot.diff(string(args, 'snapshotId'), ctx.signal) }), true),
    tool('org.restore', 'Restore a workspace snapshot (full, or scoped via paths / scope:"target" to avoid clobbering teammates) and reset target history with a short lesson. External shell/network side effects cannot be undone.', schema({
      snapshotId: text,
      lesson: text,
      targetId: text,
      scope: { type: 'string', enum: ['all', 'target'], description: '"all" (default) restores full workspace; "target" restores only files touched by targetId.' },
      paths: { type: 'array', items: text, description: 'Optional relative workspace paths to restore instead of the entire workspace.' },
    }, ['snapshotId', 'lesson']), async (args, ctx) => {
      const snapshotId = string(args, 'snapshotId');
      const lesson = string(args, 'lesson');
      const target = typeof args.targetId === 'string' && args.targetId.trim() ? args.targetId : ctx.minionId;
      const scope = args.scope === undefined || args.scope === null || args.scope === '' ? 'all' : args.scope;
      if (scope !== 'all' && scope !== 'target') throw new Error('scope must be "all" or "target"');
      let restorePaths: string[] | undefined;
      if (args.paths !== undefined && args.paths !== null) {
        const parsed = stringList(args.paths, 'paths');
        if (parsed.length) {
          restorePaths = parsed;
          for (const p of restorePaths) await localPath(ctx.workspace, p);
        }
      }
      // Validate every argument and the management boundary before changing the workspace.
      const member = ctx.runtime.get(target);
      let ancestor = member;
      const visited = new Set<string>();
      while (ancestor.id !== ctx.minionId && ancestor.parentId && !visited.has(ancestor.id)) { visited.add(ancestor.id); ancestor = ctx.runtime.get(ancestor.parentId); }
      if (ancestor.id !== ctx.minionId) throw new Error('Cannot reset unrelated minion history');
      if (!restorePaths && scope === 'target') {
        restorePaths = tracker?.touchedFiles(member.id) ?? [];
      }
      if (restorePaths !== undefined) {
        if (restorePaths.length > 0) {
          await snapshot.restore(snapshotId, ctx.signal, restorePaths);
          if (tracker) {
            const resolved = await Promise.all(restorePaths.map(p => localPath(ctx.workspace, p)));
            tracker.resetPaths(resolved);
          }
        }
        tracker?.clearMinionReads(member.id);
      } else {
        await snapshot.restore(snapshotId, ctx.signal);
        tracker?.resetConflicts();
      }
      ctx.runtime.resetHistory(ctx.minionId, member.id, lesson);
      ctx.emit({
        type: 'snapshot.restored',
        minionId: ctx.minionId,
        data: { snapshotId, targetId: member.id, ...(restorePaths !== undefined ? { paths: restorePaths } : {}) },
      });
      return { restored: true, historyReset: true, ...(restorePaths !== undefined ? { restoredPaths: restorePaths } : {}) };
    }),
  ];
}
