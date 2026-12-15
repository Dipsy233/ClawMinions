import { CapabilityRegistry } from '../capability/index.js';
import { Mailboxes } from '../mailbox/index.js';
import type {
  AcceptanceGate, ChatMessage, JsonObject, Message, Minion, MinionSpec, RetireResult, RuntimeEvent, RuntimeLimits,
  RuntimeOptions, RuntimePort, RuntimeResult, SpawnOptions, SpawnTeamOptions, Usage, WaitMode,
} from '../types/index.js';

const ORG_CAP_NAMES = new Set([
  'members', 'spawn', 'spawn_team', 'configure', 'retire', 'connect', 'send', 'wait',
  'snapshot', 'diff', 'restore', 'notify_user',
]);
const isOrgCap = (name: string): boolean => ORG_CAP_NAMES.has(name) || name.startsWith('org.');

export const USER_CONTACT_ID = 'user';

/**
 * suspended: the last wake failed; the minion sleeps until it receives a new message.
 * claimed: messages taken by the running wake (returned as in-progress work if it is retired).
 */
type Actor = {
  minion: Minion;
  revision: number;
  controller?: AbortController;
  suspended?: boolean;
  claimed?: Message[];
  wakeYield?: string;
  waitingFor?: Set<string>;
  waitTargets?: string[];
  waitReported?: Set<string>;
  waitMode?: WaitMode;
  lastReply?: string;
  lastSentSummary?: string;
  lastYieldReason?: string;
  /** Per-consumer receipts for the latest plain reply. Undefined means no replayable reply. */
  replyRecipients?: Set<string>;
  sentInWake?: Set<string>;
  /** Frozen acceptanceGate snapshot at history start (null = no gate in messages[0]) to keep KV cache intact across wakes. */
  systemGate?: AcceptanceGate | null;
};
const zeroUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
const defaults: Omit<Required<RuntimeLimits>, 'warnTokens'> = {
  maxMinions: 0, maxConcurrent: 4, maxTurns: 0, maxTokens: 0, maxDeadlockWakeups: 1,
};
const ACTIVE_WAIT_STATUSES = new Set(['running', 'queued', 'waiting']);
/** Hand-backs of the same message after failed wakes before it becomes a dead letter. */
const MAX_DELIVERY_ATTEMPTS = 3;
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
const clip = (text: string, size: number): string => text.length > size ? `${text.slice(0, size)}…` : text;

function clearWait(actor: Actor): void {
  actor.waitingFor = undefined;
  actor.waitTargets = undefined;
  actor.waitReported = undefined;
  actor.waitMode = undefined;
}

type WaitGraph = Map<string, { deps: string[]; mode?: WaitMode }>;

/** Propagate reachable exits once per edge. An any-wait needs one exit; all needs every exit. */
function assertResolvable(waits: WaitGraph): void {
  const dependents = new Map<string, string[]>();
  const remaining = new Map<string, number>();
  const ready: string[] = [];
  for (const [id, { deps, mode }] of waits) {
    let needed = mode === 'any' ? 1 : deps.length;
    for (const dep of deps) {
      if (!waits.has(dep)) {
        needed--;
        continue;
      }
      const peers = dependents.get(dep);
      if (peers) peers.push(id);
      else dependents.set(dep, [id]);
    }
    if (needed > 0) remaining.set(id, needed);
    else ready.push(id);
  }
  for (const id of ready) {
    for (const peer of dependents.get(id) ?? []) {
      const needed = remaining.get(peer);
      if (needed === undefined) continue;
      if (needed > 1) remaining.set(peer, needed - 1);
      else {
        remaining.delete(peer);
        ready.push(peer);
      }
    }
  }
  if (remaining.size) throw new Error(`Cyclic waitFor relationship involving "${remaining.keys().next().value}"`);
}

/** Thin event-driven scheduler. All effects are supplied through replaceable ports. */
export class Runtime implements RuntimePort {
  private readonly registry: CapabilityRegistry;
  private readonly mail = new Mailboxes();
  private readonly actors = new Map<string, Actor>();
  private readonly active = new Map<string, Promise<void>>();
  private readonly limits: Required<RuntimeLimits>;
  private validModels?: Set<string>;
  private modelHints?: Record<string, string>;
  private availableSkills?: Array<{ name: string; description: string }>;
  private readonly usage = zeroUsage();
  private readonly actorUsage = new Map<string, Usage>();
  private readonly deliveryAttempts = new Map<string, number>();
  private readonly deadLetters: Array<{ message: Message; reason: string }> = [];
  /** Last touched-file digest attached to a sender->recipient org.send, avoiding duplicate tags. */
  private readonly lastTouchedDigest = new Map<string, string>();
  /** Historical file ownership restored from earlier multi-turn snapshots. */
  private readonly priorTouched = new Map<string, Set<string>>();
  /** Minions whose wake was cut by a user-question pause; nudged on resume. */
  private readonly interrupted = new Set<string>();
  private root = '';
  private nextId = 0;
  private nextMessage = 0;
  private turns = 0;
  private deadlockWakeups = 0;
  private lastRequestTokens = 0;
  private tokensExhausted = false;
  private tokenWarned = false;
  private phase: 'running' | 'waiting' | 'completed' | 'stopped' = 'running';
  private goal?: string;
  private output?: string;
  private question?: string;
  private askingActor?: string;
  private readonly askingActors: string[] = [];
  private reason?: string;
  private readonly gatesByOwner = new Map<string, AcceptanceGate>();
  private userMessages: Array<{ id: string; from: string; content: string; timestamp: string }> = [];
  private lastUserResponder?: string;
  private driving?: Promise<RuntimeResult>;
  private wakeup?: () => void;
  private persistence: Promise<void> = Promise.resolve();
  private persistDirty = false;
  private persistScheduled = false;

  constructor(private readonly options: RuntimeOptions) {
    this.mail.add(USER_CONTACT_ID);
    this.registry = new CapabilityRegistry(options.capabilities);
    if (options.validModels?.length) this.validModels = new Set(options.validModels);
    if (options.modelHints && Object.keys(options.modelHints).length) this.modelHints = { ...options.modelHints };
    if (options.availableSkills?.length) this.availableSkills = options.availableSkills.map(s => ({ ...s }));
    const supplied = Object.fromEntries(Object.entries(options.limits ?? {}).filter(([, value]) => value !== undefined));
    const merged = { ...defaults, ...supplied } as Omit<Required<RuntimeLimits>, 'warnTokens'> & { warnTokens?: number };
    const defaultWarn = merged.maxTokens > 0 ? Math.floor(merged.maxTokens * 0.8) : 0;
    this.limits = { ...merged, warnTokens: merged.warnTokens ?? defaultWarn };
    for (const [key, value] of Object.entries(this.limits)) {
      const minimum = key === 'maxConcurrent' ? 1 : 0;
      if (!Number.isFinite(value) || !Number.isInteger(value) || value < minimum) {
        throw new Error(`Invalid runtime limit ${key}: ${value}`);
      }
    }
  }

  get rootId(): string { return this.root; }
  getLimits(): Readonly<Required<RuntimeLimits>> { return { ...this.limits }; }

  /** Update active model aliases, routing hints, skill catalog, or budget limits between interactive turns. */
  updateConfig(patch: {
    defaultModel?: string;
    validModels?: string[];
    modelHints?: Record<string, string>;
    availableSkills?: Array<{ name: string; description: string }>;
    limits?: Partial<RuntimeLimits>;
  }): void {
    if (patch.validModels !== undefined) {
      this.validModels = patch.validModels.length ? new Set(patch.validModels) : undefined;
    }
    if (patch.modelHints !== undefined) {
      this.modelHints = Object.keys(patch.modelHints).length ? { ...patch.modelHints } : undefined;
    }
    if (patch.availableSkills !== undefined) {
      this.availableSkills = patch.availableSkills.length ? patch.availableSkills.map(s => ({ ...s })) : undefined;
    }
    if (patch.defaultModel) {
      for (const actor of this.actors.values()) {
        if (actor.minion.status === 'retired') continue;
        if (actor.minion.id === this.root || (this.validModels && !this.validModels.has(actor.minion.model))) {
          actor.minion.model = patch.defaultModel;
        }
      }
    }
    if (patch.limits) {
      const nextMaxTokens = patch.limits.maxTokens ?? this.limits.maxTokens;
      const nextWarnTokens = patch.limits.warnTokens !== undefined
        ? patch.limits.warnTokens
        : patch.limits.maxTokens !== undefined
          ? (nextMaxTokens > 0 ? Math.floor(nextMaxTokens * 0.8) : 0)
          : this.limits.warnTokens;
      const candidate: Required<RuntimeLimits> = {
        maxMinions: patch.limits.maxMinions ?? this.limits.maxMinions,
        maxConcurrent: patch.limits.maxConcurrent ?? this.limits.maxConcurrent,
        maxTurns: patch.limits.maxTurns ?? this.limits.maxTurns,
        maxTokens: nextMaxTokens,
        warnTokens: nextWarnTokens,
        maxDeadlockWakeups: patch.limits.maxDeadlockWakeups ?? this.limits.maxDeadlockWakeups,
      };
      for (const [key, value] of Object.entries(candidate)) {
        const minimum = key === 'maxConcurrent' ? 1 : 0;
        if (!Number.isFinite(value) || !Number.isInteger(value) || value < minimum) {
          throw new Error(`Invalid runtime limit ${key}: ${value}`);
        }
      }
      Object.assign(this.limits, candidate);
      const used = this.budgetTokens();
      this.tokensExhausted = this.limits.maxTokens > 0 && used >= this.limits.maxTokens;
      this.tokenWarned = this.limits.warnTokens > 0 && used >= this.limits.warnTokens;
    }
  }
  list(): Minion[] { return [...this.actors.values()].map(actor => this.view(actor)); }
  get(id: string): Minion { return this.view(this.actor(id)); }

  async start(spec: MinionSpec): Promise<Minion> {
    if (this.root) throw new Error('Runtime has already started');
    this.assertRunning();
    const expanded = { ...spec, capabilities: this.registry.expandGrants(spec.capabilities) };
    this.validateSpec(expanded);
    if (expanded.contacts?.length) throw new Error('Initial minion cannot have unknown contacts');
    const actor = this.create(expanded);
    this.root = actor.minion.id;
    this.mail.connect(this.root, USER_CONTACT_ID);
    const goalText = expanded.initialMessage ?? 'Begin the task described in your instructions.';
    this.goal = goalText;
    this.emit({
      type: 'runtime.start',
      minionId: this.root,
      data: {
        goal: goalText,
        limits: { ...this.limits },
      },
    });
    this.emit({
      type: 'minion.spawn',
      minionId: this.root,
      model: actor.minion.model,
      data: this.buildSpawnData(actor, null, undefined, { ...expanded, initialMessage: goalText }, []),
    });
    this.enqueue('user', this.root, goalText);
    this.changed();
    await this.persistence;
    return this.view(actor);
  }

  async spawn(actorId: string, spec: MinionSpec, options?: SpawnOptions): Promise<Minion> {
    const parent = this.authorize(actorId, 'spawn');
    if (this.tokensExhausted) throw new Error('Token budget exhausted; no new minions can run');
    if (options?.gate !== undefined) this.assertCanOwnGate(actorId, parent);
    const expanded = { ...spec, capabilities: this.registry.expandGrants(spec.capabilities) };
    this.validateSpec(expanded);
    this.registry.assertDelegable(parent.minion.capabilities, expanded.capabilities);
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
    const managerId = expanded.manager !== undefined ? this.managed(actorId, expanded.manager).minion.id : actorId;
    if (this.limits.maxMinions > 0 && this.actors.size >= this.limits.maxMinions) {
      this.emit({ type: 'budget.minions', minionId: actorId });
      throw new Error(`Minion budget exhausted (${this.limits.maxMinions})`);
    }
    const contactIds = [...new Set((expanded.contacts ?? []).map(contact => this.resolveContactEndpoint(actorId, contact)))];
    const waitActors: Actor[] = [];
    const seenWait = new Set<string>();
    for (const ref of waitRefs) {
      const target = this.actor(ref);
      if (seenWait.has(target.minion.id)) continue;
      seenWait.add(target.minion.id);
      waitActors.push(target);
    }
    if (options?.gate !== undefined) this.applyGate(actorId, options.gate);
    const { manager: _manager, start: _start, waitFor: _waitFor, waitMode: _waitMode, ...storedSpec } = expanded;
    if (storedSpec.writablePaths && !storedSpec.writablePaths.length) delete storedSpec.writablePaths;
    if (storedSpec.brief !== undefined && !storedSpec.brief.trim()) delete storedSpec.brief;
    const child = this.create({ ...storedSpec, ...(expanded.contacts ? { contacts: contactIds } : {}) }, managerId);
    this.mail.connect(managerId, child.minion.id);
    for (const contactId of contactIds) this.mail.connect(child.minion.id, contactId);
    for (const waitActor of waitActors) {
      if (waitActor.minion.status !== 'retired' && waitActor.minion.id !== child.minion.id) {
        this.mail.connect(child.minion.id, waitActor.minion.id);
      }
    }
    options?.onCreated?.(child.minion.id, 0);
    const spawnData = this.buildSpawnData(child, managerId, actorId, expanded, waitActors.map(t => t.minion.id));
    this.emit({ type: 'minion.spawn', minionId: child.minion.id, model: expanded.model, data: spawnData });
    if (waitActors.length) {
      this.armWaitFor(child, waitActors, expanded.waitMode, expanded.initialMessage ?? 'Begin the task described in your instructions.', actorId);
    } else if (expanded.start !== 'standby') {
      this.enqueue(actorId, child.minion.id, expanded.initialMessage ?? 'Begin the task described in your instructions.');
    }
    if (options?.stepBack === true) parent.wakeYield = 'stepped_back';
    this.changed();
    await this.persistence;
    return this.view(child);
  }

