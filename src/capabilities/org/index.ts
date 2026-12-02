import type { Capability, CapabilityGrant, JsonObject, Message, Minion, MinionSpec, SnapshotAdapter } from '../../core/types/index.js';

const string = (args: JsonObject, key: string): string => {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} must be a nonempty string`);
  return value;
};
const schema = (properties: JsonObject, required: string[] = []): JsonObject => ({ type: 'object', properties, required, additionalProperties: false });
const text = { type: 'string' };
const grants = { type: 'array', items: { type: 'object', properties: { name: text, delegable: { type: 'boolean' } }, required: ['name'], additionalProperties: false } };
const specProperties = { name: text, instructions: text, model: text, capabilities: grants, contacts: { type: 'array', items: text }, initialMessage: text };
const clip = (value: string, size: number): string => value.length > size ? `${value.slice(0, size)}…` : value;

/** Allow omitted delegable (defaults to false) or bare capability name strings for ergonomic spawning. */
function normalizeGrants(raw: unknown): CapabilityGrant[] {
  if (!Array.isArray(raw)) throw new Error('capabilities must be an array');
  return raw.map(item => {
    if (typeof item === 'string') return { name: item, delegable: false };
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const entry = item as Record<string, unknown>;
      return { name: entry.name as string, delegable: entry.delegable === undefined ? false : entry.delegable as boolean };
    }
    return item as CapabilityGrant;
  });
}

/**
 * Tool results are re-sent with every later request of the caller, so they stay compact:
 * no history and no instructions unless one member is requested explicitly.
 */
export function compactMember(member: Minion): JsonObject {
  const delegable = member.capabilities.filter(grant => grant.delegable).map(grant => grant.name);
  return {
    id: member.id, name: member.name, model: member.model, status: member.status,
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
export function createOrgCapabilities(snapshot?: SnapshotAdapter): Capability[] {
  const tool = (name: string, description: string, parameters: JsonObject, execute: Capability['execute']): Capability => ({ name, description, parameters, execute });
  const org = [
    tool('org.list', 'Compact roster: ids, status, models, grants, contacts, last reply/error. Pass id for one member\'s full spec (instructions, metadata).', schema({ id: text }), async (args, ctx) => {
      if (typeof args.id === 'string' && args.id.trim()) {
        const { history: _history, ...member } = ctx.runtime.get(args.id);
        return member;
      }
      return ctx.runtime.list().map(compactMember);
    }),
    tool('org.spawn', 'Create a minion with arbitrary instructions/model and a delegable subset of your own capabilities (delegable defaults to false). Parent and child are auto-connected; contacts is only for extra peer IDs. Set initialMessage to wake it with work.', schema(specProperties, ['name', 'instructions', 'model', 'capabilities']), async (args, ctx) => {
      string(args, 'name'); string(args, 'instructions'); string(args, 'model');
      const spec: MinionSpec = { ...(args as unknown as MinionSpec), capabilities: normalizeGrants(args.capabilities) };
      return compactMember(await ctx.runtime.spawn(ctx.minionId, spec));
    }),
    tool('org.configure', 'Adjust a managed minion. New grants remain limited to capabilities you may delegate.', schema({ targetId: text, patch: { type: 'object', properties: specProperties, additionalProperties: false } }, ['targetId', 'patch']), async (args, ctx) => {
      if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch)) throw new Error('patch must be an object');
      const rawPatch = args.patch as Record<string, unknown>;
      const patch: Partial<MinionSpec> = {
        ...(rawPatch as Partial<MinionSpec>),
        ...(rawPatch.capabilities !== undefined ? { capabilities: normalizeGrants(rawPatch.capabilities) } : {}),
      };
      return compactMember(await ctx.runtime.configure(ctx.minionId, string(args, 'targetId'), patch));
    }),
    tool('org.retire', 'Retire a managed minion. Returns messages it had not finished (queued, or in progress if it was mid-wake) so you can reassign them.', schema({ targetId: text }, ['targetId']), async (args, ctx) => {
      const { undelivered, inProgress } = await ctx.runtime.retire(ctx.minionId, string(args, 'targetId'));
      return {
        retired: true,
        ...(inProgress.length ? { inProgress: inProgress.map(undeliveredView) } : {}),
        ...(undelivered.length ? { undelivered: undelivered.map(undeliveredView) } : {}),
      };
    }),
    tool('org.connect', 'Connect two minions for direct bidirectional mailbox messages.', schema({ leftId: text, rightId: text }, ['leftId', 'rightId']), async (args, ctx) => { ctx.runtime.connect(ctx.minionId, string(args, 'leftId'), string(args, 'rightId')); return { connected: true }; }),
    tool('org.send', 'Send a brief message to a connected minion; reference shared files instead of copying large artifacts. Set yield:true if this is your final report for this wake so you sleep immediately without another model step.', schema({ toId: text, content: text, yield: { type: 'boolean' } }, ['toId', 'content']), async (args, ctx) => {
      const toId = string(args, 'toId');
      let before: string | undefined;
      try { before = ctx.runtime.get(toId).status; } catch { /* let send report validation error */ }
      const shouldYield = args.yield === true;
      ctx.runtime.send(ctx.minionId, toId, string(args, 'content'), undefined, shouldYield ? { yield: true } : undefined);
      const recipientStatus = before === 'idle' || before === 'failed' ? 'waking' : (before ?? 'queued');
      return { queued: true, recipientStatus, ...(shouldYield ? { yielding: true } : {}) };
    }),
    tool('org.wait', 'Sleep until all specified minions (or, if omitted, all your active/queued direct children) reply or finish, then wake ONCE with all their messages batched. Saves wasted intermediate wakeups.', schema({ minionIds: { type: 'array', items: text } }), async (args, ctx) => {
      let ids: string[] | undefined;
      if (args.minionIds !== undefined) {
        if (!Array.isArray(args.minionIds) || args.minionIds.some(id => typeof id !== 'string' || !id.trim())) {
          throw new Error('minionIds must be an array of nonempty strings');
        }
        ids = args.minionIds as string[];
      }
      return ctx.runtime.wait(ctx.minionId, ids);
    }),
    tool('org.ask_user', 'Ask the user a necessary clarification and yield. The same minion resumes after the answer.', schema({ question: text }, ['question']), async (args, ctx) => { ctx.runtime.askUser(ctx.minionId, string(args, 'question')); return { waitingForUser: true }; }),
    tool('org.complete', 'Deliver the final result to the user and end the task. Use only when the requested outcome is ready.', schema({ output: text }, ['output']), async (args, ctx) => { ctx.runtime.complete(ctx.minionId, string(args, 'output')); return { delivered: true }; }),
  ];
  if (!snapshot) return org;
  return [
    ...org,
    tool('org.snapshot', 'Capture workspace state without changing the user branch or index.', schema({ label: text }), async (args) => ({ id: await snapshot.capture(typeof args.label === 'string' ? args.label : undefined) })),
    tool('org.diff', 'Summarize workspace changes since a snapshot.', schema({ snapshotId: text }, ['snapshotId']), async (args) => ({ diff: await snapshot.diff(string(args, 'snapshotId')) })),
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
      ctx.runtime.resetHistory(ctx.minionId, target, lesson);
      ctx.emit({ type: 'snapshot.restored', minionId: ctx.minionId, data: { snapshotId, targetId: target } });
      return { restored: true, historyReset: true };
    }),
  ];
}
