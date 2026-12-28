import type { AttachmentRef, AttachmentResolver, Capability, CapabilityContext, CapabilityGrant, JsonObject, Message, Minion, MinionSpec, SnapshotAdapter, WaitMode } from '../../core/types/index.js';
import { createAttachmentStore } from '../../adapters/attachments/index.js';
import { localPath } from '../workspace/index.js';
import type { WorkspaceTrackerPort } from '../workspace/index.js';
import { configurePatchProperties, schema, spawnSchema, spawnTeamSchema, string, text, waitModeEnum } from './schemas.js';
import { cleanSpawnSpec, clip, mergeTeamGrants, normalizeGrants, normalizeSeedRefs, recordSeeds, seedBatch, type SeedSlice } from './seed.js';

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

export function stringList(raw: unknown, label: string, trim = true): string[] {
  if (!Array.isArray(raw) || raw.some(v => typeof v !== 'string' || !v.trim())) {
    throw new Error(`${label} must be an array of nonempty strings`);
  }
  return trim ? raw.map(v => (v as string).trim()) : [...raw];
}

export interface CompactMemberOptions {
  /** Optional map/resolver turning internal minion IDs into AI-facing handles. */
  formatActor?: (id: string) => string;
  /** Optional caller ID; when set, raw `lastError` is only exposed for self or direct children. */
  viewerId?: string;
}

/**
 * Tool results are re-sent with every later request of the caller, so they stay compact:
 * no history and no instructions unless one member is requested explicitly.
 */
export function compactMember(member: Minion, options: CompactMemberOptions = {}): JsonObject {
  const format = (id: string): string => (id === 'user' || id === 'system' ? id : (options.formatActor?.(id) ?? id));
  const delegable = member.capabilities.filter(grant => grant.delegable).map(grant => grant.name);
  const canSeeError = !options.viewerId || member.id === options.viewerId || member.parentId === options.viewerId;
  const contacts = (member.contacts ?? []).map(format);
  return {
    id: member.id, name: member.name, model: member.model,
    ...(member.brief ? { hasBrief: true } : {}),
    ...(member.writablePaths?.length ? { writablePaths: member.writablePaths } : {}),
    status: member.status,
    ...(member.parentId ? { manager: format(member.parentId) } : {}),
    capabilities: member.capabilities.map(grant => grant.name),
    ...(delegable.length ? { delegable } : {}),
    contacts,
    ...(member.note ? { note: clip(member.note, 160) } : {}),
    ...(member.lastError
      ? (canSeeError ? { lastError: clip(member.lastError, 160) } : { needsAttention: true })
      : {}),
  };
}
export const undeliveredView = (message: Message, formatActor?: (id: string) => string): JsonObject => ({
  id: message.id,
  from: message.from === 'user' || message.from === 'system' ? message.from : (formatActor?.(message.from) ?? message.from),
  content: clip(message.content, 2000),
});

/**
 * All organizational actions are ordinary registered capabilities. Snapshot tools are included
 * only when a snapshot adapter is supplied, so a no-rollback setup does not pay for their schemas.
 */