  async spawnTeam(actorId: string, specs: MinionSpec[], options?: SpawnTeamOptions): Promise<Minion[]> {
    const caller = this.authorize(actorId, 'spawn_team');
    if (this.tokensExhausted) throw new Error('Token budget exhausted; no new minions can run');
    if (options?.gate !== undefined) this.assertCanOwnGate(actorId, caller);
    if (!Array.isArray(specs) || !specs.length) throw new Error('members must be a nonempty array');
    if (options?.brief !== undefined && typeof options.brief !== 'string') throw new Error('brief must be a string');
    if (options?.linkPeers !== undefined && typeof options.linkPeers !== 'boolean') throw new Error('linkPeers must be a boolean');
    if (this.limits.maxMinions > 0 && this.actors.size + specs.length > this.limits.maxMinions) {
      this.emit({ type: 'budget.minions', minionId: actorId });
      throw new Error(`Minion budget exhausted (${this.limits.maxMinions})`);
    }
    const sharedBrief = options?.brief?.trim() ? options.brief.trim() : undefined;
    const linkPeers = options?.linkPeers !== false;
    const expandedList = specs.map(spec => ({ ...spec, capabilities: this.registry.expandGrants(spec.capabilities) }));
    const batchNames = new Set<string>();
    for (const item of expandedList) {
      this.validateSpec(item);
      this.registry.assertDelegable(caller.minion.capabilities, item.capabilities);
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
          this.managed(actorId, item.manager);
        }
      }
      for (const contact of item.contacts ?? []) {
        if (contact === USER_CONTACT_ID) this.resolveContactEndpoint(actorId, contact);
        else if (!batchNames.has(contact)) this.liveActor(contact);
      }
      for (const ref of item.waitFor ?? []) {
        if (ref === item.name) throw new Error(`Minion "${item.name}" cannot waitFor itself`);
        if (!batchNames.has(ref)) this.actor(ref);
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

    if (options?.gate !== undefined) this.applyGate(actorId, options.gate);

    // Phase 1: Create all actors and map batch names -> concrete IDs.
    const created: Array<{ actor: Actor; spec: MinionSpec }> = [];
    const byName = new Map<string, Actor>();
    for (const item of expandedList) {
      const { manager: _m, start: _s, waitFor: _w, waitMode: _wm, contacts: _c, ...storedSpec } = item;
      if (storedSpec.writablePaths && !storedSpec.writablePaths.length) delete storedSpec.writablePaths;
      const memberBrief = storedSpec.brief?.trim() ? storedSpec.brief.trim() : undefined;
      const mergedBrief = sharedBrief && memberBrief && sharedBrief !== memberBrief
        ? `${sharedBrief}\n\n${memberBrief}`
        : (memberBrief ?? sharedBrief);
      if (mergedBrief) storedSpec.brief = mergedBrief;
      else delete storedSpec.brief;
      const actor = this.create(storedSpec, actorId);
      created.push({ actor, spec: item });
      byName.set(item.name, actor);
    }
    const resolveRef = (ref: string, requireLive: boolean): Actor => {
      const inBatch = byName.get(ref);
      if (inBatch) return inBatch;
      return requireLive ? this.liveActor(ref) : this.actor(ref);
    };

    // Phase 2: Assign final managers (parentId), wire crew mesh + explicit + waitFor links, and pre-mark waitFor statuses
    // so arbitrary forward or chained waitFor references resolve cleanly regardless of array order.
    if (linkPeers && created.length > 1) {
      for (let i = 0; i < created.length; i++) {
        for (let j = i + 1; j < created.length; j++) {
          this.mail.connect(created[i]!.actor.minion.id, created[j]!.actor.minion.id);
        }
      }
    }
    const resolvedManagers = new Map<string, string>();
    const resolvedWaits = new Map<string, Actor[]>();
    for (const { actor, spec } of created) {
      const managerId = spec.manager !== undefined ? resolveRef(spec.manager, true).minion.id : actorId;
      actor.minion.parentId = managerId;
      resolvedManagers.set(actor.minion.id, managerId);
      this.mail.connect(managerId, actor.minion.id);
      for (const contact of spec.contacts ?? []) {
        if (contact === USER_CONTACT_ID) {
          this.mail.connect(actor.minion.id, USER_CONTACT_ID);
          continue;
        }
        const peer = resolveRef(contact, true);
        if (peer.minion.id !== actor.minion.id) this.mail.connect(actor.minion.id, peer.minion.id);
      }
      const waitActors: Actor[] = [];
      const seenWait = new Set<string>();
      for (const ref of spec.waitFor ?? []) {
        const target = resolveRef(ref, false);
        if (target.minion.id === actor.minion.id || seenWait.has(target.minion.id)) continue;
        seenWait.add(target.minion.id);
        waitActors.push(target);
        if (target.minion.status !== 'retired') {
          this.mail.connect(actor.minion.id, target.minion.id);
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
      const spawnData = this.buildSpawnData(actor, managerId, actorId, spec, waitActors.map(t => t.minion.id));
      this.emit({ type: 'minion.spawn', minionId: actor.minion.id, model: spec.model, data: spawnData });
    }
    for (const { actor, spec } of created) {
      const waitActors = resolvedWaits.get(actor.minion.id)!;
      if (waitActors.length) {
        actor.minion.status = 'idle';
        this.armWaitFor(actor, waitActors, spec.waitMode, spec.initialMessage ?? 'Begin the task described in your instructions.', actorId);
      } else if (spec.start !== 'standby') {
        this.enqueue(actorId, actor.minion.id, spec.initialMessage ?? 'Begin the task described in your instructions.');
      }
    }
    if (options?.stepBack === true) caller.wakeYield = 'stepped_back';
    this.changed();
    await this.persistence;
    return created.map(({ actor }) => this.view(actor));
  }

  async configure(actorId: string, targetId: string, patch: Partial<MinionSpec>, options?: { gate?: AcceptanceGate | null }): Promise<Minion> {
    const actor = this.authorize(actorId, 'configure');
    if (options?.gate !== undefined) this.assertCanOwnGate(actorId, actor);
    const target = this.managed(actorId, targetId);
    const resolvedId = target.minion.id;
    const expandedPatch: Partial<MinionSpec> = patch.capabilities
      ? { ...patch, capabilities: this.registry.expandGrants(patch.capabilities) }
      : patch;
    if (expandedPatch.capabilities) this.registry.assertDelegable(actor.minion.capabilities, expandedPatch.capabilities);
    if (expandedPatch.waitFor !== undefined) {
      if (!Array.isArray(expandedPatch.waitFor) || expandedPatch.waitFor.some(ref => typeof ref !== 'string' || !ref.trim())) {
        throw new Error('waitFor must be an array of nonempty strings');
      }
    }
    const spec = { ...target.minion, ...expandedPatch };
    this.validateSpec(spec);
    let waitActors: Actor[] | undefined;
    if (expandedPatch.waitFor !== undefined) {
      const clearingUnusedWait = expandedPatch.waitFor.length === 0 && !target.waitingFor?.size;
      if (!clearingUnusedWait) {
        if (target.minion.status === 'running') {
          throw new Error(`Cannot set waitFor on running minion ${resolvedId}; wait for it to finish or retire it`);
        }
        waitActors = [];
        const seenWait = new Set<string>();
        for (const ref of expandedPatch.waitFor) {
          const peer = this.actor(ref);
          if (peer.minion.id === resolvedId) throw new Error(`Minion "${target.minion.name}" cannot waitFor itself`);
          if (seenWait.has(peer.minion.id)) continue;
          seenWait.add(peer.minion.id);
          waitActors.push(peer);
        }
        this.checkWaitEdges(target, waitActors.map(peer => peer.minion.id), expandedPatch.waitMode);
      }
    } else if (expandedPatch.waitMode !== undefined) {
      if (!target.waitingFor?.size) throw new Error('Changing waitMode requires an active wait or a new waitFor');
      this.checkWaitEdges(target, [...target.waitingFor], expandedPatch.waitMode);
    }
    let contactIds: string[] | undefined;
    if (expandedPatch.contacts) {
      const contacts = new Set<string>();
      const parent = target.minion.parentId;
      if (parent && this.actors.get(parent)?.minion.status !== 'retired') contacts.add(parent);
      for (const id of waitActors?.map(peer => peer.minion.id) ?? target.waitingFor ?? []) {
        if (this.actors.get(id)?.minion.status !== 'retired') contacts.add(id);
      }
      for (const ref of expandedPatch.contacts) contacts.add(this.resolveContactEndpoint(actorId, ref));
      // Links are symmetric: the opposite endpoint may still require this connection.
      for (const id of this.mail.contacts(resolvedId)) {
        if (id === USER_CONTACT_ID) continue;
        const peer = this.actors.get(id)!;
        if (peer.minion.parentId === resolvedId || peer.waitingFor?.has(resolvedId)) contacts.add(id);
      }
      contacts.delete(resolvedId);
      contactIds = [...contacts];
    }
    if (options?.gate !== undefined) this.applyGate(actorId, options.gate);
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
    if (contactIds) this.mail.replaceContacts(resolvedId, contactIds);
    else if (waitActors) {
      for (const peer of waitActors) {
        if (peer.minion.status !== 'retired') this.mail.connect(resolvedId, peer.minion.id);
      }
    }
    if (waitActors) {
      if (waitActors.length) {
        const prompt = expandedPatch.initialMessage ?? (this.mail.pending(resolvedId) === 0 ? 'Continue with your updated instructions.' : undefined);
        this.armWaitFor(target, waitActors, expandedPatch.waitMode, prompt, actorId, true);
      } else {
        clearWait(target);
        if (target.minion.status === 'waiting') {
          target.minion.status = this.mail.pending(resolvedId) > 0 ? 'queued' : 'idle';
          if (target.minion.status === 'queued') this.wakeup?.();
        }
      }
    } else if (expandedPatch.waitMode !== undefined && target.waitingFor?.size) {
      target.waitMode = expandedPatch.waitMode === 'any' ? 'any' : undefined;
      // Preserve queued reports and the original cohort, including already settled peers.
      const pending = target.waitingFor!;
      if (target.waitMode === 'any' && target.waitTargets?.some(id => !pending.has(id))) this.settleWaiter(target);
      else this.emitWait(target, [...pending]);
    }
    this.emit({ type: 'minion.configure', minionId: resolvedId, data: { actorId, fields: Object.keys(patch) } });
    this.changed();
    await this.persistence;
    return this.view(target);
  }

  async retire(actorId: string, targetId: string, options?: { recursive?: boolean }): Promise<RetireResult> {
    this.authorize(actorId, 'retire');
    const target = this.managed(actorId, targetId);
    const targets: Actor[] = [target];
    if (options?.recursive === true) {
      const queue = [target.minion.id];
      const seen = new Set<string>(queue);
      while (queue.length) {
        const parentId = queue.shift()!;
        for (const candidate of this.actors.values()) {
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
      const itemUndelivered = this.mail.drain(resolvedId);
      const itemInProgress = structuredClone(item.claimed ?? []);
      for (const message of itemInProgress) this.deadLetter(message, `recipient ${resolvedId} retired mid-wake`);
      for (const message of itemUndelivered) this.deadLetter(message, `recipient ${resolvedId} retired`);
      inProgress.push(...itemInProgress);
      undelivered.push(...itemUndelivered);
      item.controller?.abort('retired');
      this.mail.remove(resolvedId);
      this.notifyWaiters(resolvedId, 'retired');
      this.emit({
        type: 'minion.retire',
        minionId: resolvedId,
        data: {
          actorId,
          undelivered: itemUndelivered.length,
          inProgress: itemInProgress.length,
          ...(resolvedId !== target.minion.id ? { recursiveFrom: target.minion.id } : {}),
        },
      });
      if (resolvedId === this.root) this.stop('root retired');
    }
    this.changed();
    await this.persistence;
    return { undelivered, inProgress, retiredIds };
  }

  connect(actorId: string, leftId: string, rightId: string): void {
    this.authorize(actorId, 'connect');
    if (leftId === USER_CONTACT_ID || rightId === USER_CONTACT_ID) {
      if (leftId === rightId) throw new Error('Cannot connect "user" to itself');
      const otherRef = leftId === USER_CONTACT_ID ? rightId : leftId;
      this.resolveContactEndpoint(actorId, USER_CONTACT_ID);
      const target = this.managed(actorId, otherRef).minion.id;
      this.mail.connect(target, USER_CONTACT_ID);
      this.emit({ type: 'mailbox.connect', minionId: actorId, data: { leftId: target, rightId: USER_CONTACT_ID } });
      this.changed();
      return;
    }
    const left = this.liveActor(leftId).minion.id;
    const right = this.liveActor(rightId).minion.id;
    if (!this.isManaged(actorId, left) && !this.isManaged(actorId, right)) {
      throw new Error('Actor must manage at least one connection endpoint');
    }
    this.mail.connect(left, right);
    this.emit({ type: 'mailbox.connect', minionId: actorId, data: { leftId: left, rightId: right } });
    this.changed();
  }

  send(fromId: string, toId: string, content: string, metadata?: JsonObject, options?: { yield?: boolean }): void {
    const sender = this.authorize(fromId, 'send');
    if (toId === USER_CONTACT_ID) {
      if (!this.mail.connected(fromId, USER_CONTACT_ID)) {
        const contacts = this.formatContacts(fromId);
        throw new Error(`Minion ${fromId} is not connected to "${USER_CONTACT_ID}".${contacts}`);
      }
      if (typeof content !== 'string' || !content.trim()) {
        throw new Error('Message content must not be empty');
      }
      const messageId = `message-${this.nextMessage++}`;
      const timestamp = new Date().toISOString();
      this.userMessages.push({ id: messageId, from: fromId, content, timestamp });
      this.lastUserResponder = fromId;
      const touched = this.formatTouched(fromId);
      this.emit({
        type: 'mailbox.send',
        minionId: fromId,
        data: { to: USER_CONTACT_ID, messageId, content, ...(touched ? { touchedFiles: touched } : {}), ...(metadata ? { metadata } : {}) },
      });
      this.emit({
        type: 'user.message',
        minionId: fromId,
        data: { messageId, content },
      });
      if (options?.yield === true) {
        sender.lastSentSummary = clip(content, 2000);
        sender.wakeYield = 'sent_and_yielded';
      }
      this.changed();
      return;
    }
    const recipient = this.liveActor(toId);
    const resolvedTo = recipient.minion.id;
    if (!this.mail.connected(fromId, resolvedTo)) {
      const contacts = this.formatContacts(fromId);
      throw new Error(`Minions are not connected: ${fromId}, ${resolvedTo} (${recipient.minion.name}).${contacts}`);
    }
    const settledWaiter = Boolean(recipient.waitingFor?.has(fromId));
    (sender.sentInWake ??= new Set()).add(resolvedTo);
    const touched = this.formatTouched(fromId);
    let delivered = content;
    if (touched) {
      const pairKey = `${fromId}->${resolvedTo}`;
      if (this.lastTouchedDigest.get(pairKey) !== touched) {
        this.lastTouchedDigest.set(pairKey, touched);
        delivered = `${content}\n[Files touched by ${fromId}: ${touched}]`;
      }
    }
    this.enqueue(fromId, resolvedTo, delivered, metadata);
    // Auto-yield when this message settles a peer explicitly awaiting us (unless caller opted out with yield:false),
    // preventing a wasted follow-up model step just to echo "Done".
    if (options?.yield === true || (settledWaiter && options?.yield !== false)) {
      sender.lastSentSummary = clip(content, 2000);
      sender.wakeYield = 'sent_and_yielded';
    }
    this.changed();
  }

  private checkWaitEdges(target: Actor, edges: string[], mode: WaitMode = 'all'): void {
    if (!edges.length) return;
    const pending: WaitGraph = new Map();
    pending.set(target.minion.id, { deps: edges, mode });
    for (const { deps } of pending.values()) {
      for (const id of deps) {
        const peer = this.actors.get(id);
        if (!pending.has(id) && peer?.waitingFor?.size) {
          pending.set(id, { deps: [...peer.waitingFor], mode: peer.waitMode });
        }
      }
    }
    assertResolvable(pending);
  }

  wait(actorId: string, minionIds?: string[], mode: WaitMode = 'all'): { waiting: boolean; pending: string[]; settled?: Array<{ id: string; name: string; status: string; reply: string; touchedFiles?: string[] }> } {
    const actor = this.authorize(actorId, 'wait');
    if (mode !== 'all' && mode !== 'any') throw new Error(`Invalid wait mode "${String(mode)}"; expected "all" or "any"`);
    const unread = (peer: Actor) => peer.lastReply && peer.replyRecipients && !peer.replyRecipients.has(actorId);
    const targets = minionIds !== undefined
      ? minionIds
      : [...this.actors.values()]
          .filter(other => other.minion.parentId === actorId && (ACTIVE_WAIT_STATUSES.has(other.minion.status) || unread(other)))
          .map(other => other.minion.id);
    const pending: string[] = [];
    const earlySettled: Actor[] = [];
    const seen = new Set<string>();
    for (const ref of targets) {
      const target = this.actor(ref);
      const targetId = target.minion.id;
      if (targetId === actorId || seen.has(targetId)) continue;
      seen.add(targetId);
      if (ACTIVE_WAIT_STATUSES.has(target.minion.status)) {
        pending.push(targetId);
      } else if (unread(target)) {
        earlySettled.push(target);
      }
    }
    if (!pending.length || (mode === 'any' && earlySettled.length > 0)) {
      clearWait(actor);
      if (earlySettled.length) {
        const settled = earlySettled.map(target => {
          target.replyRecipients!.add(actorId);
          const touched = this.filesOf(target.minion.id);
          const rawReply = target.lastReply!;
          const yieldTag = target.lastYieldReason ? ` [incomplete wake: paused at ${target.lastYieldReason}]` : '';
          return {
            id: target.minion.id, name: target.minion.name, status: target.minion.status,
            reply: `${clip(rawReply, 1500)}${yieldTag}`,
            ...(touched.length ? { touchedFiles: touched.slice(0, 16) } : {}),
          };
        });
        this.changed();
        return { waiting: false, pending, settled };
      }
      return { waiting: false, pending: [] };
    }
    this.checkWaitEdges(actor, pending, mode);
    actor.waitingFor = new Set(pending);
    actor.waitTargets = [...earlySettled.map(t => t.minion.id), ...pending];
    actor.waitReported = new Set();
    actor.waitMode = mode === 'any' ? 'any' : undefined;
    actor.wakeYield = 'waiting_for_peers';
    this.emitWait(actor, pending);
    this.changed();
    return { waiting: true, pending };
  }

  private mergedGate(): AcceptanceGate | undefined {
    if (this.gatesByOwner.size === 0) return undefined;
    if (this.gatesByOwner.size === 1) {
      const only = this.gatesByOwner.values().next().value!;
      return structuredClone(only);
    }
    const requiredFiles: string[] = [];
    const forbiddenPatterns: string[] = [];
    const protectedPaths: string[] = [];
    const protectedDigests: Record<string, string> = {};
    const commands: string[] = [];
    const ordered = this.gatesByOwner.has(this.root)
      ? [this.gatesByOwner.get(this.root)!, ...[...this.gatesByOwner.entries()].filter(([k]) => k !== this.root).map(([, g]) => g)]
      : [...this.gatesByOwner.values()];
    for (const g of ordered) {
      for (const f of g.requiredFiles ?? []) if (!requiredFiles.includes(f)) requiredFiles.push(f);
      for (const p of g.forbiddenPatterns ?? []) if (!forbiddenPatterns.includes(p)) forbiddenPatterns.push(p);
      for (const p of g.protectedPaths ?? []) if (!protectedPaths.includes(p)) protectedPaths.push(p);
      for (const [rel, hash] of Object.entries(g.protectedDigests ?? {})) {
        if (!(rel in protectedDigests)) protectedDigests[rel] = hash;
      }
      if (g.command && !commands.includes(g.command)) commands.push(g.command);
    }
    return {
      ...(requiredFiles.length ? { requiredFiles } : {}),
      ...(forbiddenPatterns.length ? { forbiddenPatterns } : {}),
      ...(protectedPaths.length ? { protectedPaths } : {}),
      ...(Object.keys(protectedDigests).length ? { protectedDigests } : {}),
      ...(commands.length ? { command: commands.join(' && ') } : {}),
    };
  }

  getGate(): AcceptanceGate | undefined {
    return this.mergedGate();
  }

  private assertCanOwnGate(actorId: string, actor: Actor): void {
    const canOwnGate = actorId === this.root || actor.minion.capabilities.some(g => g.name === 'org.complete' && g.delegable);
    if (!canOwnGate) {
      throw new Error('Only a delegating supervisor (delegable org.complete) may set or clear the acceptance gate');
    }
  }

  private applyGate(actorId: string, gate: AcceptanceGate | null): void {
    if (gate === null) {
      if (actorId === this.root) this.gatesByOwner.clear();
      else this.gatesByOwner.delete(actorId);
    } else {
      this.gatesByOwner.set(actorId, structuredClone(gate));
    }
    const effective = this.mergedGate();
    this.emit({
      type: 'gate.set',
      minionId: actorId,
      data: effective
        ? {
            ...(effective.requiredFiles?.length ? { requiredFiles: effective.requiredFiles } : {}),
            ...(effective.forbiddenPatterns?.length ? { forbiddenPatterns: effective.forbiddenPatterns } : {}),
            ...(effective.protectedPaths?.length ? { protectedPaths: effective.protectedPaths } : {}),
            ...(effective.command ? { command: effective.command } : {}),
          }
        : { cleared: true },
    });
  }

  setGate(actorId: string, gate: AcceptanceGate | null): void {
    this.assertRunning();
    const actor = this.liveActor(actorId);
    actor.controller?.signal.throwIfAborted();
    this.assertCanOwnGate(actorId, actor);
    this.applyGate(actorId, gate);
    this.changed();
  }

  askUser(actorId: string, question: string): void {
    if (this.phase !== 'running' && this.phase !== 'waiting') throw new Error(`Runtime is ${this.phase}`);
    const asker = this.liveActor(actorId);
    asker.controller?.signal.throwIfAborted();
    this.registry.require(asker.minion.capabilities, 'org.ask_user');
    const trimmed = question.trim();
    if (!trimmed) throw new Error('Question must not be empty');
    if (this.phase === 'waiting' && this.askingActors.length > 0) {
      this.interrupted.delete(actorId);
      const isNewAsker = !this.askingActors.includes(actorId);
      if (isNewAsker) {
        if (this.askingActors.length === 1) {
          const firstId = this.askingActors[0]!;
          const firstName = this.actors.get(firstId)?.minion.name ?? firstId;
          this.question = `[${firstName} (${firstId})]: ${this.question ?? ''}\n\n[${asker.minion.name} (${actorId})]: ${question}`;
        } else {
          this.question = `${this.question ?? ''}\n\n[${asker.minion.name} (${actorId})]: ${question}`;
        }
        this.askingActors.push(actorId);
      } else {
        this.question = `${this.question ?? ''}\n\n${question}`;
      }
      this.emit({
        type: 'user.question',
        minionId: actorId,
        data: {
          question,
          mergedQuestion: this.question,
          interrupted: [...this.interrupted],
        },
      });
      asker.controller?.abort('waiting for user');
      this.changed();
      return;
    }
    this.phase = 'waiting';
    this.question = question;
    this.askingActor = actorId;
    this.askingActors.length = 0;
    this.askingActors.push(actorId);
    for (const actor of this.actors.values()) {
      if (actor.controller && actor.minion.id !== actorId && !this.isWaitingOnPeers(actor)) this.interrupted.add(actor.minion.id);
    }
    this.emit({
      type: 'user.question',
      minionId: actorId,
      data: {
        question,
        interrupted: [...this.interrupted],
      },
    });
    asker.controller?.abort('waiting for user');
    queueMicrotask(() => {
      if (this.phase === 'waiting') {
        for (const actor of this.actors.values()) {
          if (!this.askingActors.includes(actor.minion.id)) actor.controller?.abort('waiting for user');
        }
      }
    });
    this.changed();
  }

  complete(actorId: string, output: string): void {
    this.authorize(actorId, 'org.complete');
    this.phase = 'completed'; this.output = output;
    this.emit({ type: 'runtime.complete', minionId: actorId, data: { output } });
    this.abortActive('completed');
    this.changed();
  }

  resetHistory(actorId: string, targetId: string, lesson: string): void {
    this.authorize(actorId, 'restore');
    const target = this.managed(actorId, targetId);
    const resolvedId = target.minion.id;
    target.revision++;
    clearWait(target);
    target.lastReply = undefined;
    target.replyRecipients = undefined;
    target.lastSentSummary = undefined;
    target.lastYieldReason = undefined;
    target.systemGate = undefined;
    target.minion.history = [];
    delete target.minion.compact;
    for (const message of this.mail.drain(resolvedId)) this.deadLetter(message, 'discarded by history reset');
    target.controller?.abort('history reset');
    this.enqueue('system', resolvedId, `History reset after restore. Lesson: ${lesson}`);
    this.emit({ type: 'history.reset', minionId: resolvedId, data: { actorId, lesson } });
    this.changed();
  }

  activateCapabilities(actorId: string, selector: { bundle?: string; names?: string[] }): { activated: Array<{ name: string; description: string }> } {
    const actor = this.authorize(actorId, 'activate_tools');
    const nameSet = selector.names ? new Set(selector.names.map(n => this.registry.resolveName(n))) : undefined;
    const activated: Array<{ name: string; description: string }> = [];
    for (const grant of actor.minion.capabilities) {
      const canonical = this.registry.resolveName(grant.name);
      const matchBundle = selector.bundle !== undefined && this.registry.bundleOf(canonical) === selector.bundle;
      const matchName = nameSet?.has(canonical) ?? false;
      if (!matchBundle && !matchName) continue;
      if (grant.deferred) {
        delete grant.deferred;
        const cap = this.registry.require(actor.minion.capabilities, grant.name);
        activated.push({ name: cap.name, description: cap.description });
      }
    }
    if (!activated.length) {
      const targetDesc = selector.bundle ? `bundle "${selector.bundle}"` : `names [${(selector.names ?? []).join(', ')}]`;
      throw new Error(`No deferred capabilities matched ${targetDesc} (either not held or already active)`);
    }
    this.emit({ type: 'capability.activated', minionId: actorId, data: { activated: activated.map(a => a.name) } });
    this.changed();
    return { activated };
  }

  /** Hydrate a persisted state.json snapshot into a live Runtime instance for checkpoint resume or multi-turn follow-up. */
  static hydrate(snapshot: JsonObject, options: RuntimeOptions): Runtime {
    if (typeof snapshot.rootId !== 'string' || !snapshot.rootId) throw new Error('Invalid state snapshot: missing rootId');
    if (!Array.isArray(snapshot.minions) || snapshot.minions.length === 0) throw new Error('Invalid state snapshot: missing minions');
    const savedLimits = (snapshot.limits && typeof snapshot.limits === 'object' && !Array.isArray(snapshot.limits))
      ? snapshot.limits as RuntimeLimits
      : {};
    const runtime = new Runtime({ ...options, limits: { ...savedLimits, ...options.limits } });
    runtime.root = snapshot.rootId;
    const minions = snapshot.minions as Minion[];
    let maxMinionNum = -1;
    const savedReplies = (snapshot.lastReplies && typeof snapshot.lastReplies === 'object' && !Array.isArray(snapshot.lastReplies))
      ? snapshot.lastReplies as Record<string, { reply?: string; sentSummary?: string; delivered?: boolean; recipients?: string[]; yieldReason?: string }>
      : undefined;
    for (const raw of minions) {
      const idMatch = raw.id.match(/^minion-(\d+)$/);
      if (idMatch) maxMinionNum = Math.max(maxMinionNum, Number(idMatch[1]));
      const expandedCaps = runtime.registry.expandGrants(raw.capabilities);
      runtime.registry.validate(expandedCaps);
      const status = raw.status === 'retired' ? 'retired' : raw.status === 'failed' ? 'failed' : 'idle';
      const minion: Minion = {
        ...structuredClone(raw),
        capabilities: expandedCaps,
        status,
        history: structuredClone(raw.history ?? []),
      };
      const savedReply = savedReplies?.[minion.id];
      const actor: Actor = {
        minion,
        revision: 0,
        suspended: status === 'failed',
        lastReply: typeof savedReply?.reply === 'string' ? savedReply.reply : minion.note,
        ...(typeof savedReply?.sentSummary === 'string' ? { lastSentSummary: savedReply.sentSummary } : {}),
        ...(typeof savedReply?.yieldReason === 'string' ? { lastYieldReason: savedReply.yieldReason } : {}),
        // Old snapshots only recorded a global delivered bit; don't replay consumed replies.
        replyRecipients: Array.isArray(savedReply?.recipients) ? new Set(savedReply.recipients)
          : savedReply?.delivered === false ? new Set() : undefined,
      };
      runtime.actors.set(minion.id, actor);
      if (status !== 'retired') runtime.mail.add(minion.id);
      runtime.actorUsage.set(minion.id, zeroUsage());
    }
    // Restore bidirectional mailbox links among live minions (and external "user" endpoint).
    for (const raw of minions) {
      const actor = runtime.actors.get(raw.id);
      if (!actor || actor.minion.status === 'retired') continue;
      for (const peerId of raw.contacts ?? []) {
        if (peerId === USER_CONTACT_ID) {
          runtime.mail.connect(raw.id, USER_CONTACT_ID);
          continue;
        }
        const peer = runtime.actors.get(peerId);
        if (peer && peer.minion.status !== 'retired') runtime.mail.connect(raw.id, peerId);
      }
    }
    if (runtime.root && runtime.actors.get(runtime.root)?.minion.status !== 'retired' && !runtime.mail.connected(runtime.root, USER_CONTACT_ID)) {
      runtime.mail.connect(runtime.root, USER_CONTACT_ID);
    }
    // Restore queued messages if present (full mailboxQueues preferred; fallback ignores clipped preview).
    let maxMsgNum = -1;
    if (snapshot.mailboxes && typeof snapshot.mailboxes === 'object' && !Array.isArray(snapshot.mailboxes)) {
      for (const [id, list] of Object.entries(snapshot.mailboxes as Record<string, unknown>)) {
        const actor = runtime.actors.get(id);
        if (!actor || actor.minion.status === 'retired' || !Array.isArray(list)) continue;
        for (const msg of list as Message[]) {
          const mMatch = msg.id?.match(/^message-(\d+)$/);
          if (mMatch) maxMsgNum = Math.max(maxMsgNum, Number(mMatch[1]));
          runtime.mail.enqueue(structuredClone(msg));
          if (actor.minion.status === 'idle') actor.minion.status = 'queued';
        }
      }
    }
    // Restore active org.wait / waitFor dependencies so coordinators or downstream stages stay asleep across user clarification pauses.
    if (snapshot.waitStates && typeof snapshot.waitStates === 'object' && !Array.isArray(snapshot.waitStates)) {
      for (const [id, rawWait] of Object.entries(snapshot.waitStates as Record<string, JsonObject>)) {
        const actor = runtime.actors.get(id);
        if (!actor || actor.minion.status === 'retired' || !rawWait || typeof rawWait !== 'object') continue;
        const wf = Array.isArray(rawWait.waitingFor)
          ? rawWait.waitingFor.filter((x): x is string => typeof x === 'string' && runtime.actors.has(x) && runtime.actors.get(x)!.minion.status !== 'retired')
          : [];
        if (!wf.length) continue;
        actor.waitingFor = new Set(wf);
        actor.waitTargets = Array.isArray(rawWait.waitTargets)
          ? rawWait.waitTargets.filter((x): x is string => typeof x === 'string')
          : [...wf];
        actor.waitReported = new Set(
          Array.isArray(rawWait.waitReported) ? rawWait.waitReported.filter((x): x is string => typeof x === 'string') : [],
        );
        actor.waitMode = rawWait.waitMode === 'any' ? 'any' : undefined;
        actor.minion.status = 'waiting';
      }
    }
    if (snapshot.acceptanceGatesByOwner && typeof snapshot.acceptanceGatesByOwner === 'object' && !Array.isArray(snapshot.acceptanceGatesByOwner)) {
      for (const [ownerId, g] of Object.entries(snapshot.acceptanceGatesByOwner as Record<string, unknown>)) {
        if (g && typeof g === 'object' && !Array.isArray(g)) {
          runtime.gatesByOwner.set(ownerId, structuredClone(g as AcceptanceGate));
        }
      }
    } else if (snapshot.acceptanceGate && typeof snapshot.acceptanceGate === 'object' && !Array.isArray(snapshot.acceptanceGate)) {
      runtime.gatesByOwner.set(runtime.root, structuredClone(snapshot.acceptanceGate as AcceptanceGate));
    }
    runtime.nextId = typeof snapshot.nextId === 'number' ? Math.max(snapshot.nextId, maxMinionNum + 1) : maxMinionNum + 1;
    runtime.nextMessage = typeof snapshot.nextMessage === 'number' ? Math.max(snapshot.nextMessage, maxMsgNum + 1) : maxMsgNum + 1;
    if (typeof snapshot.turns === 'number' && Number.isSafeInteger(snapshot.turns) && snapshot.turns >= 0) runtime.turns = snapshot.turns;
    if (typeof snapshot.deadlockWakeups === 'number' && Number.isSafeInteger(snapshot.deadlockWakeups)) runtime.deadlockWakeups = snapshot.deadlockWakeups;
    if (snapshot.usage && typeof snapshot.usage === 'object') {
      const u = snapshot.usage as Partial<Usage>;
      runtime.usage.inputTokens = u.inputTokens ?? 0;
      runtime.usage.outputTokens = u.outputTokens ?? 0;
      runtime.usage.totalTokens = u.totalTokens ?? 0;
      if (typeof u.cachedInputTokens === 'number') runtime.usage.cachedInputTokens = u.cachedInputTokens;
      if (typeof u.cacheWriteInputTokens === 'number') runtime.usage.cacheWriteInputTokens = u.cacheWriteInputTokens;
      if (typeof u.reasoningTokens === 'number') runtime.usage.reasoningTokens = u.reasoningTokens;
    }
    if (snapshot.usageByMinion && typeof snapshot.usageByMinion === 'object') {
      for (const [id, u] of Object.entries(snapshot.usageByMinion as Record<string, Usage>)) {
        if (runtime.actorUsage.has(id) && u) runtime.actorUsage.set(id, structuredClone(u));
      }
    }
    if (snapshot.touchedByMinion && typeof snapshot.touchedByMinion === 'object' && !Array.isArray(snapshot.touchedByMinion)) {
      for (const [id, list] of Object.entries(snapshot.touchedByMinion as Record<string, unknown>)) {
        if (!runtime.actors.has(id) || !Array.isArray(list)) continue;
        const files = list.filter((p): p is string => typeof p === 'string' && Boolean(p.trim()));
        if (files.length) runtime.priorTouched.set(id, new Set(files));
      }
    }
    const status = snapshot.status;
    runtime.phase = status === 'waiting' || status === 'completed' || status === 'stopped' ? status : 'stopped';
    if (Array.isArray(snapshot.askingActors)) {
      for (const id of snapshot.askingActors) {
        if (typeof id === 'string' && runtime.actors.has(id) && !runtime.askingActors.includes(id)) {
          runtime.askingActors.push(id);
        }
      }
    }
    if (typeof snapshot.askingActor === 'string') {
      runtime.askingActor = snapshot.askingActor;
      if (!runtime.askingActors.includes(snapshot.askingActor)) runtime.askingActors.unshift(snapshot.askingActor);
    } else if (runtime.askingActors.length) {
      runtime.askingActor = runtime.askingActors[0];
    }
    if (runtime.phase === 'waiting') {
      for (const askerId of runtime.askingActors) {
        const asking = runtime.actors.get(askerId);
        if (asking && asking.minion.status !== 'retired') asking.minion.status = 'waiting';
      }
    }
    if (typeof snapshot.goal === 'string') runtime.goal = snapshot.goal;
    if (typeof snapshot.question === 'string') runtime.question = snapshot.question;
    if (typeof snapshot.output === 'string') runtime.output = snapshot.output;
    if (typeof snapshot.reason === 'string') runtime.reason = snapshot.reason;
    if (typeof snapshot.lastUserResponder === 'string' && runtime.actors.has(snapshot.lastUserResponder)) {
      runtime.lastUserResponder = snapshot.lastUserResponder;
    }
    if (Array.isArray(snapshot.userMessages)) {
      runtime.userMessages = structuredClone(snapshot.userMessages as typeof runtime.userMessages);
    }
    if (Array.isArray(snapshot.interrupted)) {
      for (const id of snapshot.interrupted) if (typeof id === 'string') runtime.interrupted.add(id);
    }
    const usedBudget = runtime.budgetTokens();
    runtime.tokensExhausted = runtime.limits.maxTokens > 0 && usedBudget >= runtime.limits.maxTokens;
    runtime.tokenWarned = runtime.limits.warnTokens > 0 && usedBudget >= runtime.limits.warnTokens;
    return runtime;
  }

  /**
   * Continue a hydrated (or completed/stopped/waiting) runtime:
   * - waiting: answers askingActor and wakes interrupted peers (requires input);
   * - completed: starts a follow-up on targetId, the last responder, or root (requires input);
   * - stopped: lifts budgets if overrides raise them and continues queued work or nudges the reply target.
   * Explicit targets are unavailable during a waiting question pause; use resume to answer it.
   */
  async continueRun(input?: string, overrides: { maxTokens?: number; maxTurns?: number; resumedFrom?: string; targetId?: string } = {}): Promise<RuntimeResult> {
    if (!this.root) throw new Error('Runtime has not started');
    if (this.driving) await this.driving;
    // Resolve user-selected recipients before mutating budgets or opening a new turn.
    const explicitTarget = overrides.targetId === undefined ? undefined : this.liveActor(overrides.targetId).minion.id;
    if (this.phase === 'waiting' && explicitTarget !== undefined) {
      throw new Error('Cannot target a minion while runtime is waiting for user input; use resume to answer the pending question');
    }
    if (overrides.maxTokens !== undefined) {
      if (!Number.isSafeInteger(overrides.maxTokens) || overrides.maxTokens < 0) throw new Error('maxTokens must be a nonnegative integer (0 = unlimited)');
      this.limits.maxTokens = overrides.maxTokens;
      this.limits.warnTokens = overrides.maxTokens > 0 ? Math.floor(overrides.maxTokens * 0.8) : 0;
    }
    if (overrides.maxTurns !== undefined) {
      if (!Number.isSafeInteger(overrides.maxTurns) || overrides.maxTurns < 0) throw new Error('maxTurns must be a nonnegative integer (0 = unlimited)');
      this.limits.maxTurns = overrides.maxTurns;
    }
    const previousPhase = this.phase;
    if (previousPhase === 'completed') {
      if (!input?.trim()) throw new Error('Continuing a completed run requires a follow-up user instruction');
      // A new follow-up goal on a completed organization starts a fresh per-goal budget window while keeping warm specialist histories.
      this.usage.inputTokens = 0;
      this.usage.outputTokens = 0;
      this.usage.totalTokens = 0;
      delete this.usage.cachedInputTokens;
      delete this.usage.cacheWriteInputTokens;
      delete this.usage.reasoningTokens;
      for (const u of this.actorUsage.values()) {
        u.inputTokens = 0; u.outputTokens = 0; u.totalTokens = 0;
        delete u.cachedInputTokens; delete u.cacheWriteInputTokens; delete u.reasoningTokens;
      }
      this.turns = 0;
      this.lastRequestTokens = 0;
      this.gatesByOwner.clear();
    }
    const usedBudget = this.budgetTokens();
    this.tokensExhausted = this.limits.maxTokens > 0 && usedBudget >= this.limits.maxTokens;
    this.tokenWarned = this.limits.warnTokens > 0 && usedBudget >= this.limits.warnTokens;
    if (this.tokensExhausted) {
      throw new Error(`Token budget already exhausted (${usedBudget}/${this.limits.maxTokens}); pass a higher --max-tokens (or 0 for unlimited) to resume`);
    }
    if (this.limits.maxTurns > 0 && this.turns >= this.limits.maxTurns) {
      throw new Error(`Turn budget already exhausted (${this.turns}/${this.limits.maxTurns}); raise maxTurns (or 0 for unlimited) to resume`);
    }
    if (previousPhase === 'waiting') {
      if (!input?.trim()) throw new Error('Resuming a waiting run requires a user answer');
      this.emit({ type: 'runtime.resume', minionId: this.askingActor ?? this.root, data: { fromStatus: previousPhase, ...(overrides.resumedFrom ? { resumedFrom: overrides.resumedFrom } : {}) } });
      return this.resume(input);
    }
    this.phase = 'running';
    this.output = undefined;
    this.reason = undefined;
    this.deadlockWakeups = 0;
    if (previousPhase === 'completed') this.userMessages = [];
    const trimmedInput = input?.trim();
    if (trimmedInput) this.goal = trimmedInput;
    const replyTarget = explicitTarget ?? ((this.lastUserResponder && this.actors.get(this.lastUserResponder)?.minion.status !== 'retired')
      ? this.lastUserResponder
      : this.root);
    this.emit({
      type: 'runtime.start',
      minionId: replyTarget,
      data: {
        ...(trimmedInput ? { goal: trimmedInput } : (this.goal ? { goal: this.goal } : {})),
        limits: { ...this.limits },
        ...(overrides.resumedFrom ? { resumedFrom: overrides.resumedFrom } : {}),
        continuedFromPhase: previousPhase,
      },
    });
    const hasPending = [...this.actors.values()].some(a => a.minion.status !== 'retired' && !a.suspended && this.mail.pending(a.minion.id) > 0);
    if (trimmedInput) {
      this.enqueue('user', replyTarget, trimmedInput);
    } else if (explicitTarget !== undefined || !hasPending) {
      this.enqueue('system', replyTarget, 'Resumed from previous checkpoint. Continue from where the run stopped and reply to "user" via send when ready.');
    }
    this.emit({ type: 'runtime.resume', minionId: replyTarget, data: { fromStatus: previousPhase, ...(overrides.resumedFrom ? { resumedFrom: overrides.resumedFrom } : {}) } });
    this.changed();
    return this.run();
  }

  /** Queue a non-preemptive user note to a live minion (defaults to rootId) without aborting in-flight turns. */
  sendFromUser(content: string, targetId = this.root): Message {
    if (!this.root) throw new Error('Runtime has not started');
    if (this.phase !== 'running') throw new Error(`Cannot send live user note while runtime is ${this.phase}; use resume or continueRun`);
    if (typeof content !== 'string' || !content.trim()) throw new Error('Message content must not be empty');
    const resolvedTarget = this.liveActor(targetId).minion.id;
    const msg = this.enqueue('user', resolvedTarget, content);
    this.changed();
    return msg;
  }

  run(): Promise<RuntimeResult> {
    if (!this.root) return Promise.reject(new Error('Call start before run'));
    if (this.driving) return this.driving;
    this.driving = this.drive().finally(() => { this.driving = undefined; });
    return this.driving;
  }

  async resume(content: string): Promise<RuntimeResult> {
    if (this.phase !== 'waiting' || (!this.askingActor && !this.askingActors.length)) {
      throw new Error('Runtime is not waiting for user input');
    }
    // Finish cancelling old wakes before opening a new generation.
    if (this.driving) await this.driving;
    const rawRecipients = this.askingActors.length ? [...this.askingActors] : [this.askingActor!];
    const recipients = rawRecipients.filter(id => {
      const a = this.actors.get(id);
      return Boolean(a && a.minion.status !== 'retired');
    });
    if (!recipients.length) this.liveActor(rawRecipients[0]!);
    const primaryRecipient = recipients[0]!;
    const recipientSet = new Set(recipients);
    this.phase = 'running';
    this.question = undefined;
    this.askingActor = undefined;
    this.askingActors.length = 0;
    this.deadlockWakeups = 0;
    const resumedPeers = [...this.interrupted];
    for (const targetId of recipients) {
      this.enqueue('user', targetId, content);
    }
    // Minions cut off by the pause keep their history but would otherwise sleep forever.
    for (const id of this.interrupted) {
      const actor = this.actors.get(id);
      if (!recipientSet.has(id) && actor && actor.minion.status !== 'retired' && !actor.suspended && !this.isWaitingOnPeers(actor) && !this.mail.pending(id)) {
        this.enqueue('system', id, 'Your previous wake was interrupted while the user was asked a question. Continue your task from where it stopped.');
      }
    }
    this.interrupted.clear();
    this.emit({
      type: 'user.resume',
      minionId: primaryRecipient,
      data: {
        answer: content,
        ...(recipients.length > 1 ? { recipients } : {}),
        resumedPeers,
      },
    });
    this.changed();
    return this.run();
  }

  stop(reason = 'cancelled'): void {
    if (this.phase === 'completed' || this.phase === 'stopped') return;
    this.phase = 'stopped'; this.reason = reason;
    this.abortActive(reason);
    this.emit({ type: 'runtime.stop', data: { reason } });
    this.changed();
  }

  private async drive(): Promise<RuntimeResult> {
    while (this.phase === 'running') {
      // After the token budget is reached, running wakes drain (finish their current step) but nothing new starts.
      if (!this.tokensExhausted) {
        const ready = [...this.actors.values()]
          .filter(actor => this.schedulable(actor) && !this.active.has(actor.minion.id))
          .sort((a, b) => {
            const ta = this.mail.oldestTimestamp(a.minion.id) ?? '';
            const tb = this.mail.oldestTimestamp(b.minion.id) ?? '';
            return ta < tb ? -1 : ta > tb ? 1 : 0;
          });
        for (const actor of ready) {
          if (this.phase !== 'running' || this.tokensExhausted || this.active.size >= this.limits.maxConcurrent) break;
          if (this.limits.maxTurns > 0 && this.turns >= this.limits.maxTurns) break;
          this.turns++;
          const id = actor.minion.id;
          // Defer execution until the active slot is registered (self-send remains nonreentrant).
          const task = Promise.resolve().then(() => this.execute(actor)).finally(() => { this.active.delete(id); });
          this.active.set(id, task);
        }
      }
      if (this.active.size) {
        // New mail/spawns can use free slots while another minion is still running.
        let notify!: () => void;
        const incoming = new Promise<void>(resolve => { notify = resolve; this.wakeup = resolve; });
        await Promise.race([...this.active.values(), incoming]);
        if (this.wakeup === notify) this.wakeup = undefined;
        continue;
      }
      if (this.phase !== 'running') break;
      if (this.tokensExhausted) { this.stop('maxTokens'); break; }
      if (this.limits.maxTurns > 0 && this.turns >= this.limits.maxTurns) { this.stop('maxTurns'); break; }
      if ([...this.actors.values()].some(actor => this.schedulable(actor))) continue;
      if (this.reconcileIdleWaiters()) continue;
      if (this.userMessages.length > 0) {
        // Natural convergence: all minions settled and at least one message was sent to "user".
        this.phase = 'completed';
        this.output = this.userMessages.at(-1)!.content;
        this.emit({ type: 'runtime.complete', minionId: this.lastUserResponder ?? this.root, data: { output: this.output } });
        this.changed();
        break;
      }
      if (this.deadlockWakeups >= this.limits.maxDeadlockWakeups) { this.stop('deadlock'); break; }
      this.deadlockWakeups++;
      this.emit({ type: 'runtime.deadlock', minionId: this.root, data: { wakeup: this.deadlockWakeups } });
      this.enqueue('system', this.root, `All minions are idle and no message was sent to "user" (plain assistant text is never shown to the user).${this.roster()}\nCoordinate/reconfigure members, or message "user" via send({ to: "user", content }).`);
      this.changed();
    }
    await Promise.all(this.active.values());
    await this.persistence;
    return this.result();
  }

  private async execute(actor: Actor): Promise<void> {
    // An earlier slot can reconfigure a peer between reservation and this microtask.
    if (this.phase !== 'running' || !this.schedulable(actor)) {
      this.turns--;
      return;
    }
    const id = actor.minion.id;
    const messages = this.mail.drain(id);
    const revision = actor.revision;
    const controller = new AbortController();
    actor.controller = controller;
    actor.claimed = messages;
    actor.wakeYield = undefined;
    clearWait(actor);
    actor.sentInWake = undefined;
    actor.lastSentSummary = undefined;
    actor.lastYieldReason = undefined;
    if (actor.minion.history.length === 0 && actor.systemGate === undefined) {
      actor.systemGate = this.mergedGate() ?? null;
    }
    actor.minion.status = 'running';
    const started = Date.now();
    this.emit({ type: 'minion.wake', minionId: id, model: actor.minion.model, data: { messages: messages.length, concurrent: this.active.size } });
    this.changed();
    let modelUsageReported = false;
    let responsesAfterLimit = 0;
    let actorStepTokens = 0;
    const emitFromRunner = (event: RuntimeEvent): void => {
      if ((event.type === 'model.complete' || event.type === 'model.error') && event.usage) {
        modelUsageReported = true;
        const stepBudget = this.budgetTokensOf(event.usage);
        if (stepBudget > 0) actorStepTokens = stepBudget;
        this.addUsage(id, event.usage);
        // Backstop for runners that ignore yieldRequested: after the limit, one in-flight response
        // per wake is expected; a second one means a request was started past the limit.
        if (this.tokensExhausted && ++responsesAfterLimit >= 2) controller.abort('maxTokens');
        this.changed();
      }
      this.emit({ model: actor.minion.model, ...event, minionId: id });
    };
    const current = (): boolean => revision === actor.revision && actor.minion.status !== 'retired';
    let failure: { error: string; handBack: Message[] } | undefined;
    try {
      const runtime = this;
      const context = {
        get minion() { return runtime.view(actor); },
        messages, history: structuredClone(actor.minion.history),
        get capabilities() { return runtime.registry.definitions(actor.minion.capabilities); },
        workspace: this.options.workspace,
        signal: controller.signal,
        emit: emitFromRunner,
        yieldRequested: () => runtime.tokensExhausted ? 'maxTokens' : actor.wakeYield,
        drainMessages: (): Message[] => {
          if (!current() || !runtime.mail.pending(id)) return [];
          const incoming = runtime.mail.drain(id);
          if (incoming.length) {
            actor.claimed = [...(actor.claimed ?? []), ...incoming];
            runtime.changed();
          }
          return incoming;
        },
        checkpoint: (history: ChatMessage[], text?: string, compact?: Minion['compact'] | null): void => {
          if (!current()) return;
          actor.minion.history = structuredClone(history);
          if (compact === null) delete actor.minion.compact;
          else if (compact) actor.minion.compact = structuredClone(compact);
          if (text !== undefined) actor.minion.note = clip(text, 240);
          runtime.changed();
        },
        teamSummary: (): string | undefined => {
          if (!actor.minion.capabilities.some(g => isOrgCap(this.registry.resolveName(g.name)))) return undefined;
          const peers = [...runtime.actors.values()].filter(other => other.minion.id !== id && other.minion.status !== 'retired');
          if (!peers.length) return undefined;
          // Keep local dependencies visible even when a later team joins a large run.
          const visible = peers.length <= 12 ? peers : [
            ...peers.filter(p => p.waitingFor?.has(id)),
            ...peers.filter(p => !p.waitingFor?.has(id) && runtime.mail.connected(id, p.minion.id)),
            ...peers.filter(p => !p.waitingFor?.has(id) && !runtime.mail.connected(id, p.minion.id)),
          ].slice(0, 12);
          const items = visible.map(other => {
            const { minion } = other;
            const pending = runtime.mail.pending(minion.id);
            const parts: string[] = [minion.status];
            if (other.waitingFor?.size) {
              const waitNames = [...other.waitingFor]
                .slice(0, 3)
                .map(wid => clip(runtime.actors.get(wid)?.minion.name ?? wid, 20));
              parts.push(`waiting:${waitNames.join('+')}${other.waitingFor.size > 3 ? `+${other.waitingFor.size - 3}` : ''}`);
            }
            if (pending) parts.push(`${pending} queued`);
            if (minion.id !== runtime.root && (runtime.mail.connected(minion.id, USER_CONTACT_ID) || minion.capabilities.some(g => g.name === 'org.complete'))) {
              parts.push('user-contact');
            }
            if (runtime.mail.connected(id, minion.id)) {
              parts.push(minion.capabilities.some(g => runtime.registry.resolveName(g.name) === 'send') ? 'contact' : 'contact:no-send');
            }
            if (minion.writablePaths?.length) {
              parts.push(`scope: ${minion.writablePaths.slice(0, 2).join(', ')}${minion.writablePaths.length > 2 ? ` +${minion.writablePaths.length - 2}` : ''}`);
            }
            const files = runtime.filesOf(minion.id);
            if (files.length) parts.push(`files: ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` +${files.length - 3}` : ''}`);
            return `${minion.id} "${clip(minion.name, 30)}" (${parts.join(', ')})`;
          });
          if (peers.length > 12) items.push(`+${peers.length - 12} more`);
          return items.join(', ');
        },
        awaitedBy: (): string[] | undefined => {
          const waiters = [...runtime.actors.values()]
            .filter(other => other.minion.id !== id && other.minion.status !== 'retired' && other.waitingFor?.has(id))
            .map(({ minion }) => `${minion.id} "${clip(minion.name, 30)}"`);
          return waiters.length ? waiters : undefined;
        },
        capacityStatus: (): string | undefined => {
          if (!actor.minion.capabilities.some(g => !g.deferred && (runtime.registry.resolveName(g.name) === 'spawn' || runtime.registry.resolveName(g.name) === 'spawn_team'))) return undefined;
          const { maxConcurrent, maxMinions, maxTurns, maxTokens } = runtime.limits;
          const limits = [`${runtime.active.size}/${maxConcurrent} concurrent slots in use (including you)`];
          if (maxMinions) limits.push(`remaining member creations: ${Math.max(0, maxMinions - runtime.actors.size)}`);
          if (maxTurns) limits.push(`remaining wakes: ${Math.max(0, maxTurns - runtime.turns)}`);
          if (maxTokens && !runtime.tokenWarned) {
            // Stable bands avoid adding an updated status to every request. Exact warnings are separate.
            const band = Math.min(3, Math.floor(runtime.budgetTokens() * 4 / maxTokens));
            limits.push(`${band * 25}–${(band + 1) * 25}% of ${maxTokens} weighted tokens used`);
          }
          return `Team capacity: ${limits.join('; ')}.`;
        },
        budgetStatus: (): string | undefined => {
          if (!runtime.tokenWarned) return undefined;
          const used = runtime.budgetTokens();
          const max = runtime.limits.maxTokens;
          if (max <= 0) {
            return `Budget notice: ${used} tokens used (crossed soft warning threshold ${runtime.limits.warnTokens}; no hard token cap).`;
          }
          const remaining = Math.max(0, max - used);
          const stepEst = Math.max(actorStepTokens, runtime.lastRequestTokens);
          const isFinalCall = stepEst > 0 && remaining <= Math.ceil(stepEst * 1.5);
          const canReplyUser = (runtime.mail.connected(id, USER_CONTACT_ID) && actor.minion.capabilities.some(g => runtime.registry.resolveName(g.name) === 'send'))
            || actor.minion.capabilities.some(g => g.name === 'org.complete');
          if (isFinalCall) {
            const urgent = canReplyUser
              ? 'if ready to reply to the user, send your final reply to "user" via send now; for a subtask, return your summary to waiters'
              : 'return your final summary immediately without tool calls';
            return `Budget critical (${used}/${max} tokens used, ${remaining} left; this may be the last request): ${urgent}.`;
          }
          const action = canReplyUser
            ? 'converge now and send your final reply to "user" via send when ready'
            : 'converge now and return your final summary';
          return `Budget critical: ${used}/${max} tokens used (${remaining} left) — ${action}.`;
        },
        ...(this.validModels ? { availableModels: [...this.validModels] } : {}),
        ...(this.modelHints ? { modelHints: { ...this.modelHints } } : {}),
        ...(this.availableSkills?.length ? { availableSkills: this.availableSkills.map(s => ({ ...s })) } : {}),
        get deferredBundles() {
          const bundles = runtime.registry.deferredBundles(actor.minion.capabilities);
          return bundles.length ? bundles : undefined;
        },
        get acceptanceGate() {
          return runtime.getGate();
        },
        ...(actor.systemGate !== undefined ? { initialAcceptanceGate: actor.systemGate } : {}),
        ...(id === this.root && this.options.workspaceOverview ? { workspaceOverview: this.options.workspaceOverview } : {}),
        invoke: async (name: string, args: JsonObject): Promise<unknown> => {
          controller.signal.throwIfAborted();
          if (name !== 'org.ask_user' || this.phase !== 'waiting') this.assertRunning();
          const capability = this.registry.require(this.liveActor(id).minion.capabilities, name);
          return capability.execute(args, {
            minionId: id, workspace: this.options.workspace, signal: controller.signal,
            runtime: this, emit: event => this.emit({ ...event, minionId: id, model: actor.minion.model }),
          });
        },
      };
      const result = await this.options.runner.run(context);
      if (result.usage && !modelUsageReported) this.addUsage(id, result.usage);
      if (current()) {
        // Returned history holds the consumed messages and every completed step, even when the wake failed.
        actor.minion.history = result.history ? structuredClone(result.history) : [
          ...actor.minion.history,
          ...messages.map(message => ({ role: 'user' as const, content: `[${message.from}] ${message.content}` })),
          ...(result.text === undefined ? [] : [{ role: 'assistant' as const, content: result.text }]),
        ];
        if (result.compact === null) delete actor.minion.compact;
        else if (result.compact) actor.minion.compact = structuredClone(result.compact);
        actor.lastYieldReason = result.yieldReason;
        if (result.text !== undefined) {
          actor.minion.note = clip(result.text, 240);
          actor.lastReply = result.text.trim() ? clip(result.text.trim(), 2000) : undefined;
          actor.replyRecipients = actor.lastReply ? actor.sentInWake ?? new Set() : undefined;
        } else {
          actor.lastReply = undefined;
          actor.replyRecipients = undefined;
        }
        if (result.error !== undefined && !controller.signal.aborted) {
          failure = { error: result.error, handBack: [] };
        } else if (
          !controller.signal.aborted
          && id !== this.root
          && (result.yieldReason === 'stalled' || result.yieldReason === 'error_loop')
        ) {
          failure = {
            error: `Wake paused (${result.yieldReason}): minion failed to make progress across consecutive steps`,
            handBack: [],
          };
        } else if (result.error === undefined) {
          delete actor.minion.lastError;
        }
      }
      this.emit({ type: 'minion.turn', minionId: id, model: actor.minion.model, durationMs: Date.now() - started, usage: result.usage });
    } catch (error) {
      // A throwing runner committed no history, so its messages are handed back rather than lost.
      if (!controller.signal.aborted) failure = { error: errorText(error), handBack: current() ? messages : [] };
      else if (this.isWaiting() && id !== this.askingActor && !this.askingActors.includes(id) && current()) this.mail.requeue(id, messages);
    } finally {
      if (actor.controller === controller) { actor.controller = undefined; actor.claimed = undefined; actor.wakeYield = undefined; }
      if (failure) this.fail(actor, failure.error, failure.handBack);
      if (actor.minion.status !== 'retired') {
        if (!failure && !controller.signal.aborted && !actor.suspended && this.mail.pending(id) > 0) {
          const kept = this.mail.drain(id).filter(m => m.metadata?.transientNotice !== true);
          if (kept.length) this.mail.requeue(id, kept);
        }
        const waitingOnUser = this.isWaiting() && (this.askingActor === id || this.askingActors.includes(id));
        actor.minion.status = actor.suspended
          ? 'failed'
          : (waitingOnUser || this.isWaitingOnPeers(actor))
            ? 'waiting'
            : this.mail.pending(id) ? 'queued' : 'idle';
        if (actor.minion.status === 'failed') this.notifyWaiters(id, 'failed');
        else if (actor.minion.status === 'idle' && !(this.isWaiting() && this.interrupted.has(id))) this.notifyWaiters(id, 'idle');
      }
      this.emit({ type: 'minion.sleep', minionId: id, durationMs: Date.now() - started });
      this.changed();
    }
  }

  /** Failed wake: keep messages (bounded), suspend the minion and tell the nearest live manager. */
  private fail(actor: Actor, error: string, handBack: Message[]): void {
    const id = actor.minion.id;
    actor.minion.lastError = clip(error, 1000);
    this.emit({ type: 'minion.error', minionId: id, data: { error, handedBack: handBack.length } });
    if (id === this.root) { this.stop(`runner error: ${error}`); return; }
    const kept: Message[] = [];
    for (const message of handBack) {
      const attempts = (this.deliveryAttempts.get(message.id) ?? 0) + 1;
      this.deliveryAttempts.set(message.id, attempts);
      if (attempts >= MAX_DELIVERY_ATTEMPTS) this.deadLetter(message, `${attempts} failed wakes: ${clip(error, 200)}`);
      else kept.push(message);
    }
    if (kept.length) this.mail.requeue(id, kept);
    actor.suspended = true;
    if (this.phase !== 'running' && this.phase !== 'waiting') return;
    const queued = kept.length ? ` ${kept.length} unprocessed message(s) stay queued for it.` : '';
    this.enqueue('system', this.manager(actor), `Minion ${id} (${clip(actor.minion.name, 60)}) failed: ${clip(error, 600)}\nIts history is kept.${queued} It sleeps until it receives a new message. Options: message it to retry, change its model with configure first, or retire it (returns its unfinished messages) and reassign the work.`);
  }

  private isWaitingOnPeers(actor: Actor): boolean {
    return Boolean(actor.waitingFor && actor.waitingFor.size > 0);
  }
  /** Settle waitFor targets that had already finished (idle, 0 queued messages) before org.configure armed the waiter. */
  private reconcileIdleWaiters(): boolean {
    const idleTargets = new Set<string>();
    for (const waiter of this.actors.values()) {
      if (!waiter.waitingFor?.size) continue;
      for (const targetId of waiter.waitingFor) {
        const target = this.actors.get(targetId);
        if (target && target.minion.status === 'idle' && !target.suspended && this.mail.pending(targetId) === 0) {
          idleTargets.add(targetId);
        }
      }
    }
    if (!idleTargets.size) return false;
    for (const targetId of idleTargets) this.notifyWaiters(targetId, 'idle');
    this.changed();
    return [...this.actors.values()].some(actor => this.schedulable(actor));
  }
  private schedulable(actor: Actor): boolean {
    return actor.minion.status !== 'retired' && !actor.suspended && !this.isWaitingOnPeers(actor) && this.mail.pending(actor.minion.id) > 0;
  }
  private filesOf(minionId: string): string[] {
    const live = this.options.touchedFiles?.(minionId) ?? [];
    const prior = this.priorTouched.get(minionId);
    if (!prior?.size) return live;
    return [...new Set([...prior, ...live])].sort();
  }
  private formatTouched(minionId: string): string | undefined {
    const files = this.filesOf(minionId);
    if (!files?.length) return undefined;
    return files.length > 16 ? `${files.slice(0, 16).join(', ')}, +${files.length - 16} more` : files.join(', ');
  }
  private formatSettledReplies(peers: Actor[], recipientId: string): string[] {
    const summaries: string[] = [];
    for (const peer of peers) {
      peer.replyRecipients?.add(recipientId);
      const body = peer.lastReply && (!peer.lastSentSummary || peer.lastReply.length >= peer.lastSentSummary.length)
        ? peer.lastReply
        : (peer.lastSentSummary ?? peer.lastReply ?? peer.minion.note);
      const touched = this.formatTouched(peer.minion.id);
      const touchedTag = touched ? ` [files touched: ${touched}]` : '';
      const yieldTag = peer.lastYieldReason
        ? ` [incomplete wake: paused at ${peer.lastYieldReason} — verify workspace state or message ${peer.minion.id} to continue]`
        : '';
      summaries.push(
        body
          ? `- ${peer.minion.id} "${clip(peer.minion.name, 40)}" (${peer.minion.status})${touchedTag}${yieldTag}: ${clip(body, 1500)}`
          : `- ${peer.minion.id} "${clip(peer.minion.name, 40)}" (${peer.minion.status})${touchedTag}${yieldTag}: no final reply`,
      );
    }
    return summaries;
  }
  private formatStillActive(ids: string[]): string {
    if (!ids.length) return '';
    const labels = ids.map(id => {
      const peer = this.actors.get(id);
      return peer ? `${id} "${clip(peer.minion.name, 30)}" (${peer.minion.status})` : id;
    });
    return `\n[Still active: ${labels.join(', ')} — call wait to await more or retire to cancel]`;
  }
  private emitWait(actor: Actor, pending: string[]): void {
    this.emit({ type: 'minion.wait', minionId: actor.minion.id, data: { pending, ...(actor.waitMode ? { mode: actor.waitMode } : {}) } });
  }
  private armWaitFor(actor: Actor, waitActors: Actor[], waitMode: WaitMode | undefined, prompt?: string, senderId?: string, forceAwaitNext = false): void {
    const pendingWait: string[] = [];
    const earlySettled: Actor[] = [];
    for (const target of waitActors) {
      if ((forceAwaitNext && target.minion.status !== 'retired') || ACTIVE_WAIT_STATUSES.has(target.minion.status)) pendingWait.push(target.minion.id);
      else earlySettled.push(target);
    }
    // A replacement prompt is not a report from a peer in the previous wait.
    clearWait(actor);
    if (prompt !== undefined && senderId !== undefined) this.enqueue(senderId, actor.minion.id, prompt);
    if (pendingWait.length && !(waitMode === 'any' && earlySettled.length > 0)) {
      actor.waitingFor = new Set(pendingWait);
      actor.waitTargets = [...earlySettled.map(t => t.minion.id), ...pendingWait];
      actor.waitReported = new Set();
      actor.waitMode = waitMode === 'any' ? 'any' : undefined;
      actor.minion.status = 'waiting';
      this.emitWait(actor, pendingWait);
      return;
    }
    const summaries = this.formatSettledReplies(earlySettled, actor.minion.id);
    const activeTag = this.formatStillActive(pendingWait);
    if (summaries.length) {
      this.enqueue('system', actor.minion.id, `Waited minions settled (final replies):\n${summaries.join('\n')}${activeTag}`);
    } else if (activeTag) {
      this.enqueue('system', actor.minion.id, activeTag.trimStart());
    }
  }
  private settleWaiter(waiter: Actor, fallbackDetail?: string): void {
    const targets = waiter.waitTargets ?? [];
    const reported = waiter.waitReported ?? new Set<string>();
    const mode: WaitMode = waiter.waitMode === 'any' ? 'any' : 'all';
    const unreported = targets
      .filter(id => !reported.has(id))
      .map(id => this.actors.get(id))
      .filter((peer): peer is Actor => Boolean(peer));
    const settledPeers = unreported.filter(peer => !ACTIVE_WAIT_STATUSES.has(peer.minion.status));
    const stillActiveIds = targets.filter(id => {
      if (reported.has(id)) return false;
      const peer = this.actors.get(id);
      return Boolean(peer && ACTIVE_WAIT_STATUSES.has(peer.minion.status));
    });
    const settledBy = [...new Set([...reported, ...settledPeers.map(peer => peer.minion.id)])];
    clearWait(waiter);
    if (waiter.minion.status === 'retired' || waiter.suspended) return;
    this.emit({
      type: 'wait.settled',
      minionId: waiter.minion.id,
      data: {
        settledBy,
        mode,
        ...(stillActiveIds.length ? { stillActive: stillActiveIds } : {}),
      },
    });
    const summaries = this.formatSettledReplies(settledPeers, waiter.minion.id);
    const activeTag = this.formatStillActive(stillActiveIds);
    if (summaries.length) {
      this.enqueue('system', waiter.minion.id, `Waited minions settled (final replies):\n${summaries.join('\n')}${activeTag}`);
      return;
    }
    if (activeTag) {
      this.enqueue('system', waiter.minion.id, activeTag.trimStart());
      return;
    }
    if (this.mail.pending(waiter.minion.id) === 0 && waiter.minion.status !== 'running') {
      this.enqueue('system', waiter.minion.id, `All waited minions settled${fallbackDetail ? ` (${fallbackDetail})` : ''}.${this.roster()}\nContinue with the next step.`);
    } else {
      if (waiter.minion.status === 'waiting') waiter.minion.status = 'queued';
      this.wakeup?.();
    }
  }
  private notifyWaiters(targetId: string, state: 'idle' | 'failed' | 'retired'): void {
    const targetActor = this.actors.get(targetId);
    const targetManagerId = targetActor ? this.manager(targetActor) : undefined;
    for (const waiter of this.actors.values()) {
      if (!waiter.waitingFor?.has(targetId)) continue;
      if (state === 'failed') {
        // Only wake the failed member's manager immediately; downstream waitFor peers stay asleep
        // while the manager retries, reconfigures, or retires the failed member.
        if (targetManagerId && waiter.minion.id !== targetManagerId) continue;
        clearWait(waiter);
        if (waiter.minion.status !== 'retired' && !waiter.suspended) {
          if (this.mail.pending(waiter.minion.id) === 0 && waiter.minion.status !== 'running') {
            this.enqueue('system', waiter.minion.id, `All waited minions settled (${targetId} is ${state}).${this.roster()}\nContinue with the next step.`);
          } else {
            if (waiter.minion.status === 'waiting') waiter.minion.status = 'queued';
            this.wakeup?.();
          }
        }
        continue;
      }
      waiter.waitingFor.delete(targetId);
      if (waiter.waitMode === 'any' || waiter.waitingFor.size === 0) {
        this.settleWaiter(waiter, `${targetId} is ${state}`);
      }
    }
  }
  /** Nearest live ancestor: failures go to whoever manages the minion, not always to the initial one. */
  private manager(actor: Actor): string {
    let id = actor.minion.parentId;
    while (id) {
      const parent = this.actors.get(id);
      if (!parent) break;
      if (parent.minion.status !== 'retired') return id;
      id = parent.minion.parentId;
    }
    return this.root;
  }
  /** Compact member summary so a deadlock notice is actionable without an extra org.list request. */
  private roster(): string {
    const members = [...this.actors.values()].filter(actor => actor.minion.id !== this.root && actor.minion.status !== 'retired');
    if (!members.length) return '';
    const lines = members.slice(0, 20).map(({ minion, suspended, waitingFor, lastYieldReason }) => {
      const pending = this.mail.pending(minion.id);
      const waitingInfo = waitingFor?.size ? `waiting on [${[...waitingFor].join(', ')}]` : '';
      const yieldInfo = lastYieldReason ? `paused (${lastYieldReason})` : '';
      const replyInfo = minion.note ? `last reply: ${clip(minion.note, 160)}` : 'no reply yet';
      const detail = suspended ? `error: ${clip(minion.lastError ?? '', 160)}` : waitingInfo || (yieldInfo ? `${yieldInfo}; ${replyInfo}` : replyInfo);
      return `- ${minion.id} "${clip(minion.name, 40)}" ${minion.status}${pending ? `, ${pending} queued` : ''}; ${detail}`;
    });
    if (members.length > 20) lines.push(`- ... ${members.length - 20} more (members)`);
    return `\nMembers:\n${lines.join('\n')}`;
  }
  private deadLetter(message: Message, reason: string): void {
    this.deadLetters.push({ message: structuredClone(message), reason });
    this.emit({ type: 'mailbox.dead_letter', minionId: message.to, data: { messageId: message.id, from: message.from, reason } });
  }
  private create(spec: MinionSpec, parentId?: string): Actor {
    const id = `minion-${this.nextId++}`;
    const minion: Minion = { ...structuredClone(spec), id, parentId, status: 'idle', history: [] };
    const actor: Actor = { minion, revision: 0 };
    this.actors.set(id, actor); this.mail.add(id); this.actorUsage.set(id, zeroUsage());
    return actor;
  }
  private buildSpawnData(
    actor: Actor,
    parentId: string | null,
    actorId: string | undefined,
    spec: Pick<MinionSpec, 'start' | 'waitMode' | 'initialMessage'>,
    waitForIds: string[],
  ): JsonObject {
    const contacts = this.mail.contacts(actor.minion.id);
    return {
      name: actor.minion.name,
      model: actor.minion.model,
      parentId,
      ...(parentId && actorId && parentId !== actorId ? { spawnedBy: actorId } : {}),
      capabilities: actor.minion.capabilities.map(g => ({
        name: g.name,
        delegable: g.delegable,
        ...(g.deferred ? { deferred: true } : {}),
      })),
      ...(actor.minion.writablePaths?.length ? { writablePaths: [...actor.minion.writablePaths] } : {}),
      ...(contacts.length ? { contacts } : {}),
      ...(spec.start === 'standby' ? { start: 'standby' } : {}),
      ...(waitForIds.length ? { waitFor: waitForIds, ...(spec.waitMode === 'any' ? { waitMode: 'any' } : {}) } : {}),
      ...(parentId === null && spec.initialMessage !== undefined ? { initialMessage: spec.initialMessage } : {}),
      ...(actor.minion.brief ? { briefPreview: actor.minion.brief.slice(0, 300) } : {}),
      instructionsPreview: actor.minion.instructions.slice(0, 500),
    };
  }
  private formatContacts(actorId: string): string {
    const contacts = this.mail.contacts(actorId).map(cid => {
      if (cid === USER_CONTACT_ID) return '"user"';
      const peer = this.actors.get(cid);
      return peer ? `${peer.minion.name} (${cid})` : cid;
    });
    return contacts.length ? ` Your contacts: ${contacts.join(', ')}.` : ' You have no connected contacts.';
  }
  private resolveActorId(ref: string): string {
    if (this.actors.has(ref)) return ref;
    const matches = [...this.actors.values()]
      .filter(actor => actor.minion.status !== 'retired' && actor.minion.name === ref)
      .map(actor => actor.minion.id);
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) throw new Error(`Ambiguous minion name "${ref}" (${matches.join(', ')}); use an explicit id`);
    const live = [...this.actors.values()]
      .filter(actor => actor.minion.status !== 'retired')
      .slice(0, 12)
      .map(actor => `${actor.minion.name} (${actor.minion.id})`);
    throw new Error(`Unknown minion: ${ref}${live.length ? `. Live members: ${live.join(', ')}` : ''}`);
  }
  private actor(ref: string): Actor {
    return this.actors.get(this.resolveActorId(ref))!;
  }
  private resolveContactEndpoint(actorId: string, ref: string): string {
    if (ref === USER_CONTACT_ID) {
      if (!this.mail.connected(actorId, USER_CONTACT_ID)) {
        throw new Error(`Actor ${actorId} is not connected to "${USER_CONTACT_ID}" and cannot share the user contact`);
      }
      return USER_CONTACT_ID;
    }
    return this.liveActor(ref).minion.id;
  }
  private liveActor(id: string): Actor {
    const actor = this.actor(id);
    if (actor.minion.status === 'retired') throw new Error(`Minion is retired: ${id}`);
    return actor;
  }
  private view(actor: Actor): Minion {
    return structuredClone({ ...actor.minion, contacts: this.mail.contacts(actor.minion.id) });
  }
  private authorize(id: string, capability: string): Actor {
    this.assertRunning();
    const actor = this.liveActor(id);
    actor.controller?.signal.throwIfAborted();
    this.registry.require(actor.minion.capabilities, capability);
    return actor;
  }
  private isManaged(actorId: string, targetId: string): boolean {
    let target: Actor | undefined = this.actor(targetId);
    while (target) {
      if (target.minion.id === actorId) return true;
      target = target.minion.parentId ? this.actors.get(target.minion.parentId) : undefined;
    }
    return false;
  }
  private managed(actorId: string, targetId: string): Actor {
    const target = this.liveActor(targetId);
    if (!this.isManaged(actorId, targetId)) throw new Error(`Minion is not managed by actor: ${targetId}`);
    return target;
  }
  private validateSpec(spec: MinionSpec): void {
    if (!spec.name?.trim() || !spec.model?.trim() || typeof spec.instructions !== 'string') {
      throw new Error('Minion requires a name, model and instructions');
    }
    if (spec.name.trim().toLowerCase() === USER_CONTACT_ID) {
      throw new Error(`Minion name "${USER_CONTACT_ID}" is reserved for the external user contact`);
    }
    if (spec.brief !== undefined && typeof spec.brief !== 'string') {
      throw new Error('Minion brief must be a string');
    }
    if (spec.writablePaths !== undefined) {
      if (!Array.isArray(spec.writablePaths) || spec.writablePaths.some(p => typeof p !== 'string' || !p.trim())) {
        throw new Error('Minion writablePaths must be an array of nonempty strings');
      }
    }
    if (spec.waitMode !== undefined && spec.waitMode !== 'all' && spec.waitMode !== 'any') {
      throw new Error(`Invalid waitMode "${String(spec.waitMode)}"; expected "all" or "any"`);
    }
    if (this.validModels && !this.validModels.has(spec.model)) {
      throw new Error(`Unknown model alias "${spec.model}". Configured aliases: ${[...this.validModels].join(', ')}`);
    }
    this.registry.validate(spec.capabilities);
  }
  private isWaiting(): boolean { return this.phase === 'waiting'; }
  private assertRunning(): void {
    if (this.phase !== 'running') throw new Error(`Runtime is ${this.phase}`);
  }
  private enqueue(from: string, to: string, content: string, metadata?: JsonObject): Message {
    if (typeof content !== 'string') throw new Error('Message content must be a string');
    const actor = this.liveActor(to);
    // A user-initiated direct message establishes the return path for this recipient only.
    // This is an external endpoint link, not a grant of tools or a peer connection.
    if (from === USER_CONTACT_ID && !this.mail.connected(to, USER_CONTACT_ID)) {
      this.mail.connect(to, USER_CONTACT_ID);
      this.emit({ type: 'mailbox.connect', minionId: to, data: { leftId: to, rightId: USER_CONTACT_ID } });
    }
    const message: Message = { id: `message-${this.nextMessage++}`, from, to, content, metadata, timestamp: new Date().toISOString() };
    this.mail.enqueue(message);
    // A new message is the explicit signal that ends a failure suspension.
    actor.suspended = false;
    if (actor.waitingFor) {
      // Keep org.wait intact for non-urgent system notices (like budget.warning while workers are still wrapping up)
      // so the coordinator doesn't wake prematurely before its awaited workers finish.
      if (from === 'user' || (from === 'system' && metadata?.keepWait !== true)) {
        clearWait(actor);
      } else if (actor.waitingFor.delete(from)) {
        actor.waitReported?.add(from);
        if (actor.waitMode === 'any' || actor.waitingFor.size === 0) {
          this.emit({ type: 'mailbox.send', minionId: from, data: { to, messageId: message.id, content, metadata } });
          this.settleWaiter(actor);
          return message;
        }
      }
    }
    if (actor.minion.status !== 'running') {
      actor.minion.status = (actor.waitingFor && actor.waitingFor.size > 0) ? 'waiting' : 'queued';
    }
    this.emit({ type: 'mailbox.send', minionId: from, data: { to, messageId: message.id, content, metadata } });
    this.wakeup?.();
    return message;
  }
  private abortActive(reason: string): void {
    for (const actor of this.actors.values()) actor.controller?.abort(reason);
  }
  /** Provider KV-cached input tokens cost ~0.1x and near-zero prefill compute; weight at 0.2x so warm multi-turn / prefix-cached teams are not penalized as uncached tokens while still bounding loops. */
  private static readonly CACHED_TOKEN_WEIGHT = 0.2;
  private budgetTokensOf(usage: Usage): number {
    const total = Number.isFinite(usage.totalTokens) && usage.totalTokens > 0 ? usage.totalTokens : 0;
    const rawCached = typeof usage.cachedInputTokens === 'number' && Number.isFinite(usage.cachedInputTokens) && usage.cachedInputTokens > 0
      ? usage.cachedInputTokens
      : 0;
    const cached = Math.min(rawCached, usage.inputTokens > 0 ? usage.inputTokens : total);
    if (cached <= 0) return total;
    return Math.max(0, total - cached) + Math.ceil(cached * Runtime.CACHED_TOKEN_WEIGHT);
  }
  private budgetTokens(): number {
    return this.budgetTokensOf(this.usage);
  }
  private addUsage(id: string, usage: Usage): void {
    const actor = this.actorUsage.get(id)!;
    const stepBudget = this.budgetTokensOf(usage);
    if (Number.isFinite(stepBudget) && stepBudget > 0) this.lastRequestTokens = stepBudget;
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens'] as const) {
      const amount = usage[key];
      if (Number.isFinite(amount) && amount >= 0) { this.usage[key] += amount; actor[key] += amount; }
    }
    for (const key of ['cachedInputTokens', 'cacheWriteInputTokens', 'reasoningTokens'] as const) {
      const amount = usage[key];
      if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) {
        this.usage[key] = (this.usage[key] ?? 0) + amount;
        actor[key] = (actor[key] ?? 0) + amount;
      }
    }
    this.checkBudget();
  }
  /** Soft token limit: warn the initial minion once, then drain at the limit instead of aborting in-flight steps. */
  private checkBudget(): void {
    const used = this.budgetTokens();
    const { maxTokens, warnTokens } = this.limits;
    const newlyExhausted = maxTokens > 0 && !this.tokensExhausted && used >= maxTokens;
    if (newlyExhausted) this.tokensExhausted = true;
    this.emit({
      type: 'budget.tokens',
      data: {
        used,
        warnTokens,
        maxTokens,
        rawTotalTokens: this.usage.totalTokens,
        exhausted: this.tokensExhausted,
      },
    });
    if (newlyExhausted) {
      this.wakeup?.();
    } else if (!this.tokenWarned && warnTokens > 0 && used >= warnTokens && (maxTokens === 0 || used < maxTokens)) {
      this.tokenWarned = true;
      this.emit({ type: 'budget.warning', data: { used, warnTokens, maxTokens } });
      if (this.phase === 'running') {
        const remaining = maxTokens > 0 ? maxTokens - used : 0;
        const critical = maxTokens > 0 && this.lastRequestTokens > 0 && remaining <= Math.ceil(this.lastRequestTokens * 1.5);
        const rootActor = this.actors.get(this.root);
        // If root stepped back (idle) after delegating org.complete to active/waiting delivery owner(s),
        // warn those delivery owners directly instead of waking root out of standby.
        const delegatedDeliverers = [...this.actors.values()].filter(actor =>
          actor.minion.id !== this.root
          && actor.minion.status !== 'retired'
          && !actor.suspended
          && ACTIVE_WAIT_STATUSES.has(actor.minion.status)
          && (
            (this.mail.connected(actor.minion.id, USER_CONTACT_ID) && actor.minion.capabilities.some(g => this.registry.resolveName(g.name) === 'send'))
            || actor.minion.capabilities.some(g => g.name === 'org.complete')
          ),
        );
        const deliveryTargets = (delegatedDeliverers.length > 0 && rootActor?.minion.status === 'idle')
          ? delegatedDeliverers
          : (rootActor && rootActor.minion.status !== 'retired' ? [rootActor] : []);
        const deliveryIds = new Set(deliveryTargets.map(actor => actor.minion.id));
        const notice = maxTokens <= 0
          ? `Token budget notice: ${used} tokens used (crossed soft warning threshold ${warnTokens}; no hard token cap). Converge cleanly when ready.`
          : critical
            ? `Token budget notice: ${used} of ${maxTokens} tokens used (${remaining} left; last step used ${this.lastRequestTokens}). Your next request is likely the FINAL model call before stop — send your final reply to "user" via send IN THIS SAME REPLY.`
            : `Token budget notice: ${used} of ${maxTokens} tokens used (${remaining} left). At the limit no new model requests start and the run stops. Wrap up now and send your final reply to "user" via send.`;
        for (const deliverer of deliveryTargets) {
          // If the deliverer is currently awaiting active peers, queue the notice without waking it prematurely;
          // active workers below are alerted immediately and the deliverer will see this notice the moment they settle.
          const keepWait = Boolean(deliverer.waitingFor && deliverer.waitingFor.size > 0);
          this.enqueue('system', deliverer.minion.id, notice, keepWait ? { keepWait: true } : undefined);
        }
        // Also alert active non-delivery workers so they stop extra polish loops and report back before the shared budget runs out.
        for (const actor of this.actors.values()) {
          if (!deliveryIds.has(actor.minion.id) && actor.minion.status === 'running') {
            const isAwaited = [...this.actors.values()].some(other =>
              other.minion.id !== actor.minion.id && other.minion.status !== 'retired' && other.waitingFor?.has(actor.minion.id),
            );
            const hasSend = actor.minion.capabilities.some(g => this.registry.resolveName(g.name) === 'send');
            const action = isAwaited || !hasSend
              ? 'reply concisely without tool calls to finish this wake'
              : 'report your result via send with yield:true';
            const workerNotice = maxTokens > 0
              ? `Token budget notice: ${used} of ${maxTokens} team tokens used (${remaining} left). Converge now and ${action}.`
              : `Token budget notice: ${used} team tokens used (soft warning threshold ${warnTokens}). Converge cleanly and ${action}.`;
            this.enqueue('system', actor.minion.id, workerNotice, { transientNotice: true });
          }
        }
      }
    }
  }
  private emit(event: RuntimeEvent): void {
    try { this.options.telemetry?.emit({ timestamp: new Date().toISOString(), ...event }); }
    catch { /* Observability must not crash or recursively emit into the scheduler. */ }
  }
  private buildStateSnapshot(): JsonObject {
    const preview = (message: Message) => ({ id: message.id, from: message.from, to: message.to, content: clip(message.content, 300) });
    const queued = [...this.actors.keys()].flatMap(id => this.mail.peek(id)).slice(0, 100).map(preview);
    const mailboxes = Object.fromEntries(
      [...this.actors.keys()]
        .map(id => [id, this.mail.peek(id)] as const)
        .filter(([, msgs]) => msgs.length > 0),
    );
    const waitStates = Object.fromEntries(
      [...this.actors.entries()]
        .filter(([, a]) => a.waitingFor && a.waitingFor.size > 0)
        .map(([id, a]) => [id, {
          waitingFor: [...a.waitingFor!],
          ...(a.waitTargets ? { waitTargets: [...a.waitTargets] } : {}),
          ...(a.waitReported?.size ? { waitReported: [...a.waitReported] } : {}),
          ...(a.waitMode === 'any' ? { waitMode: 'any' } : {}),
        }]),
    );
    const touchedByMinion = Object.fromEntries(
      [...this.actors.keys()]
        .map(id => [id, this.filesOf(id)] as const)
        .filter(([, files]) => files.length > 0),
    );
    const lastReplies = Object.fromEntries(
      [...this.actors.entries()]
        .filter(([, a]) => Boolean(a.lastReply || a.lastSentSummary || a.lastYieldReason))
        .map(([id, a]) => [id, {
          ...(a.lastReply ? { reply: a.lastReply } : {}),
          ...(a.lastSentSummary ? { sentSummary: a.lastSentSummary } : {}),
          ...(a.lastYieldReason ? { yieldReason: a.lastYieldReason } : {}),
          delivered: !a.replyRecipients || a.replyRecipients.size > 0,
          ...(a.replyRecipients?.size ? { recipients: [...a.replyRecipients] } : {}),
        }]),
    );
    const effectiveGate = this.mergedGate();
    const persistScopedGates = this.gatesByOwner.size > 1 || (this.gatesByOwner.size === 1 && !this.gatesByOwner.has(this.root));
    return {
      rootId: this.root, status: this.phase, ...(this.goal ? { goal: this.goal } : {}), minions: this.list(), turns: this.turns,
      nextId: this.nextId, nextMessage: this.nextMessage,
      usage: { ...this.usage }, usageByMinion: Object.fromEntries([...this.actorUsage].map(([id, usage]) => [id, { ...usage }])),
      pendingMessages: Object.fromEntries([...this.actors.keys()].map(id => [id, this.mail.pending(id)])),
      queuedMessages: queued,
      ...(Object.keys(mailboxes).length ? { mailboxes } : {}),
      ...(Object.keys(waitStates).length ? { waitStates } : {}),
      ...(Object.keys(touchedByMinion).length ? { touchedByMinion } : {}),
      ...(Object.keys(lastReplies).length ? { lastReplies } : {}),
      ...(effectiveGate ? { acceptanceGate: effectiveGate } : {}),
      ...(persistScopedGates ? { acceptanceGatesByOwner: Object.fromEntries([...this.gatesByOwner.entries()].map(([k, g]) => [k, structuredClone(g)])) } : {}),
      deadLetters: this.deadLetters.map(({ message, reason }) => ({ ...preview(message), reason })),
      limits: { ...this.limits }, budget: { tokenWarned: this.tokenWarned, tokensExhausted: this.tokensExhausted, budgetTokens: this.budgetTokens() },
      deadlockWakeups: this.deadlockWakeups,
      ...(this.askingActor ? { askingActor: this.askingActor } : {}),
      ...(this.askingActors.length > 1 ? { askingActors: [...this.askingActors] } : {}),
      ...(this.interrupted.size ? { interrupted: [...this.interrupted] } : {}),
      ...(this.lastUserResponder ? { lastUserResponder: this.lastUserResponder } : {}),
      ...(this.userMessages.length ? { userMessages: structuredClone(this.userMessages) } : {}),
      output: this.output, question: this.question, reason: this.reason,
    };
  }
  /** Coalesce bursts of synchronous/in-flight state mutations so only the latest snapshot is serialized & flushed. */
  private changed(): void {
    if (!this.options.persistState) return;
    this.persistDirty = true;
    if (this.persistScheduled) return;
    this.persistScheduled = true;
    this.persistence = this.persistence.then(async () => {
      try {
        while (this.persistDirty) {
          this.persistDirty = false;
          const state = this.buildStateSnapshot();
          await this.options.persistState!(state);
        }
      } finally {
        this.persistScheduled = false;
      }
    }).catch(error => {
      this.persistDirty = false;
      this.persistScheduled = false;
      this.emit({ type: 'runtime.persistence_error', data: { error: errorText(error) } });
      this.phase = 'stopped'; this.reason = `persistence error: ${errorText(error)}`;
      this.abortActive(this.reason);
    });
  }
  private result(): RuntimeResult {
    return { status: this.phase === 'running' ? 'stopped' : this.phase, output: this.output,
      question: this.question, reason: this.reason, turns: this.turns, usage: { ...this.usage } };
  }
}
