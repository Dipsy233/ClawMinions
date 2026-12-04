import type { Capability, CapabilityGrant, JsonObject, Message, Minion, MinionSpec, SnapshotAdapter } from '../../core/types/index.js';
import { readWorkspaceSlice, type WorkspaceSliceRef, type WorkspaceTracker } from '../workspace/index.js';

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
  items: {
    type: 'object',
    properties: { name: text, delegable: { type: 'boolean' }, deferred: { type: 'boolean' } },
    required: ['name'],
    additionalProperties: false,
  },
};
const seedFileItem = {
  type: 'object',
  properties: { path: text, startLine: positive, endLine: positive },
  required: ['path'],
  additionalProperties: false,
};
const specProperties = { name: text, instructions: text, model: text, thinkingLevel: text, capabilities: grants, contacts: { type: 'array', items: text }, initialMessage: text };
const spawnProperties = {
  ...specProperties,
  manager: text,
  start: { type: 'string', enum: ['now', 'standby'] },
  waitFor: { type: 'array', items: text },
  seedFiles: { type: 'array', items: seedFileItem },
};
const spawnSchema = schema(spawnProperties, ['name', 'instructions', 'model', 'capabilities']);
const spawnTeamSchema = schema({
  members: { type: 'array', minItems: 1, items: spawnSchema },
  stepBack: { type: 'boolean' },
}, ['members']);
const clip = (value: string, size: number): string => value.length > size ? `${value.slice(0, size)}…` : value;
const MAX_SEED_TOTAL_CHARS = 12_000;
const MAX_SEED_FILE_CHARS = 4_000;

function normalizeSeedRefs(raw: unknown): WorkspaceSliceRef[] {
  if (!Array.isArray(raw)) throw new Error('seedFiles must be an array');
  return raw.map(item => {
    if (typeof item === 'string' && item.trim()) return { path: item };
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const entry = item as JsonObject;
      return {
        path: string(entry, 'path'),
        ...(entry.startLine === undefined ? {} : { startLine: entry.startLine as number }),
        ...(entry.endLine === undefined ? {} : { endLine: entry.endLine as number }),
      };
    }
    throw new Error('Each seedFiles entry must be a file path string or { path, startLine?, endLine? }');
  });
}

async function formatSeedFiles(workspace: string, raw: unknown, signal: AbortSignal): Promise<{ text: string; resolvedPaths: string[] }> {
  const refs = normalizeSeedRefs(raw);
  if (!refs.length) return { text: '', resolvedPaths: [] };
  let remaining = MAX_SEED_TOTAL_CHARS;
  const blocks: string[] = [];
  const resolvedPaths: string[] = [];
  for (const ref of refs) {
    if (remaining <= 0) {
      blocks.push(`[Remaining seedFiles omitted: ${MAX_SEED_TOTAL_CHARS}-char preload limit reached]`);
      break;
    }
    const perFileLimit = Math.min(MAX_SEED_FILE_CHARS, remaining);
    const slice = await readWorkspaceSlice(workspace, ref, { limit: perFileLimit, signal });
    remaining -= slice.content.length;
    resolvedPaths.push(slice.resolvedPath);
    blocks.push(`--- ${slice.path} (lines ${slice.startLine}-${slice.endLine}) ---\n${slice.content}`);
  }
  return { text: `[Seeded workspace files]\n${blocks.join('\n\n')}`, resolvedPaths };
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
        delegable: entry.delegable === undefined ? false : entry.delegable as boolean,
        ...(entry.deferred === undefined ? {} : { deferred: entry.deferred as boolean }),
      };
    }
    return item as CapabilityGrant;
  });
}

