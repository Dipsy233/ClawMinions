import type { AttachmentRef, AttachmentResolver, Capability, CapabilityContext, CapabilityGrant, JsonObject, Message, Minion, MinionSpec, SnapshotAdapter } from '../../core/types/index.js';
import { attachmentHandle, isAttachmentHandle } from '../../shared/attachment.js';
import { createAttachmentStore, isAttachmentUri } from '../../adapters/attachments/index.js';
import { writableFile } from '../workspace/index.js';
import type { WorkspaceTrackerPort } from '../workspace/index.js';
import { configurePatchProperties, hireSchema, schema, string, text, waitModeEnum } from './schemas.js';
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
    ...(member.parentId ? { manager: format(member.manager ?? member.parentId) } : {}),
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
  ...(message.attachments?.length ? { attachments: message.attachments.map(attachmentHandle) } : {}),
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
  const org = [
    tool('members', 'list', "List members, or show one member's spec.", schema({ member: text }), async (args, ctx) => {
      const members = ctx.runtime.list(metadataOnly);
      const formatActor = handleFormatter(ctx, members);
      const ref = typeof args.member === 'string' ? args.member.trim() : undefined;
      if (ref) {
        const { history: _history, compact: _compact, ...member } = ctx.runtime.get(ref, metadataOnly);
        const canSeeError = member.id === ctx.minionId || member.parentId === ctx.minionId;
        const { lastError, ...rest } = member;
        return {
          ...rest,
          ...(member.parentId ? { manager: formatActor(member.manager ?? member.parentId) } : {}),
          contacts: (member.contacts ?? []).map(formatActor),
          ...(lastError ? (canSeeError ? { lastError: clip(lastError, 300) } : { needsAttention: true }) : {}),
        };
      }
      return members.map(m => compactMember(m, { formatActor, viewerId: ctx.minionId }));
    }, true),
    tool('hire', 'hire', 'Hire one or more members.', hireSchema, async (args, ctx) => {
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
      const sharedRefs = normalizeSeedRefs(args.seedFiles);
      const seededByIndex: SeedSlice[][] = [];
      for (const raw of args.members) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Each team member must be an object');
        const entry = cleanSpawnSpec(raw as JsonObject);
        string(entry, 'name'); string(entry, 'instructions'); string(entry, 'model');
        if (entry.brief !== undefined && typeof entry.brief !== 'string') throw new Error('member brief must be a string');
        const dormant = entry.start === 'standby' && !(Array.isArray(entry.waitFor) && entry.waitFor.length);
        if (dormant && normalizeSeedRefs(entry.seedFiles).length) {
          throw new Error('A standby member without waitFor cannot receive seedFiles.');
        }
        const individual = normalizeGrants(entry.capabilities);
        const { spec, slices } = await seed(entry, dormant ? [] : sharedRefs);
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
    tool('configure', 'configure', 'Change yourself or a member below you.', schema({
      member: text, patch: schema(configurePatchProperties),
    }, ['member', 'patch']), async (args, ctx) => {
      const targetId = string(args, 'member').trim();
      if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch)) throw new Error('patch must be an object');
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
        const bundles = additions.filter(g => g.name.startsWith('bundle:'));
        const grants = additions.filter(g => !g.name.startsWith('bundle:'));
        basePatch.capabilities = [...mergeTeamGrants(existing!.capabilities, grants), ...bundles];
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
    tool('retire', 'retire', 'Remove a member below you. Returns unfinished messages.', schema({
      member: text, recursive: { type: 'boolean', description: 'Also remove its descendants.' },
    }, ['member']), async (args, ctx) => {
      const target = string(args, 'member').trim();
      const recursive = args.recursive === true;
      const formatActor = handleFormatter(ctx);
      const { undelivered, inProgress, retiredIds } = await ctx.runtime.retire(
        ctx.minionId, target, recursive ? { recursive: true } : undefined,
      );
      return {
        retired: true,
        ...(recursive && retiredIds ? { retiredIds } : {}),
        ...(inProgress.length ? { inProgress: inProgress.map(m => undeliveredView(m, formatActor)) } : {}),
        ...(undelivered.length ? { undelivered: undelivered.map(m => undeliveredView(m, formatActor)) } : {}),
      };
    }),
    tool('send', 'send', 'Send text, attachments or both to contacts.', schema({
      to: { anyOf: [text, { type: 'array', items: text }], description: 'Contact name, ID, "user", or a list.' },
      content: text,
      useDraft: { type: 'boolean', description: 'True forwards your last unsent text once, instead of content.' },
      attachments: {
        type: 'array',
        items: text,
        description: 'Snapshot workspace images or UTF-8 files (requires read), or forward att: handles or attachment:// URIs. Paths in content stay live.',
      },
    }, ['to']), async (args, ctx) => {
      const useDraft = args.useDraft === true;
      if (args.useDraft !== undefined && (!useDraft || args.content !== undefined)) {
        throw new Error('Provide exactly one of content or useDraft=true.');
      }
      const rawList = args.attachments == null ? [] : stringList(args.attachments, 'attachments');
      const attachmentOnly = rawList.length && (args.content == null || (typeof args.content === 'string' && !args.content.trim()));
      const content = useDraft ? ctx.draft : attachmentOnly ? '' : string(args, 'content');
      if (content === undefined) throw new Error('No draft available. Provide content.');
      const targets = Array.isArray(args.to)
        ? [...new Set(stringList(args.to, 'to'))]
        : typeof args.to === 'string' && args.to.trim() ? [args.to.trim()] : [];
      if (!targets.length) throw new Error('to must include at least one recipient');
      let resolvedAttachments: AttachmentRef[] | undefined;
      if (rawList.length) {
        const resolver = attachmentResolver ?? createAttachmentStore(ctx.workspace);
        const refs = new Map<string, AttachmentRef>();
        for (const input of new Set(rawList)) {
          const staged = isAttachmentUri(input) || isAttachmentHandle(input);
          const prior = staged ? ctx.receivedAttachment?.(ref => ref.kind === 'staged'
            && (ref.uri === input || attachmentHandle(ref) === input)) : undefined;
          if (!prior) ctx.requireCapability?.('read');
          const ref = resolver.snapshot ? await resolver.snapshot(input, ctx.signal) : await resolver.inspect(input, ctx.signal);
          if (!ref) throw new Error(`Attachment "${input}" is not a supported image or UTF-8 file.`);
          if (refs.has(ref.uri)) continue;
          if (prior && (ref.uri !== prior.uri || ref.sha256 !== prior.sha256)) {
            throw new Error(`Attachment no longer matches the received reference: ${input}`);
          }
          refs.set(ref.uri, prior ? {
            ...ref, ...(prior.name ? { name: prior.name } : {}), ...(prior.caption ? { caption: prior.caption } : {}),
          } : ref);
        }
        resolvedAttachments = [...refs.values()];
      }
      const sendOptions = useDraft ? { preserveContent: true, attachments: resolvedAttachments }
        : resolvedAttachments?.length ? { attachments: resolvedAttachments } : undefined;
      const statuses = ctx.runtime.sendMany(ctx.minionId, targets, content, undefined, sendOptions);
      const recipients = targets.length === 1 ? { recipientStatus: statuses?.[targets[0]!] } : { recipients: statuses };
      return {
        queued: true,
        ...(statuses ? recipients : {}),
        ...(resolvedAttachments?.length ? { attachments: resolvedAttachments.map(attachmentHandle) } : {}),
      };
    }),
    {
      ...tool('sleep', 'sleep', 'End your current wake. New mail wakes you again.', schema({}), async (_args, ctx) => ctx.runtime.sleep(ctx.minionId)),
      builtinSleep: true as const,
    },
    tool('wait', 'wait', 'Pause until members finish with sleep. Messages do not end the wait.', schema({
      members: { type: 'array', items: text, description: 'Defaults to your direct reports.' }, mode: waitModeEnum,
    }), async (args, ctx) => {
      const targets = typeof args.members === 'string' ? [args.members] : args.members;
      const ids = targets == null ? [] : stringList(targets, 'members');
      const mode = args.mode == null || args.mode === '' ? 'all' : args.mode;
      if (mode !== 'any' && mode !== 'all') throw new Error('mode must be "all" or "any"');
      return ctx.runtime.wait(ctx.minionId, ids.length ? ids : undefined, mode);
    }),
  ];
  if (!snapshot) return org;
  return [
    ...org,
    tool('snapshot', 'snapshot', 'Capture workspace state without changing the user branch or index.', schema({ label: text }), async (args, ctx) => ({ id: await snapshot.capture(typeof args.label === 'string' && args.label.trim() ? args.label : undefined, ctx.signal) })),
    tool('diff', 'diff', 'Summarize workspace changes since a snapshot.', schema({ snapshotId: text }, ['snapshotId']), async (args, ctx) => ({ diff: await snapshot.diff(string(args, 'snapshotId'), ctx.signal) }), true),
    tool('restore', 'restore', 'Restore workspace files and reset target history with a lesson. External side effects are not undone.', schema({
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
          // Resolve before the adapter replaces/deletes links. Use its slash normalization even on POSIX.
          const identities = new Set<string>();
          for (const p of restorePaths) {
            ctx.signal.throwIfAborted();
            const { file, target } = await writableFile(ctx, p.replace(/\\/g, '/'));
            identities.add(file);
            identities.add(target);
          }
          await snapshot.restore(snapshotId, ctx.signal, restorePaths);
          tracker?.resetPaths([...identities]);
        }
      } else {
        // A full restore can also delete files not listed in the snapshot.
        const writablePaths = ctx.runtime.get(ctx.minionId, metadataOnly).writablePaths ?? [];
        const protectedPaths = ctx.runtime.getGate?.()?.protectedPaths ?? [];
        if (writablePaths.length || protectedPaths.length) {
          ctx.emit({ type: 'workspace.denied', minionId: ctx.minionId, data: { path: '.', writablePaths, protectedPaths } });
          throw new Error('Full restore is unavailable with writablePaths or protectedPaths; specify paths or scope:"target".');
        }
        await snapshot.restore(snapshotId, ctx.signal);
        tracker?.resetConflicts();
      }
      tracker?.clearMinionReads(member.id);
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
