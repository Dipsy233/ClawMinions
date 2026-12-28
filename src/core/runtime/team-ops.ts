import { assertResolvable, type WaitGraph } from './wait-graph.js';
import { hasCompletedWake } from './wait.js';
import { USER_CONTACT_ID, clearWait, type Actor } from './actor.js';
import type { RuntimeContext } from './context.js';
import type { GrantedSpec } from './spec.js';
import type {
  AcceptanceGate,
  Message,
  Minion,
  MinionSpec,
  RetireResult,
  SpawnOptions,
  SpawnTeamOptions,
} from '../types/index.js';

/** Model-supplied records may include undeclared fields. Only persist spec data;
 * runtime state such as standby, compact and failure notes belongs to the scheduler. */
function childSpec(spec: GrantedSpec, sharedBrief?: string): GrantedSpec {
  const { name, instructions, model, capabilities, writablePaths, initialMessage, metadata } = spec;
  const ownBrief = spec.brief?.trim();
  const brief = sharedBrief && ownBrief && sharedBrief !== ownBrief
    ? `${sharedBrief}\n\n${ownBrief}` : (ownBrief || sharedBrief);
  return {
    name, instructions, model, capabilities,
    ...(brief ? { brief } : {}),
    ...(writablePaths?.length ? { writablePaths } : {}),
    ...(initialMessage !== undefined ? { initialMessage } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

export async function spawnMember(
  rt: RuntimeContext,
  actorRef: string,
  spec: MinionSpec,
  options?: SpawnOptions,
): Promise<Minion> {
  const parent = rt.authorize(actorRef, 'spawn');
  const actorId = parent.minion.id;
  if (rt.tokensExhausted) throw new Error('Token budget exhausted; no new minions can run');
  if (options?.gate !== undefined) rt.assertCanOwnGate(actorId, parent);
  const expanded = { ...spec, name: spec.name.trim(), capabilities: rt.registry.memberGrants(spec.capabilities) };
  rt.validateSpec(expanded);
  rt.assertUniqueLiveName(expanded.name);
  rt.registry.assertDelegable(parent.minion.capabilities, expanded.capabilities);
  if (expanded.start !== undefined && expanded.start !== 'now' && expanded.start !== 'standby') {
    throw new Error(`Invalid start mode "${String(expanded.start)}"; expected "now" or "standby"`);
  }
  const waitRefs = expanded.waitFor ?? [];
  if (!Array.isArray(waitRefs) || waitRefs.some(ref => typeof ref !== 'string' || !ref.trim())) {
    throw new Error('waitFor must be an array of nonempty strings');
  }
  if (expanded.start === 'standby' && !waitRefs.length && expanded.initialMessage !== undefined) {
    throw new Error('initialMessage cannot be combined with start:"standby" without waitFor');
  }
  const managerId = expanded.manager !== undefined ? rt.managed(actorId, expanded.manager).minion.id : actorId;
  if (rt.limits.maxMinions > 0 && rt.actors.size >= rt.limits.maxMinions) {
    rt.emit({ type: 'budget.minions', minionId: actorId });
    throw new Error(`Minion budget exhausted (${rt.limits.maxMinions})`);
  }
  const contactIds = [...new Set((expanded.contacts ?? []).map(contact => rt.resolveContactEndpoint(actorId, contact)))];
  const waitActors: Actor[] = [];
  const seenWait = new Set<string>();
  for (const ref of waitRefs) {
    const target = rt.liveActor(ref);
    if (seenWait.has(target.minion.id)) continue;
    seenWait.add(target.minion.id);
    waitActors.push(target);
  }
  if (options?.gate !== undefined) rt.applyGate(actorId, options.gate);
  const child = rt.createActor({
    ...childSpec(expanded),
    ...(expanded.contacts ? { contacts: contactIds } : {}),
    ...(expanded.start === 'standby' && !waitActors.length ? { standby: true } : {}),
  }, managerId);
  rt.mail.connect(managerId, child.minion.id);
  for (const contactId of contactIds) rt.mail.connect(child.minion.id, contactId);
  for (const waitActor of waitActors) {
    if (waitActor.minion.status !== 'retired' && waitActor.minion.id !== child.minion.id) {
      rt.mail.connect(child.minion.id, waitActor.minion.id);
    }
  }
  options?.onCreated?.(child.minion.id, 0);
  const spawnData = rt.buildSpawnData(child, managerId, actorId, expanded, waitActors.map(t => t.minion.id));
  rt.emit({ type: 'minion.spawn', minionId: child.minion.id, model: expanded.model, data: spawnData });
  if (waitActors.length) {
    rt.armWaitFor(child, waitActors, expanded.waitMode, expanded.initialMessage ?? 'Begin the task described in your instructions.', actorId);
  } else if (expanded.start !== 'standby') {
    rt.enqueue(actorId, child.minion.id, expanded.initialMessage ?? 'Begin the task described in your instructions.');
  }
  if (options?.stepBack === true) parent.wakeYield = 'stepped_back';
  rt.changed();
  await rt.persistence;
  return rt.view(child);
}

export async function spawnMemberTeam(
  rt: RuntimeContext,
  actorRef: string,
  specs: MinionSpec[],
  options?: SpawnTeamOptions,
): Promise<Minion[]> {
  const caller = rt.authorize(actorRef, 'spawn_team');
  const actorId = caller.minion.id;
  if (rt.tokensExhausted) throw new Error('Token budget exhausted; no new minions can run');
  if (options?.gate !== undefined) rt.assertCanOwnGate(actorId, caller);
  if (!Array.isArray(specs) || !specs.length) throw new Error('members must be a nonempty array');
  if (options?.brief !== undefined && typeof options.brief !== 'string') throw new Error('brief must be a string');
  if (options?.linkPeers !== undefined && typeof options.linkPeers !== 'boolean') throw new Error('linkPeers must be a boolean');
  if (rt.limits.maxMinions > 0 && rt.actors.size + specs.length > rt.limits.maxMinions) {
    rt.emit({ type: 'budget.minions', minionId: actorId });
    throw new Error(`Minion budget exhausted (${rt.limits.maxMinions})`);
  }
  const sharedBrief = options?.brief?.trim() ? options.brief.trim() : undefined;
  const linkPeers = options?.linkPeers !== false;
  const expandedList = specs.map(spec => ({ ...spec, name: spec.name.trim(), capabilities: rt.registry.memberGrants(spec.capabilities) }));
  const batchNames = new Set<string>();
  for (const item of expandedList) {
    rt.validateSpec(item);
    rt.assertUniqueLiveName(item.name);
    rt.registry.assertDelegable(caller.minion.capabilities, item.capabilities);
    if (item.start !== undefined && item.start !== 'now' && item.start !== 'standby') {
      throw new Error(`Invalid start mode "${String(item.start)}"; expected "now" or "standby"`);
    }
    const waitRefs = item.waitFor ?? [];
    if (!Array.isArray(waitRefs) || waitRefs.some(ref => typeof ref !== 'string' || !ref.trim())) {
      throw new Error('waitFor must be an array of nonempty strings');
    }
    if (item.start === 'standby' && !waitRefs.length && item.initialMessage !== undefined) {
      throw new Error('initialMessage cannot be combined with start:"standby" without waitFor');
    }
    if (batchNames.has(item.name)) throw new Error(`Duplicate minion name in team: "${item.name}"`);
    batchNames.add(item.name);
  }
  // Validate external references & manager/waitFor acyclicity before mutating runtime state.
  const batchManagerByName = new Map<string, string | undefined>();
  const batchWaitsByName: WaitGraph = new Map();
  for (const item of expandedList) {
    if (item.manager !== undefined) {
      if (item.manager === item.name) throw new Error(`Minion "${item.name}" cannot manage itself`);
      if (batchNames.has(item.manager)) {
        batchManagerByName.set(item.name, item.manager);
      } else {
        rt.managed(actorId, item.manager);
      }
    }
    for (const contact of item.contacts ?? []) {
      if (contact === USER_CONTACT_ID) rt.resolveContactEndpoint(actorId, contact);
      else if (!batchNames.has(contact)) rt.liveActor(contact);
    }
    for (const ref of item.waitFor ?? []) {
      if (ref === item.name) throw new Error(`Minion "${item.name}" cannot waitFor itself`);
      if (!batchNames.has(ref)) rt.liveActor(ref);
    }
    // Existing members cannot depend on this uncreated batch and are independent exits.
    if (item.waitFor?.length) batchWaitsByName.set(item.name, { deps: item.waitFor, mode: item.waitMode });
  }
  for (const name of batchNames) {
    const seen = new Set<string>([name]);
    let cur = batchManagerByName.get(name);
    while (cur) {
      if (seen.has(cur)) throw new Error(`Cyclic manager relationship involving "${cur}"`);
      seen.add(cur);
      cur = batchManagerByName.get(cur);
    }
  }
  assertResolvable(batchWaitsByName);

  if (options?.gate !== undefined) rt.applyGate(actorId, options.gate);

  // Phase 1: Create all actors and map batch names -> concrete IDs.
  const created: Array<{ actor: Actor; spec: MinionSpec }> = [];
  const byName = new Map<string, Actor>();
  for (const item of expandedList) {
    const actor = rt.createActor({
      ...childSpec(item, sharedBrief),
      ...(item.start === 'standby' && !item.waitFor?.length ? { standby: true } : {}),
    }, actorId);
    created.push({ actor, spec: item });
    byName.set(item.name, actor);
  }
  const resolveRef = (ref: string, requireLive: boolean): Actor => {
    const inBatch = byName.get(ref);
    if (inBatch) return inBatch;
    return requireLive ? rt.liveActor(ref) : rt.actor(ref);
  };

  // Phase 2: Assign final managers (parentId), wire crew mesh + explicit + waitFor links, and pre-mark waitFor statuses
  // so arbitrary forward or chained waitFor references resolve cleanly regardless of array order.
  if (linkPeers && created.length > 1) {
    for (let i = 0; i < created.length; i++) {
      for (let j = i + 1; j < created.length; j++) {
        rt.mail.connect(created[i]!.actor.minion.id, created[j]!.actor.minion.id);
      }
    }
  }
  const resolvedManagers = new Map<string, string>();
  const resolvedWaits = new Map<string, Actor[]>();
  for (const { actor, spec } of created) {
    const managerId = spec.manager !== undefined ? resolveRef(spec.manager, true).minion.id : actorId;
    actor.minion.parentId = managerId;
    resolvedManagers.set(actor.minion.id, managerId);
    rt.mail.connect(managerId, actor.minion.id);
    for (const contact of spec.contacts ?? []) {
      if (contact === USER_CONTACT_ID) {
        rt.mail.connect(actor.minion.id, USER_CONTACT_ID);
        continue;
      }
      const peer = resolveRef(contact, true);
      if (peer.minion.id !== actor.minion.id) rt.mail.connect(actor.minion.id, peer.minion.id);
    }
    const waitActors: Actor[] = [];
    const seenWait = new Set<string>();
    for (const ref of spec.waitFor ?? []) {
      const target = resolveRef(ref, false);
      if (target.minion.id === actor.minion.id || seenWait.has(target.minion.id)) continue;
      seenWait.add(target.minion.id);
      waitActors.push(target);
      if (target.minion.status !== 'retired') {
        rt.mail.connect(actor.minion.id, target.minion.id);
      }
    }
    resolvedWaits.set(actor.minion.id, waitActors);
    if (waitActors.length) actor.minion.status = 'waiting';
    else if (spec.start !== 'standby') actor.minion.status = 'queued';
  }

  // Register all prepared state before enqueueing: a wake may begin before spawnTeam's persistence settles.
  created.forEach(({ actor }, index) => options?.onCreated?.(actor.minion.id, index));
  // Phase 3: Emit spawn events and activate immediate & waitFor members.
  for (const { actor, spec } of created) {
    const managerId = resolvedManagers.get(actor.minion.id)!;
    const waitActors = resolvedWaits.get(actor.minion.id)!;
    const spawnData = rt.buildSpawnData(actor, managerId, actorId, spec, waitActors.map(t => t.minion.id));
    rt.emit({ type: 'minion.spawn', minionId: actor.minion.id, model: spec.model, data: spawnData });
  }
  for (const { actor, spec } of created) {
    const waitActors = resolvedWaits.get(actor.minion.id)!;
    if (waitActors.length) {
      actor.minion.status = 'idle';
      rt.armWaitFor(actor, waitActors, spec.waitMode, spec.initialMessage ?? 'Begin the task described in your instructions.', actorId);
    } else if (spec.start !== 'standby') {
      rt.enqueue(actorId, actor.minion.id, spec.initialMessage ?? 'Begin the task described in your instructions.');
    }
  }
  if (options?.stepBack === true) caller.wakeYield = 'stepped_back';
  rt.changed();
  await rt.persistence;
  return created.map(({ actor }) => rt.view(actor));
}

export async function configureMember(
  rt: RuntimeContext,
  actorRef: string,
  targetId: string,
  patch: Partial<MinionSpec>,
  options?: { gate?: AcceptanceGate | null },
): Promise<Minion> {
  const actor = rt.authorize(actorRef, 'configure');
  const actorId = actor.minion.id;
  if (options?.gate !== undefined) rt.assertCanOwnGate(actorId, actor);
  const target = rt.managed(actorId, targetId);
  const resolvedId = target.minion.id;
  const expandedPatch: Partial<MinionSpec> = {
    ...patch,
    ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
    ...(patch.capabilities !== undefined ? { capabilities: rt.registry.memberGrants(patch.capabilities) } : {}),
  };
  if (expandedPatch.capabilities) rt.registry.assertDelegable(actor.minion.capabilities, expandedPatch.capabilities, target.minion.capabilities);
  if (expandedPatch.waitFor !== undefined) {
    if (!Array.isArray(expandedPatch.waitFor) || expandedPatch.waitFor.some(ref => typeof ref !== 'string' || !ref.trim())) {
      throw new Error('waitFor must be an array of nonempty strings');
    }
  }
  const spec = { ...target.minion, ...expandedPatch };
  rt.validateSpec(spec);
  if (expandedPatch.name !== undefined) {
    rt.assertUniqueLiveName(expandedPatch.name, resolvedId);
  }
  let waitActors: Actor[] | undefined;
  if (expandedPatch.waitFor !== undefined) {
    const clearingUnusedWait = expandedPatch.waitFor.length === 0 && !target.waitingFor?.size && !target.suspendedWait;
    if (!clearingUnusedWait) {
      if (target.minion.status === 'running') {
        throw new Error(`Cannot set waitFor on running minion ${resolvedId}; wait for it to finish or retire it`);
      }
      waitActors = [];
      const seenWait = new Set<string>();
      for (const ref of expandedPatch.waitFor) {
        const peer = rt.liveActor(ref);
        if (peer.minion.id === resolvedId) throw new Error(`Minion "${target.minion.name}" cannot waitFor itself`);
        if (seenWait.has(peer.minion.id)) continue;
        seenWait.add(peer.minion.id);
        waitActors.push(peer);
      }
      rt.checkWaitEdges(target, waitActors.map(peer => peer.minion.id), expandedPatch.waitMode);
    }
  } else if (expandedPatch.waitMode !== undefined) {
    if (!target.waitingFor?.size) throw new Error('Changing waitMode requires an active wait or a new waitFor');
    rt.checkWaitEdges(target, [...target.waitingFor], expandedPatch.waitMode);
  }
  let contactIds: string[] | undefined;
  if (expandedPatch.contacts) {
    const contacts = new Set<string>();
    const parent = target.minion.parentId;
    if (parent && rt.actors.get(parent)?.minion.status !== 'retired') contacts.add(parent);
    for (const id of waitActors?.map(peer => peer.minion.id) ?? target.waitingFor ?? []) {
      if (rt.actors.get(id)?.minion.status !== 'retired') contacts.add(id);
    }
    for (const ref of expandedPatch.contacts) {
      // Keeping a target's user link is not a new delegation by its manager.
      if (ref === USER_CONTACT_ID && rt.mail.connected(resolvedId, ref)) contacts.add(ref);
      else contacts.add(rt.resolveContactEndpoint(actorId, ref));
    }
    // Links are symmetric: the opposite endpoint may still require this connection.
    for (const id of rt.mail.contacts(resolvedId)) {
      if (id === USER_CONTACT_ID) continue;
      const peer = rt.actors.get(id)!;
      if (peer.minion.parentId === resolvedId || peer.waitingFor?.has(resolvedId)) contacts.add(id);
    }
    contacts.delete(resolvedId);
    contactIds = [...contacts];
  }
  if (options?.gate !== undefined) rt.applyGate(actorId, options.gate);
  // Only declared specification fields may change; never spread untrusted ID/status/history.
  for (const key of ['name', 'instructions', 'model', 'capabilities', 'initialMessage', 'metadata'] as const) {
    if (expandedPatch[key] !== undefined) Object.assign(target.minion, { [key]: structuredClone(expandedPatch[key]) });
  }
  if (expandedPatch.brief !== undefined) {
    if (expandedPatch.brief.trim()) target.minion.brief = expandedPatch.brief.trim();
    else delete target.minion.brief;
  }
  if (expandedPatch.writablePaths !== undefined) {
    if (expandedPatch.writablePaths.length) target.minion.writablePaths = structuredClone(expandedPatch.writablePaths);
    else delete target.minion.writablePaths;
  }
  if (contactIds) rt.mail.replaceContacts(resolvedId, contactIds);
  else if (waitActors) {
    for (const peer of waitActors) {
      if (peer.minion.status !== 'retired') rt.mail.connect(resolvedId, peer.minion.id);
    }
  }
  if (waitActors) {
    if (waitActors.length) {
      const prompt = expandedPatch.initialMessage ?? (rt.mail.pending(resolvedId) === 0 ? 'Continue with your updated instructions.' : undefined);
      rt.armWaitFor(target, waitActors, expandedPatch.waitMode, prompt, actorId);
    } else {
      clearWait(target);
      if (target.minion.status === 'waiting') {
        target.minion.status = rt.mail.pending(resolvedId) > 0 ? 'queued' : 'idle';
        if (target.minion.status === 'queued') rt.wakeup?.();
      }
    }
  } else if (expandedPatch.waitMode !== undefined && target.waitingFor?.size) {
    target.waitMode = expandedPatch.waitMode === 'any' ? 'any' : undefined;
    // Only a sleep receipt from this cohort counts, not initial idle or queued messages.
    if (target.waitMode === 'any' && hasCompletedWake(target)) rt.settleWaiter(target);
    else rt.emitWait(target, [...target.waitingFor]);
  }
  const configureContacts = rt.mail.contacts(resolvedId);
  rt.emit({
    type: 'minion.configure',
    minionId: resolvedId,
    data: {
      actorId,
      fields: Object.keys(patch),
      ...(expandedPatch.name !== undefined ? { name: target.minion.name } : {}),
      ...(expandedPatch.model !== undefined ? { model: target.minion.model } : {}),
      ...(expandedPatch.brief !== undefined ? { briefPreview: target.minion.brief?.slice(0, 300) ?? '' } : {}),
      ...(expandedPatch.instructions !== undefined ? { instructionsPreview: target.minion.instructions.slice(0, 500) } : {}),
      ...(expandedPatch.capabilities !== undefined ? {
        capabilities: target.minion.capabilities.map(g => ({
          name: g.name,
          delegable: g.delegable,
          ...(g.deferred ? { deferred: true } : {}),
        })),
      } : {}),
      ...(expandedPatch.writablePaths !== undefined ? { writablePaths: target.minion.writablePaths ? [...target.minion.writablePaths] : [] } : {}),
      ...(contactIds || waitActors ? { contacts: configureContacts } : {}),
      ...(waitActors !== undefined ? {
        waitFor: target.waitingFor ? [...target.waitingFor] : [],
        ...(target.waitMode === 'any' ? { waitMode: 'any' } : {}),
      } : (expandedPatch.waitMode !== undefined ? { waitMode: expandedPatch.waitMode } : {})),
    },
  });
  rt.changed();
  await rt.persistence;
  return rt.view(target);
}

export async function retireMember(
  rt: RuntimeContext,
  actorRef: string,
  targetId: string,
  options?: { recursive?: boolean },
): Promise<RetireResult> {
  const actorId = rt.authorize(actorRef, 'retire').minion.id;
  const target = rt.managed(actorId, targetId);
  const targets: Actor[] = [target];
  if (options?.recursive === true) {
    const queue = [target.minion.id];
    const seen = new Set<string>(queue);
    while (queue.length) {
      const parentId = queue.shift()!;
      for (const candidate of rt.actors.values()) {
        if (candidate.minion.parentId === parentId && !seen.has(candidate.minion.id)) {
          seen.add(candidate.minion.id);
          if (candidate.minion.status !== 'retired') targets.push(candidate);
          queue.push(candidate.minion.id);
        }
      }
    }
  }
  // Pre-mark all retiring members so concurrent aborts/settlements do not route back into the retiring subtree.
  for (const item of targets) {
    item.minion.status = 'retired';
    item.suspended = false;
    clearWait(item);
    item.revision++;
  }
  // Queued and in-progress work is returned to the retiring manager (and recorded) instead of vanishing.
  const undelivered: Message[] = [];
  const inProgress: Message[] = [];
  const retiredIds: string[] = [];
  for (const item of targets) {
    const resolvedId = item.minion.id;
    retiredIds.push(resolvedId);
    const itemUndelivered = rt.mail.drain(resolvedId);
    const itemInProgress = structuredClone(item.claimed ?? []);
    for (const message of itemInProgress) rt.deadLetter(message, `recipient ${resolvedId} retired mid-wake`);
    for (const message of itemUndelivered) rt.deadLetter(message, `recipient ${resolvedId} retired`);
    inProgress.push(...itemInProgress);
    undelivered.push(...itemUndelivered);
    item.controller?.abort('retired');
    item.compactController?.abort('retired');
    rt.mail.remove(resolvedId);
    rt.notifyWaiters(resolvedId, 'retired');
    rt.emit({
      type: 'minion.retire',
      minionId: resolvedId,
      data: {
        actorId,
        undelivered: itemUndelivered.length,
        inProgress: itemInProgress.length,
        ...(resolvedId !== target.minion.id ? { recursiveFrom: target.minion.id } : {}),
      },
    });
    if (resolvedId === rt.root) rt.stop('root retired');
  }
  rt.changed();
  await rt.persistence;
  return { undelivered, inProgress, retiredIds };
}

export function connectMembers(rt: RuntimeContext, actorRef: string, leftId: string, rightId: string): void {
  const actorId = rt.authorize(actorRef, 'connect').minion.id;
  if (leftId === USER_CONTACT_ID || rightId === USER_CONTACT_ID) {
    if (leftId === rightId) throw new Error('Cannot connect "user" to itself');
    const otherRef = leftId === USER_CONTACT_ID ? rightId : leftId;
    rt.resolveContactEndpoint(actorId, USER_CONTACT_ID);
    const target = rt.managed(actorId, otherRef).minion.id;
    rt.mail.connect(target, USER_CONTACT_ID);
    rt.emit({ type: 'mailbox.connect', minionId: actorId, data: { leftId: target, rightId: USER_CONTACT_ID } });
    rt.changed();
    return;
  }
  const left = rt.liveActor(leftId).minion.id;
  const right = rt.liveActor(rightId).minion.id;
  if (!rt.isManaged(actorId, left) && !rt.isManaged(actorId, right)) {
    throw new Error('Actor must manage at least one connection endpoint');
  }
  rt.mail.connect(left, right);
  rt.emit({ type: 'mailbox.connect', minionId: actorId, data: { leftId: left, rightId: right } });
  rt.changed();
}

export function activateMemberCapabilities(
  rt: RuntimeContext,
  actorRef: string,
  selector: { bundle?: string; names?: string[] },
): { activated: Array<{ name: string; description: string }> } {
  const actor = rt.authorize(actorRef, 'activate_tools');
  const actorId = actor.minion.id;
  const nameSet = selector.names ? new Set(selector.names.map(n => rt.registry.resolveName(n))) : undefined;
  const activated: Array<{ name: string; description: string }> = [];
  for (const grant of actor.minion.capabilities) {
    const canonical = rt.registry.resolveName(grant.name);
    const matchBundle = selector.bundle !== undefined && rt.registry.bundleOf(canonical) === selector.bundle;
    const matchName = nameSet?.has(canonical) ?? false;
    if (!matchBundle && !matchName) continue;
    if (grant.deferred) {
      delete grant.deferred;
      const cap = rt.registry.require(actor.minion.capabilities, grant.name);
      activated.push({ name: cap.name, description: cap.description });
    }
  }
  if (!activated.length) {
    const targetDesc = selector.bundle ? `bundle "${selector.bundle}"` : `names [${(selector.names ?? []).join(', ')}]`;
    throw new Error(`No deferred capabilities matched ${targetDesc} (either not held or already active)`);
  }
  rt.emit({ type: 'capability.activated', minionId: actorId, data: { activated: activated.map(a => a.name) } });
  rt.changed();
  return { activated };
}