/** Optional capability enabling minions to lazily load deferred capability bundles into their active tool schemas. */
export function createDiscoveryCapability(): Capability {
  return {
    name: 'cap.activate',
    description: 'Activate deferred capability bundle(s) or tool names you already hold so their schemas load on the next step.',
    parameters: schema({
      bundle: text,
      names: { type: 'array', items: text },
    }),
    async execute(args, ctx) {
      const bundle = typeof args.bundle === 'string' && args.bundle.trim() ? args.bundle.trim() : undefined;
      let names: string[] | undefined;
      if (args.names !== undefined) {
        if (!Array.isArray(args.names) || args.names.some(n => typeof n !== 'string' || !n.trim())) {
          throw new Error('names must be an array of nonempty strings');
        }
        names = args.names as string[];
      }
      if (!bundle && !names?.length) throw new Error('Provide bundle or names to activate');
      return ctx.runtime.activateCapabilities(ctx.minionId, { bundle, names });
    },
  };
}

/**
 * Tool results are re-sent with every later request of the caller, so they stay compact:
 * no history and no instructions unless one member is requested explicitly.
 */
export function compactMember(member: Minion): JsonObject {
  const delegable = member.capabilities.filter(grant => grant.delegable).map(grant => grant.name);
  return {
    id: member.id, name: member.name, model: member.model,
    ...(member.thinkingLevel ? { thinkingLevel: member.thinkingLevel } : {}),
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
export function createOrgCapabilities(snapshot?: SnapshotAdapter, options: { tracker?: WorkspaceTracker } = {}): Capability[] {
  const tracker = options.tracker;
  const tool = (name: string, description: string, parameters: JsonObject, execute: Capability['execute'], readOnly?: boolean): Capability => ({
    name, description, parameters, ...(readOnly ? { readOnly: true } : {}), execute,
  });
  const org = [
    tool('org.list', 'Compact roster (ids, status, models, grants, contacts). Pass id or unique name for full spec.', schema({ id: text }), async (args, ctx) => {
      if (typeof args.id === 'string' && args.id.trim()) {
        const { history: _history, ...member } = ctx.runtime.get(args.id);
        return member;
      }
      return ctx.runtime.list().map(compactMember);
    }, true),
    tool('org.spawn', 'Spawn one minion (delegable defaults false). Supports manager, contacts, start:"standby", waitFor, and seedFiles. For 2+ interacting/staged members, prefer org.spawn_team.', spawnSchema, async (args, ctx) => {
      string(args, 'name'); string(args, 'instructions'); string(args, 'model');
      const { seedFiles, ...rawSpec } = args;
      let initialMessage = typeof rawSpec.initialMessage === 'string' ? rawSpec.initialMessage : undefined;
      let seededPaths: string[] = [];
      if (seedFiles !== undefined) {
        const seeded = await formatSeedFiles(ctx.workspace, seedFiles, ctx.signal);
        seededPaths = seeded.resolvedPaths;
        if (seeded.text) {
          const base = initialMessage ?? 'Begin the task described in your instructions.';
          initialMessage = `${base}\n\n${seeded.text}`;
        }
      }
      const spec: MinionSpec = {
        ...(rawSpec as unknown as MinionSpec),
        ...(initialMessage === undefined ? {} : { initialMessage }),
        capabilities: normalizeGrants(args.capabilities),
      };
      const spawned = await ctx.runtime.spawn(ctx.minionId, spec);
      if (tracker && seededPaths.length) {
        for (const resolvedPath of seededPaths) tracker.recordRead(resolvedPath, spawned.id);
      }
      return compactMember(spawned);
    }),
    tool('org.spawn_team', 'Atomically form a multi-minion team in one call (each member requires name, model, capabilities:[...], instructions): members may cross-reference each other by name in contacts, manager, and waitFor (0-token wait until upstream peers settle). Set stepBack:true when the team includes an org.complete owner so you sleep immediately and free a concurrency slot.', spawnTeamSchema, async (args, ctx) => {
      if (!Array.isArray(args.members) || !args.members.length) throw new Error('members must be a nonempty array');
      const specs: MinionSpec[] = [];
      const seededByIndex: string[][] = [];
      for (const raw of args.members) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Each team member must be an object');
        const entry = raw as JsonObject;
        string(entry, 'name'); string(entry, 'instructions'); string(entry, 'model');
        const { seedFiles, ...rawSpec } = entry;
        let initialMessage = typeof rawSpec.initialMessage === 'string' ? rawSpec.initialMessage : undefined;
        let seededPaths: string[] = [];
        if (seedFiles !== undefined) {
          const seeded = await formatSeedFiles(ctx.workspace, seedFiles, ctx.signal);
          seededPaths = seeded.resolvedPaths;
          if (seeded.text) {
            const base = initialMessage ?? 'Begin the task described in your instructions.';
            initialMessage = `${base}\n\n${seeded.text}`;
          }
        }
        specs.push({
          ...(rawSpec as unknown as MinionSpec),
          ...(initialMessage === undefined ? {} : { initialMessage }),
          capabilities: normalizeGrants(entry.capabilities),
        });
        seededByIndex.push(seededPaths);
      }
      const stepBack = args.stepBack === true;
      const spawned = await ctx.runtime.spawnTeam(ctx.minionId, specs, stepBack ? { stepBack: true } : undefined);
      if (tracker) {
        for (let i = 0; i < spawned.length; i++) {
          for (const resolvedPath of seededByIndex[i] ?? []) tracker.recordRead(resolvedPath, spawned[i]!.id);
        }
      }
      return {
        members: spawned.map(compactMember),
        ...(stepBack ? { steppingBack: true } : {}),
      };
    }),
    tool('org.configure', 'Patch a managed minion by ID or unique name (grants stay within your delegable subset).', schema({ targetId: text, patch: { type: 'object', properties: specProperties, additionalProperties: false } }, ['targetId', 'patch']), async (args, ctx) => {
      if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch)) throw new Error('patch must be an object');
      const rawPatch = args.patch as Record<string, unknown>;
      const patch: Partial<MinionSpec> = {
        ...(rawPatch as Partial<MinionSpec>),
        ...(rawPatch.capabilities !== undefined ? { capabilities: normalizeGrants(rawPatch.capabilities) } : {}),
      };
      return compactMember(await ctx.runtime.configure(ctx.minionId, string(args, 'targetId'), patch));
    }),
    tool('org.retire', 'Retire a managed minion (ID or unique name) and return its unfinished/queued messages for reassignment.', schema({ targetId: text }, ['targetId']), async (args, ctx) => {
      const { undelivered, inProgress } = await ctx.runtime.retire(ctx.minionId, string(args, 'targetId'));
      return {
        retired: true,
        ...(inProgress.length ? { inProgress: inProgress.map(undeliveredView) } : {}),
        ...(undelivered.length ? { undelivered: undelivered.map(undeliveredView) } : {}),
      };
    }),
    tool('org.connect', 'Connect two minions (ID or unique name) for bidirectional mailbox messages.', schema({ leftId: text, rightId: text }, ['leftId', 'rightId']), async (args, ctx) => { ctx.runtime.connect(ctx.minionId, string(args, 'leftId'), string(args, 'rightId')); return { connected: true }; }),
    tool('org.send', 'Send brief message to connected minion(s) via toId or toIds:[...] (IDs or unique names; reference file paths). Set yield:true to sleep immediately.', schema({ toId: text, toIds: { type: 'array', items: text }, content: text, yield: { type: 'boolean' } }, ['content']), async (args, ctx) => {
      const content = string(args, 'content');
      const targets: string[] = [];
      if (typeof args.toId === 'string' && args.toId.trim()) targets.push(args.toId);
      if (args.toIds !== undefined) {
        if (!Array.isArray(args.toIds) || args.toIds.some(id => typeof id !== 'string' || !id.trim())) {
          throw new Error('toIds must be an array of nonempty strings');
        }
        for (const id of args.toIds as string[]) if (!targets.includes(id)) targets.push(id);
      }
      if (!targets.length) throw new Error('Provide toId or toIds');
      const shouldYield = args.yield === true;
      const statuses: Record<string, string> = {};
      for (let i = 0; i < targets.length; i++) {
        const toId = targets[i]!;
        let before: string | undefined;
        try { before = ctx.runtime.get(toId).status; } catch { /* let send report validation error */ }
        const yieldNow = shouldYield && i === targets.length - 1;
        ctx.runtime.send(ctx.minionId, toId, content, undefined, yieldNow ? { yield: true } : undefined);
        statuses[toId] = before === 'idle' || before === 'failed' ? 'waking' : (before ?? 'queued');
      }
      if (targets.length === 1) {
        return { queued: true, recipientStatus: statuses[targets[0]!], ...(shouldYield ? { yielding: true } : {}) };
      }
      return { queued: true, recipients: statuses, ...(shouldYield ? { yielding: true } : {}) };
    }),
    tool('org.wait', 'Sleep until all minionIds (IDs/unique names; default: active/queued direct children) reply or finish, then wake once with all reports.', schema({ minionIds: { type: 'array', items: text } }), async (args, ctx) => {
      let ids: string[] | undefined;
      if (args.minionIds !== undefined) {
        if (!Array.isArray(args.minionIds) || args.minionIds.some(id => typeof id !== 'string' || !id.trim())) {
          throw new Error('minionIds must be an array of nonempty strings');
        }
        ids = args.minionIds as string[];
      }
      return ctx.runtime.wait(ctx.minionId, ids);
    }),
    tool('org.ask_user', 'Ask the user a necessary clarification and yield until answered.', schema({ question: text }, ['question']), async (args, ctx) => { ctx.runtime.askUser(ctx.minionId, string(args, 'question')); return { waitingForUser: true }; }),
    tool('org.complete', 'Deliver the final result to the user and end the task.', schema({ output: text }, ['output']), async (args, ctx) => { ctx.runtime.complete(ctx.minionId, string(args, 'output')); return { delivered: true }; }),
  ];
  if (!snapshot) return org;
  return [
    ...org,
    tool('org.snapshot', 'Capture workspace state without changing the user branch or index.', schema({ label: text }), async (args) => ({ id: await snapshot.capture(typeof args.label === 'string' ? args.label : undefined) })),
    tool('org.diff', 'Summarize workspace changes since a snapshot.', schema({ snapshotId: text }, ['snapshotId']), async (args) => ({ diff: await snapshot.diff(string(args, 'snapshotId')) }), true),
    tool('org.restore', 'Restore a workspace snapshot and discard failed conversation history, retaining only a short lesson. External shell/network side effects cannot be undone.', schema({ snapshotId: text, lesson: text, targetId: text }, ['snapshotId', 'lesson']), async (args, ctx) => {
      const snapshotId = string(args, 'snapshotId');
      const lesson = string(args, 'lesson');
      const target = typeof args.targetId === 'string' ? args.targetId : ctx.minionId;
      // Validate every argument and the management boundary before changing the workspace.
      const member = ctx.runtime.get(target);
      let ancestor = member;
      const visited = new Set<string>();
      while (ancestor.id !== ctx.minionId && ancestor.parentId && !visited.has(ancestor.id)) { visited.add(ancestor.id); ancestor = ctx.runtime.get(ancestor.parentId); }
      if (ancestor.id !== ctx.minionId) throw new Error('Cannot reset unrelated minion history');
      await snapshot.restore(snapshotId);
      tracker?.resetConflicts();
      ctx.runtime.resetHistory(ctx.minionId, member.id, lesson);
      ctx.emit({ type: 'snapshot.restored', minionId: ctx.minionId, data: { snapshotId, targetId: member.id } });
      return { restored: true, historyReset: true };
    }),
  ];
}
