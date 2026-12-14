import type { Capability, CapabilityContext, CapabilityGrant, JsonObject, Message, Minion, MinionSpec, SnapshotAdapter, WaitMode } from '../../core/types/index.js';
import {
  localPath, prepareTrackedRead, readWorkspaceSlice,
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
  description: 'Tool names (e.g. ["read", "edit"]) or {name, delegable?, deferred?} objects.',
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
    description: 'Additional live peer IDs, unique names, or "user" to connect bi-directionally.',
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
    description: 'Additive live peer IDs, unique names, or "user" to connect without removing existing contacts.',
  },
  waitFor: { type: 'array', items: text, description: 'Peer IDs or unique names to await at 0 tokens before waking.' },
  waitMode: { ...waitModeEnum, description: 'Wait for all (default) or any. Without waitFor, switch an active wait in place, keeping progress.' },
};
const stepBackSchema = {
  type: 'boolean',
  description: 'Sleep immediately after launch.',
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
  stepBack: stepBackSchema,
};
const spawnSchema = schema(spawnProperties, ['name', 'instructions', 'model', 'capabilities']);
const memberProperties = (() => {
  const { stepBack: _stepBack, ...rest } = spawnProperties;
  return rest;
})();
const spawnTeamSchema = schema({
  brief: { type: 'string', description: 'Shared mission and interface contracts injected once across all team members.' },
  sharedCapabilities: { type: 'array', items: text, description: 'Common tool names (delegable:false) granted to every member; per-member capabilities add extra tools (including delegable:true or "bundle:<name>").' },
  seedFiles: { ...seedFilesSchema, description: 'Preload common workspace slices before member seedFiles, except standby members without waitFor.' },
  members: { type: 'array', minItems: 1, items: schema(memberProperties, ['name', 'instructions', 'model']) },
  linkPeers: { type: 'boolean', description: 'Connect batch members (default true). Sending also requires send.' },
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
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    return trimmed.split(/[\s,]+/).filter(Boolean).map(name => ({ name, delegable: false }));
  }
  if (!Array.isArray(raw)) throw new Error('capabilities must be an array of tool names (e.g. ["read", "write"])');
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

function mergeTeamGrants(common: CapabilityGrant[], individual: CapabilityGrant[]): CapabilityGrant[] {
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
export function createDiscoveryCapability(): Capability {
  return {
    name: 'activate_tools',
    aliases: ['cap.activate', 'cap__activate'],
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
    name: 'notify_user',
    aliases: ['org.notify_user', 'org__notify_user'],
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
  const tool = (
    name: string,
    legacySuffix: string,
    description: string,
    parameters: JsonObject,
    execute: Capability['execute'],
    readOnly?: boolean,
  ): Capability => ({
    name,
    aliases: [`org.${legacySuffix}`, `org__${legacySuffix}`],
    description,
    parameters,
    ...(readOnly ? { readOnly: true } : {}),
    execute,
  });
  const org = [
    tool('members', 'list', 'List team members (compact summary; pass id or unique name for full spec).', schema({ id: text }), async (args, ctx) => {
      if (typeof args.id === 'string' && args.id.trim()) {
        const { history: _history, compact: _compact, ...member } = ctx.runtime.get(args.id);
        return member;
      }
      return ctx.runtime.list().map(compactMember);
    }, true),
    tool('spawn', 'spawn', 'Spawn one minion (auto-links manager and waitFor peers).', spawnSchema, async (args, ctx) => {
      string(args, 'name'); string(args, 'instructions'); string(args, 'model');
      if (args.brief !== undefined && args.brief !== null && typeof args.brief !== 'string') throw new Error('brief must be a string');
      const { stepBack: rawStepBack, ...rawSpec } = args;
      const { spec, slices } = await seedBatch(ctx, tracker)(cleanSpawnSpec(rawSpec));
      spec.capabilities = normalizeGrants(args.capabilities);
      const stepBack = rawStepBack === true;
      const spawned = await ctx.runtime.spawn(ctx.minionId, spec, {
        ...(stepBack ? { stepBack: true } : {}),
        ...(tracker && slices.length ? { onCreated: (id: string) => recordSeeds(tracker, id, slices) } : {}),
      });
      const view = compactMember(spawned);
      return stepBack ? { ...view, steppingBack: true } : view;
    }),
    tool('spawn_team', 'spawn_team', 'Atomically create peers. Specify sharedCapabilities once and only additional capabilities per member, or use per-member lists alone.', spawnTeamSchema, async (args, ctx) => {
      if (!Array.isArray(args.members) || !args.members.length) throw new Error('members must be a nonempty array');
      if (args.brief !== undefined && args.brief !== null && typeof args.brief !== 'string') throw new Error('brief must be a string');
      if (args.linkPeers !== undefined && args.linkPeers !== null && typeof args.linkPeers !== 'boolean') throw new Error('linkPeers must be a boolean');
      const rawShared = args.sharedCapabilities === null ? undefined : args.sharedCapabilities;
      let sharedNames: string[] = [];
      if (typeof rawShared === 'string') {
        sharedNames = rawShared.trim().split(/[\s,]+/).filter(Boolean);
      } else if (rawShared !== undefined) {
        if (!Array.isArray(rawShared) || rawShared.some(name => typeof name !== 'string' || !name.trim())) {
          throw new Error('sharedCapabilities must be an array of tool names');
        }
        sharedNames = rawShared.map(name => name.trim());
      }
      const common: CapabilityGrant[] = [...new Set(sharedNames)].map(name => ({ name, delegable: false }));
      const teamBrief = typeof args.brief === 'string' && args.brief.trim() ? args.brief.trim() : undefined;
      const linkPeers = typeof args.linkPeers === 'boolean' ? args.linkPeers : true;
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
        const individual = normalizeGrants(entry.capabilities);
        specs.push({ ...spec, capabilities: mergeTeamGrants(common, individual) });
        seededByIndex.push(slices);
      }
      const stepBack = args.stepBack === true;
      const spawned = await ctx.runtime.spawnTeam(ctx.minionId, specs, {
        ...(stepBack ? { stepBack: true } : {}),
        linkPeers,
        ...(teamBrief ? { brief: teamBrief } : {}),
        ...(tracker ? { onCreated: (id: string, i: number) => recordSeeds(tracker, id, seededByIndex[i]!) } : {}),
      });
      return {
        members: spawned.map(compactMember),
        peersLinked: linkPeers && spawned.length > 1,
        ...(teamBrief ? { briefShared: true } : {}),
        ...(stepBack ? { steppingBack: true } : {}),
      };
    }),
    tool('configure', 'configure', 'Update a managed minion spec or waitFor dependencies. Use addCapabilities/addWritablePaths/addContacts to expand scope without overwriting existing grants.', schema({ targetId: text, patch: { type: 'object', properties: configurePatchProperties, additionalProperties: false } }, ['targetId', 'patch']), async (args, ctx) => {
      if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch)) throw new Error('patch must be an object');
      const targetId = string(args, 'targetId');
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
      return compactMember(await ctx.runtime.configure(ctx.minionId, targetId, patch));
    }),
    tool('retire', 'retire', 'Retire a managed minion (and descendants if recursive:true), returning unfinished messages.', schema({ targetId: text, recursive: { type: 'boolean', description: 'If true, also retire all live descendants.' } }, ['targetId']), async (args, ctx) => {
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
    tool('connect', 'connect', 'Connect two live minions (or a managed minion and "user") with a bidirectional mailbox link.', schema({ leftId: text, rightId: text }, ['leftId', 'rightId']), async (args, ctx) => { ctx.runtime.connect(ctx.minionId, string(args, 'leftId'), string(args, 'rightId')); return { connected: true }; }),
    tool('send', 'send', 'Send a message to connected peer(s) or "user" (set yield:true to sleep immediately).', schema({
      to: { anyOf: [text, { type: 'array', items: text }], description: 'Connected peer ID/name, array of recipients, or "user".' },
      content: text,
      yield: { type: 'boolean', description: 'If true, sleep immediately at 0 tokens after sending.' },
    }, ['to', 'content']), async (args, ctx) => {
      const content = string(args, 'content');
      const targets: string[] = [];
      const addTarget = (raw: unknown, label: string): void => {
        if (raw === undefined || raw === null) return;
        if (typeof raw === 'string') {
          if (raw.trim() && !targets.includes(raw.trim())) targets.push(raw.trim());
          return;
        }
        if (Array.isArray(raw)) {
          if (raw.some(id => typeof id !== 'string' || !id.trim())) {
            throw new Error(`${label} must be a nonempty string or array of nonempty strings`);
          }
          for (const id of raw as string[]) {
            const trimmed = id.trim();
            if (!targets.includes(trimmed)) targets.push(trimmed);
          }
          return;
        }
        throw new Error(`${label} must be a nonempty string or array of nonempty strings`);
      };
      addTarget(args.to, 'to');
      addTarget(args.toId, 'toId');
      addTarget(args.toIds, 'toIds');
      if (!targets.length) throw new Error('Provide recipient in "to" (peer ID/name, array, or "user")');
      const explicitYield = typeof args.yield === 'boolean' ? args.yield : undefined;
      const shouldYield = explicitYield === true;
      const statuses: Record<string, string> = {};
      for (let i = 0; i < targets.length; i++) {
        const toId = targets[i]!;
        let before: string | undefined;
        if (toId !== 'user') {
          try { before = ctx.runtime.get(toId).status; } catch { /* let send report validation error */ }
        }
        const isLast = i === targets.length - 1;
        const sendOpts = explicitYield === false
          ? { yield: false }
          : (shouldYield && isLast ? { yield: true } : undefined);
        ctx.runtime.send(ctx.minionId, toId, content, undefined, sendOpts);
        statuses[toId] = toId === 'user'
          ? 'user'
          : (before === 'idle' || before === 'failed' ? 'waking' : (before ?? 'queued'));
      }
      if (targets.length === 1) {
        return { queued: true, recipientStatus: statuses[targets[0]!], ...(shouldYield ? { yielding: true } : {}) };
      }
      return { queued: true, recipients: statuses, ...(shouldYield ? { yielding: true } : {}) };
    }),
    tool('wait', 'wait', 'Collect unread final replies and sleep until minionIds (default: direct children) settle ("all" or "any").', schema({ minionIds: { type: 'array', items: text }, mode: waitModeEnum }), async (args, ctx) => {
      let ids: string[] | undefined;
      if (typeof args.minionIds === 'string' && args.minionIds.trim()) {
        ids = [args.minionIds.trim()];
      } else if (args.minionIds !== undefined && args.minionIds !== null) {
        if (!Array.isArray(args.minionIds) || args.minionIds.some(id => typeof id !== 'string' || !id.trim())) {
          throw new Error('minionIds must be an array of nonempty strings');
        }
        if (args.minionIds.length > 0) ids = args.minionIds as string[];
      }
      const rawMode = args.mode === null || args.mode === '' ? undefined : args.mode;
      const mode: WaitMode = rawMode === 'any' ? 'any' : (rawMode === undefined || rawMode === 'all' ? 'all' : (() => { throw new Error('mode must be "all" or "any"'); })());
      return ctx.runtime.wait(ctx.minionId, ids, mode);
    }),
  ];
  if (!snapshot) return org;
  return [
    ...org,
    tool('snapshot', 'snapshot', 'Capture workspace state without changing the user branch or index.', schema({ label: text }), async (args, ctx) => ({ id: await snapshot.capture(typeof args.label === 'string' && args.label.trim() ? args.label : undefined, ctx.signal) })),
    tool('diff', 'diff', 'Summarize workspace changes since a snapshot.', schema({ snapshotId: text }, ['snapshotId']), async (args, ctx) => ({ diff: await snapshot.diff(string(args, 'snapshotId'), ctx.signal) }), true),
    tool('restore', 'restore', 'Restore a workspace snapshot (full, or scoped via paths / scope:"target" to avoid clobbering teammates) and reset target history with a short lesson. External shell/network side effects cannot be undone.', schema({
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