export function createOrgCapabilities(
  snapshot?: SnapshotAdapter,
  options: { tracker?: WorkspaceTrackerPort; commandTimeoutMs?: number; attachments?: AttachmentResolver } = {},
): Capability[] {
  const tracker = options.tracker;
  const attachmentResolver = options.attachments;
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
    ...(name === 'send' && { builtinSend: true }),
    description,
    parameters,
    ...(readOnly ? { readOnly: true } : {}),
    execute,
  });
  const metadataOnly = { includeHistory: false };
  const handleFormatter = (ctx: CapabilityContext, members = ctx.runtime.list(metadataOnly)): ((id: string) => string) => {
    const names = new Map(members.map(m => [m.id, m.name]));
    return (id: string) => (id === 'user' || id === 'system' ? id : (names.get(id) ?? id));
  };
  const pickMemberRef = (args: JsonObject, primary: string, legacy: string): string => {
    const rawPrimary = args[primary];
    if (typeof rawPrimary === 'string' && rawPrimary.trim()) return rawPrimary.trim();
    const rawLegacy = args[legacy];
    if (typeof rawLegacy === 'string' && rawLegacy.trim()) return rawLegacy.trim();
    throw new Error(`${primary} (or ${legacy}) must be a nonempty string`);
  };
  const org = [
    tool('members', 'list', 'List team members (compact summary; pass member name for full spec).', schema({ member: text, id: text }), async (args, ctx) => {
      const members = ctx.runtime.list(metadataOnly);
      const formatActor = handleFormatter(ctx, members);
      const ref = (typeof args.member === 'string' && args.member.trim())
        ? args.member.trim()
        : (typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined);
      if (ref) {
        const { history: _history, compact: _compact, ...member } = ctx.runtime.get(ref, metadataOnly);
        const canSeeError = member.id === ctx.minionId || member.parentId === ctx.minionId;
        const { lastError, ...rest } = member;
        return {
          ...rest,
          ...(member.parentId ? { manager: formatActor(member.parentId) } : {}),
          contacts: (member.contacts ?? []).map(formatActor),
          ...(lastError ? (canSeeError ? { lastError: clip(lastError, 300) } : { needsAttention: true }) : {}),
        };
      }
      return members.map(m => compactMember(m, { formatActor, viewerId: ctx.minionId }));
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
      const formatActor = handleFormatter(ctx);
      const view = compactMember(spawned, { formatActor, viewerId: ctx.minionId });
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
      const formatActor = handleFormatter(ctx);
      return {
        members: spawned.map(m => compactMember(m, { formatActor, viewerId: ctx.minionId })),
        peersLinked: linkPeers && spawned.length > 1,
        ...(teamBrief ? { briefShared: true } : {}),
        ...(stepBack ? { steppingBack: true } : {}),
      };
    }),
    tool('configure', 'configure', 'Update a managed member spec or waitFor dependencies. Use addCapabilities/addWritablePaths/addContacts to expand scope without overwriting existing grants.', schema({ member: text, targetId: text, patch: { type: 'object', properties: configurePatchProperties, additionalProperties: false } }, ['patch']), async (args, ctx) => {
      if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch)) throw new Error('patch must be an object');
      const targetId = pickMemberRef(args, 'member', 'targetId');
      const rawPatch = args.patch as Record<string, unknown>;
      const cleanedPatch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawPatch)) {
        // Host metadata is outside the model-facing patch schema, even for self-configuration.
        if (!Object.hasOwn(configurePatchProperties, k) || v === undefined || v === null) continue;
        // Blank strings for required identity/execution fields or empty waitMode/initialMessage are strict-schema placeholders, not valid replacements.
        if ((k === 'name' || k === 'model' || k === 'instructions' || k === 'initialMessage' || k === 'waitMode') && typeof v === 'string' && !v.trim()) continue;
        cleanedPatch[k] = v;
      }
      const { addCapabilities, addWritablePaths, addContacts, ...basePatch } = cleanedPatch;
      const hasNonEmpty = (v: unknown): boolean => v !== undefined && !(Array.isArray(v) && v.length === 0);
      const needsExisting = hasNonEmpty(addCapabilities) || hasNonEmpty(addWritablePaths) || hasNonEmpty(addContacts);
      const existing = needsExisting ? ctx.runtime.get(targetId, metadataOnly) : undefined;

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
      const updated = await ctx.runtime.configure(ctx.minionId, targetId, patch);
      return compactMember(updated, { formatActor: handleFormatter(ctx), viewerId: ctx.minionId });
    }),
    tool('retire', 'retire', 'Retire a managed member (and descendants if recursive:true), returning unfinished messages.', schema({ member: text, targetId: text, recursive: { type: 'boolean', description: 'If true, also retire all live descendants.' } }), async (args, ctx) => {
      const recursive = args.recursive === true;
      const formatActor = handleFormatter(ctx);
      const { undelivered, inProgress, retiredIds } = await ctx.runtime.retire(
        ctx.minionId,
        pickMemberRef(args, 'member', 'targetId'),
        recursive ? { recursive: true } : undefined,
      );
      return {
        retired: true,
        ...(recursive && retiredIds ? { retiredIds } : {}),
        ...(inProgress.length ? { inProgress: inProgress.map(m => undeliveredView(m, formatActor)) } : {}),
        ...(undelivered.length ? { undelivered: undelivered.map(m => undeliveredView(m, formatActor)) } : {}),
      };
    }),
    tool('connect', 'connect', 'Connect two live members (or a managed member and "user") with a bidirectional mailbox link.', schema({ leftId: text, rightId: text }, ['leftId', 'rightId']), async (args, ctx) => { ctx.runtime.connect(ctx.minionId, string(args, 'leftId'), string(args, 'rightId')); return { connected: true }; }),
    tool('send', 'send', 'Deliver to explicitly chosen contacts and continue this wake.', schema({
      to: { anyOf: [text, { type: 'array', items: text }], description: 'Connected peer ID/name, array of recipients, or "user".' },
      content: text,
      useDraft: { type: 'boolean', description: 'Set true instead of content to forward your preceding tool-free text once.' },
      attachments: {
        type: 'array',
        items: text,
        description: 'Optional relative workspace image paths or attachment://<sha256>.<ext> URIs to attach by reference.',
      },
    }, ['to']), async (args, ctx) => {
      const useDraft = args.useDraft === true;
      if (args.useDraft !== undefined && (!useDraft || args.content !== undefined)) {
        throw new Error('Provide exactly one of content or useDraft=true.');
      }
      const content = useDraft ? ctx.draft : string(args, 'content');
      if (content === undefined) throw new Error('No draft available. Provide content.');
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
      let resolvedAttachments: AttachmentRef[] | undefined;
      if (args.attachments !== undefined && args.attachments !== null) {
        const rawList = stringList(args.attachments, 'attachments');
        if (rawList.length) {
          const resolver = attachmentResolver ?? createAttachmentStore(ctx.workspace);
          const refs: AttachmentRef[] = [];
          const seenUris = new Set<string>();
          for (const rawItem of rawList) {
            const ref = await resolver.inspect(rawItem, ctx.signal);
            if (!ref) {
              throw new Error(`Attachment "${rawItem}" is not a supported image (PNG, JPEG, GIF, or WebP).`);
            }
            if (!seenUris.has(ref.uri)) {
              seenUris.add(ref.uri);
              refs.push(ref);
            }
          }
          resolvedAttachments = refs;
        }
      }
      const sendOptions = useDraft ? { preserveContent: true, attachments: resolvedAttachments }
        : resolvedAttachments?.length ? { attachments: resolvedAttachments } : undefined;
      const statuses = ctx.runtime.sendMany(ctx.minionId, targets, content, undefined, sendOptions);
      if (targets.length === 1) {
        return {
          queued: true,
          ...(statuses ? { recipientStatus: statuses[targets[0]!] } : {}),
          ...(resolvedAttachments?.length ? { attachments: resolvedAttachments.map(a => a.uri) } : {}),
        };
      }
      return {
        queued: true,
        ...(statuses ? { recipients: statuses } : {}),
        ...(resolvedAttachments?.length ? { attachments: resolvedAttachments.map(a => a.uri) } : {}),
      };
    }),
    {
      ...tool('sleep', 'sleep', 'End this wake without sending a message or declaring the task complete.', schema({}), async (_args, ctx) => ctx.runtime.sleep(ctx.minionId)),
      builtinSleep: true as const,
    },
    tool('wait', 'wait', 'Wait for members (default: direct children) to normally finish a wake ("all" or "any"). Ordinary messages do not complete a wait.', schema({ members: { type: 'array', items: text }, minionIds: { type: 'array', items: text }, mode: waitModeEnum }), async (args, ctx) => {
      let ids: string[] | undefined;
      const hasMembers = args.members != null && !(Array.isArray(args.members) && !args.members.length);
      const targetLabel = hasMembers ? 'members' : 'minionIds';
      const rawTargets = args[targetLabel];
      if (typeof rawTargets === 'string' && rawTargets.trim()) {
        ids = [rawTargets.trim()];
      } else if (rawTargets !== undefined && rawTargets !== null) {
        if (!Array.isArray(rawTargets) || rawTargets.some(id => typeof id !== 'string' || !id.trim())) {
          throw new Error(`${targetLabel} must be an array of nonempty strings`);
        }
        if (rawTargets.length > 0) ids = rawTargets.map(id => id.trim());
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
      paths: { type: 'array', items: text, minItems: 1, description: 'Optional nonempty list of relative workspace paths to restore instead of the entire workspace.' },
    }, ['snapshotId', 'lesson']), async (args, ctx) => {
      const snapshotId = string(args, 'snapshotId');
      const lesson = string(args, 'lesson');
      const target = typeof args.targetId === 'string' && args.targetId.trim() ? args.targetId : ctx.minionId;
      const scope = args.scope === undefined || args.scope === null || args.scope === '' ? 'all' : args.scope;
      if (scope !== 'all' && scope !== 'target') throw new Error('scope must be "all" or "target"');
      let restorePaths: string[] | undefined;
      if (args.paths !== undefined && args.paths !== null) {
        restorePaths = stringList(args.paths, 'paths', false);
        if (!restorePaths.length) throw new Error('paths must be nonempty; omit paths to use scope');
        for (const p of restorePaths) await localPath(ctx.workspace, p);
      }
      // Validate every argument and the management boundary before changing the workspace.
      const member = ctx.runtime.get(target, metadataOnly);
      if (member.status === 'retired') throw new Error(`Minion is retired: ${member.id}`);
      let ancestor = member;
      const visited = new Set<string>();
      while (ancestor.id !== ctx.minionId && ancestor.parentId && !visited.has(ancestor.id)) { visited.add(ancestor.id); ancestor = ctx.runtime.get(ancestor.parentId, metadataOnly); }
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
