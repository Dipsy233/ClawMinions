import { CapabilityRegistry } from '../capability/index.js';
import { Mailboxes } from '../mailbox/index.js';
import type {
  ChatMessage, JsonObject, Message, Minion, MinionSpec, RetireResult, RuntimeEvent, RuntimeLimits,
  RuntimeOptions, RuntimePort, RuntimeResult, Usage,
} from '../types/index.js';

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
};
const zeroUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
const defaults: Omit<Required<RuntimeLimits>, 'warnTokens'> = {
  maxMinions: 32, maxConcurrent: 4, maxTurns: 100, maxTokens: 250_000, maxDeadlockWakeups: 1,
};
const ACTIVE_WAIT_STATUSES = new Set(['running', 'queued', 'waiting']);
/** Hand-backs of the same message after failed wakes before it becomes a dead letter. */
const MAX_DELIVERY_ATTEMPTS = 3;
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
const clip = (text: string, size: number): string => text.length > size ? `${text.slice(0, size)}…` : text;

/** Thin event-driven scheduler. All effects are supplied through replaceable ports. */
export class Runtime implements RuntimePort {
  private readonly registry: CapabilityRegistry;
  private readonly mail = new Mailboxes();
  private readonly actors = new Map<string, Actor>();
  private readonly active = new Map<string, Promise<void>>();
  private readonly limits: Required<RuntimeLimits>;
  private readonly validModels?: Set<string>;
  private readonly usage = zeroUsage();
  private readonly actorUsage = new Map<string, Usage>();
  private readonly deliveryAttempts = new Map<string, number>();
  private readonly deadLetters: Array<{ message: Message; reason: string }> = [];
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
  private output?: string;
  private question?: string;
  private askingActor?: string;
  private reason?: string;
  private driving?: Promise<RuntimeResult>;
  private wakeup?: () => void;
  private persistence: Promise<void> = Promise.resolve();

  constructor(private readonly options: RuntimeOptions) {
    this.registry = new CapabilityRegistry(options.capabilities);
    if (options.validModels?.length) this.validModels = new Set(options.validModels);
    const supplied = Object.fromEntries(Object.entries(options.limits ?? {}).filter(([, value]) => value !== undefined));
    const merged = { ...defaults, ...supplied } as Omit<Required<RuntimeLimits>, 'warnTokens'> & { warnTokens?: number };
    this.limits = { ...merged, warnTokens: merged.warnTokens ?? Math.floor(merged.maxTokens * 0.8) };
    for (const [key, value] of Object.entries(this.limits)) {
      const minimum = key === 'maxDeadlockWakeups' || key === 'warnTokens' ? 0 : 1;
      if (!Number.isFinite(value) || !Number.isInteger(value) || value < minimum) {
        throw new Error(`Invalid runtime limit ${key}: ${value}`);
      }
    }
  }

  get rootId(): string { return this.root; }
  list(): Minion[] { return [...this.actors.values()].map(actor => this.view(actor)); }
  get(id: string): Minion { return this.view(this.actor(id)); }

  async start(spec: MinionSpec): Promise<Minion> {
    if (this.root) throw new Error('Runtime has already started');
    this.assertRunning();
    this.validateSpec(spec);
    if (spec.contacts?.length) throw new Error('Initial minion cannot have unknown contacts');
    const actor = this.create(spec);
    this.root = actor.minion.id;
    this.enqueue('user', this.root, spec.initialMessage ?? 'Begin the task described in your instructions.');
    this.emit({ type: 'runtime.start', minionId: this.root });
    this.changed();
    await this.persistence;
    return this.view(actor);
  }

  async spawn(actorId: string, spec: MinionSpec): Promise<Minion> {
    const parent = this.authorize(actorId, 'org.spawn');
    if (this.tokensExhausted) throw new Error('Token budget exhausted; no new minions can run');
    this.validateSpec(spec);
    this.registry.assertDelegable(parent.minion.capabilities, spec.capabilities);
    if (this.actors.size >= this.limits.maxMinions) {
      this.emit({ type: 'budget.minions', minionId: actorId });
      throw new Error(`Minion budget exhausted (${this.limits.maxMinions})`);
    }
    for (const contact of spec.contacts ?? []) this.liveActor(contact);
    const child = this.create(spec, actorId);
    this.mail.connect(actorId, child.minion.id);
    for (const contact of spec.contacts ?? []) this.mail.connect(child.minion.id, contact);
    this.enqueue(actorId, child.minion.id, spec.initialMessage ?? 'Begin the task described in your instructions.');
    this.emit({ type: 'minion.spawn', minionId: child.minion.id, model: spec.model, data: { parentId: actorId } });
    this.changed();
    await this.persistence;
    return this.view(child);
  }

  async configure(actorId: string, targetId: string, patch: Partial<MinionSpec>): Promise<Minion> {
    const actor = this.authorize(actorId, 'org.configure');
    const target = this.managed(actorId, targetId);
    if (patch.capabilities) this.registry.assertDelegable(actor.minion.capabilities, patch.capabilities);
    const spec = { ...target.minion, ...patch };
    this.validateSpec(spec);
    for (const contact of patch.contacts ?? []) this.liveActor(contact);
    // Only declared specification fields may change; never spread untrusted ID/status/history.
    for (const key of ['name', 'instructions', 'model', 'capabilities', 'initialMessage', 'metadata'] as const) {
      if (patch[key] !== undefined) Object.assign(target.minion, { [key]: structuredClone(patch[key]) });
    }
    if (patch.contacts) this.mail.replaceContacts(targetId, patch.contacts);
    this.emit({ type: 'minion.configure', minionId: targetId, data: { actorId, fields: Object.keys(patch) } });
    this.changed();
    await this.persistence;
    return this.view(target);
  }

  async retire(actorId: string, targetId: string): Promise<RetireResult> {
    this.authorize(actorId, 'org.retire');
    const target = this.managed(actorId, targetId);
    // Queued and in-progress work is returned to the retiring manager (and recorded) instead of vanishing.
    const undelivered = this.mail.drain(targetId);
    const inProgress = structuredClone(target.claimed ?? []);
    for (const message of inProgress) this.deadLetter(message, `recipient ${targetId} retired mid-wake`);
    for (const message of undelivered) this.deadLetter(message, `recipient ${targetId} retired`);
    target.minion.status = 'retired';
    target.suspended = false;
    target.waitingFor = undefined;
    target.revision++;
    target.controller?.abort('retired');
    this.mail.remove(targetId);
    this.notifyWaiters(targetId, 'retired');
    this.emit({ type: 'minion.retire', minionId: targetId, data: { actorId, undelivered: undelivered.length, inProgress: inProgress.length } });
    if (targetId === this.root) this.stop('root retired');
    this.changed();
    await this.persistence;
    return { undelivered, inProgress };
  }

  connect(actorId: string, leftId: string, rightId: string): void {
    this.authorize(actorId, 'org.connect');
    this.liveActor(leftId); this.liveActor(rightId);
    if (!this.isManaged(actorId, leftId) && !this.isManaged(actorId, rightId)) {
      throw new Error('Actor must manage at least one connection endpoint');
    }
    this.mail.connect(leftId, rightId);
    this.emit({ type: 'mailbox.connect', minionId: actorId, data: { leftId, rightId } });
    this.changed();
  }

  send(fromId: string, toId: string, content: string, metadata?: JsonObject, options?: { yield?: boolean }): void {
    const sender = this.authorize(fromId, 'org.send');
    this.liveActor(toId);
    if (!this.mail.connected(fromId, toId)) throw new Error(`Minions are not connected: ${fromId}, ${toId}`);
    this.enqueue(fromId, toId, content, metadata);
    if (options?.yield === true) sender.wakeYield = 'sent_and_yielded';
    this.changed();
  }

  wait(actorId: string, minionIds?: string[]): { waiting: boolean; pending: string[] } {
    const actor = this.authorize(actorId, 'org.wait');
    const targets = minionIds !== undefined
      ? minionIds
      : [...this.actors.values()]
          .filter(other => other.minion.parentId === actorId && ACTIVE_WAIT_STATUSES.has(other.minion.status))
          .map(other => other.minion.id);
    const pending: string[] = [];
    for (const targetId of targets) {
      if (targetId === actorId) continue;
      const target = this.actor(targetId);
      if (ACTIVE_WAIT_STATUSES.has(target.minion.status)) {
        pending.push(targetId);
      }
    }
    if (!pending.length) {
      actor.waitingFor = undefined;
      return { waiting: false, pending: [] };
    }
    actor.waitingFor = new Set(pending);
    actor.wakeYield = 'waiting_for_peers';
    this.emit({ type: 'minion.wait', minionId: actorId, data: { pending } });
    this.changed();
    return { waiting: true, pending };
  }

  askUser(actorId: string, question: string): void {
    this.authorize(actorId, 'org.ask_user');
    if (!question.trim()) throw new Error('Question must not be empty');
    this.phase = 'waiting'; this.question = question; this.askingActor = actorId;
    this.emit({ type: 'user.question', minionId: actorId, data: { question } });
    for (const actor of this.actors.values()) {
      if (actor.controller && actor.minion.id !== actorId) this.interrupted.add(actor.minion.id);
    }
    this.abortActive('waiting for user');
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
    this.authorize(actorId, 'org.restore');
    const target = this.managed(actorId, targetId);
    target.revision++;
    target.waitingFor = undefined;
    target.minion.history = [];
    for (const message of this.mail.drain(targetId)) this.deadLetter(message, 'discarded by history reset');
    target.controller?.abort('history reset');
    this.enqueue('system', targetId, `History reset after restore. Lesson: ${lesson}`);
    this.emit({ type: 'history.reset', minionId: targetId, data: { actorId, lesson } });
    this.changed();
  }

  run(): Promise<RuntimeResult> {
    if (!this.root) return Promise.reject(new Error('Call start before run'));
    if (this.driving) return this.driving;
    this.driving = this.drive().finally(() => { this.driving = undefined; });
    return this.driving;
  }

  async resume(content: string): Promise<RuntimeResult> {
    if (this.phase !== 'waiting' || !this.askingActor) throw new Error('Runtime is not waiting for user input');
    // Finish cancelling old wakes before opening a new generation.
    if (this.driving) await this.driving;
    const recipient = this.askingActor;
    this.liveActor(recipient);
    this.phase = 'running'; this.question = undefined; this.askingActor = undefined;
    this.deadlockWakeups = 0;
    this.enqueue('user', recipient, content);
    // Minions cut off by the pause keep their history but would otherwise sleep forever.
    for (const id of this.interrupted) {
      const actor = this.actors.get(id);
      if (id !== recipient && actor && actor.minion.status !== 'retired' && !actor.suspended && !this.mail.pending(id)) {
        this.enqueue('system', id, 'Your previous wake was interrupted while the user was asked a question. Continue your task from where it stopped.');
      }
    }
    this.interrupted.clear();
    this.emit({ type: 'user.resume', minionId: recipient });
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
        const ready = [...this.actors.values()].filter(actor => this.schedulable(actor) && !this.active.has(actor.minion.id));
        for (const actor of ready) {
          if (this.phase !== 'running' || this.tokensExhausted || this.active.size >= this.limits.maxConcurrent) break;
          if (this.turns >= this.limits.maxTurns) break;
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
      if (this.turns >= this.limits.maxTurns) { this.stop('maxTurns'); break; }
      if ([...this.actors.values()].some(actor => this.schedulable(actor))) continue;
      if (this.deadlockWakeups >= this.limits.maxDeadlockWakeups) { this.stop('deadlock'); break; }
      this.deadlockWakeups++;
      this.emit({ type: 'runtime.deadlock', minionId: this.root, data: { wakeup: this.deadlockWakeups } });
      this.enqueue('system', this.root, `All minions are idle and the task has not been delivered.${this.roster()}\nResolve it (message, reconfigure or retire members), ask the user if needed, or deliver the result.`);
      this.changed();
    }
    await Promise.all(this.active.values());
    await this.persistence;
    return this.result();
  }

  private async execute(actor: Actor): Promise<void> {
    if (this.phase !== 'running' || actor.minion.status === 'retired') return;
    const id = actor.minion.id;
    const messages = this.mail.drain(id);
    const revision = actor.revision;
    const controller = new AbortController();
    actor.controller = controller;
    actor.claimed = messages;
    actor.wakeYield = undefined;
    actor.waitingFor = undefined;
    actor.minion.status = 'running';
    const started = Date.now();
    this.emit({ type: 'minion.wake', minionId: id, model: actor.minion.model, data: { messages: messages.length, concurrent: this.active.size } });
    this.changed();
    let modelUsageReported = false;
    let responsesAfterLimit = 0;
    const emitFromRunner = (event: RuntimeEvent): void => {
      if (event.type === 'model.complete' && event.usage) {
        modelUsageReported = true;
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
        checkpoint: (history: ChatMessage[], text?: string): void => {
          if (!current()) return;
          actor.minion.history = structuredClone(history);
          if (text !== undefined) actor.minion.note = clip(text, 240);
          runtime.changed();
        },
        teamSummary: (): string | undefined => {
          const peers = [...runtime.actors.values()].filter(other => other.minion.id !== id && other.minion.status !== 'retired');
          if (!peers.length) return undefined;
          const items = peers.slice(0, 12).map(({ minion }) => {
            const pending = runtime.mail.pending(minion.id);
            return `${minion.id} "${clip(minion.name, 30)}" (${minion.status}${pending ? `, ${pending} queued` : ''})`;
          });
          if (peers.length > 12) items.push(`+${peers.length - 12} more`);
          return items.join(', ');
        },
        ...(this.validModels ? { availableModels: [...this.validModels] } : {}),
        invoke: async (name: string, args: JsonObject): Promise<unknown> => {
          controller.signal.throwIfAborted();
          this.assertRunning();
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
        if (result.text !== undefined) actor.minion.note = clip(result.text, 240);
        if (result.error !== undefined && !controller.signal.aborted) failure = { error: result.error, handBack: [] };
        else if (result.error === undefined) delete actor.minion.lastError;
      }
      this.emit({ type: 'minion.turn', minionId: id, model: actor.minion.model, durationMs: Date.now() - started, usage: result.usage });
    } catch (error) {
      // A throwing runner committed no history, so its messages are handed back rather than lost.
      if (!controller.signal.aborted) failure = { error: errorText(error), handBack: current() ? messages : [] };
      else if (this.isWaiting() && id !== this.askingActor && current()) this.mail.requeue(id, messages);
    } finally {
      if (actor.controller === controller) { actor.controller = undefined; actor.claimed = undefined; actor.wakeYield = undefined; }
      if (failure) this.fail(actor, failure.error, failure.handBack);
      if (actor.minion.status !== 'retired') {
        actor.minion.status = actor.suspended
          ? 'failed'
          : this.isWaitingOnPeers(actor)
            ? 'waiting'
            : this.mail.pending(id) ? 'queued' : 'idle';
        if (actor.minion.status === 'failed') this.notifyWaiters(id, 'failed');
        else if (actor.minion.status === 'idle') this.notifyWaiters(id, 'idle');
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
    this.enqueue('system', this.manager(actor), `Minion ${id} (${clip(actor.minion.name, 60)}) failed: ${clip(error, 600)}\nIts history is kept.${queued} It sleeps until it receives a new message. Options: message it to retry, change its model with org.configure first, or org.retire it (returns its unfinished messages) and reassign the work.`);
  }

  private isWaitingOnPeers(actor: Actor): boolean {
    return Boolean(actor.waitingFor && actor.waitingFor.size > 0);
  }
  private schedulable(actor: Actor): boolean {
    return actor.minion.status !== 'retired' && !actor.suspended && !this.isWaitingOnPeers(actor) && this.mail.pending(actor.minion.id) > 0;
  }
  private notifyWaiters(targetId: string, state: 'idle' | 'failed' | 'retired'): void {
    for (const waiter of this.actors.values()) {
      if (!waiter.waitingFor?.has(targetId)) continue;
      if (state === 'failed') waiter.waitingFor = undefined;
      else {
        waiter.waitingFor.delete(targetId);
        if (waiter.waitingFor.size === 0) waiter.waitingFor = undefined;
      }
      if (!waiter.waitingFor && waiter.minion.status !== 'retired' && !waiter.suspended) {
        if (this.mail.pending(waiter.minion.id) === 0 && waiter.minion.status !== 'running') {
          this.enqueue('system', waiter.minion.id, `All waited minions settled (${targetId} is ${state}).${this.roster()}\nContinue with the next step.`);
        } else {
          if (waiter.minion.status === 'waiting') waiter.minion.status = 'queued';
          this.wakeup?.();
        }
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
    const lines = members.slice(0, 20).map(({ minion, suspended, waitingFor }) => {
      const pending = this.mail.pending(minion.id);
      const waitingInfo = waitingFor?.size ? `waiting on [${[...waitingFor].join(', ')}]` : '';
      const detail = suspended ? `error: ${clip(minion.lastError ?? '', 160)}` : waitingInfo || (minion.note ? `last reply: ${clip(minion.note, 160)}` : 'no reply yet');
      return `- ${minion.id} "${clip(minion.name, 40)}" ${minion.status}${pending ? `, ${pending} queued` : ''}; ${detail}`;
    });
    if (members.length > 20) lines.push(`- ... ${members.length - 20} more (org.list)`);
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
  private actor(id: string): Actor {
    const actor = this.actors.get(id);
    if (!actor) throw new Error(`Unknown minion: ${id}`);
    return actor;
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
    if (this.validModels && !this.validModels.has(spec.model)) {
      throw new Error(`Unknown model alias "${spec.model}". Configured aliases: ${[...this.validModels].join(', ')}`);
    }
    this.registry.validate(spec.capabilities);
  }
  private isWaiting(): boolean { return this.phase === 'waiting'; }
  private assertRunning(): void {
    if (this.phase !== 'running') throw new Error(`Runtime is ${this.phase}`);
  }
  private enqueue(from: string, to: string, content: string, metadata?: JsonObject): void {
    if (typeof content !== 'string') throw new Error('Message content must be a string');
    const actor = this.liveActor(to);
    const message: Message = { id: `message-${this.nextMessage++}`, from, to, content, metadata, timestamp: new Date().toISOString() };
    this.mail.enqueue(message);
    // A new message is the explicit signal that ends a failure suspension.
    actor.suspended = false;
    if (actor.waitingFor) {
      // Keep org.wait intact for non-urgent system notices (like budget.warning while workers are still wrapping up)
      // so the coordinator doesn't wake prematurely before its awaited workers finish.
      if (from === 'user' || (from === 'system' && metadata?.keepWait !== true)) actor.waitingFor = undefined;
      else if (actor.waitingFor.delete(from) && actor.waitingFor.size === 0) actor.waitingFor = undefined;
    }
    if (actor.minion.status !== 'running') {
      actor.minion.status = (actor.waitingFor && actor.waitingFor.size > 0) ? 'waiting' : 'queued';
    }
    this.emit({ type: 'mailbox.send', minionId: from, data: { to, messageId: message.id, content, metadata } });
    this.wakeup?.();
  }
  private abortActive(reason: string): void {
    for (const actor of this.actors.values()) actor.controller?.abort(reason);
  }
  private addUsage(id: string, usage: Usage): void {
    const actor = this.actorUsage.get(id)!;
    if (Number.isFinite(usage.totalTokens) && usage.totalTokens > 0) this.lastRequestTokens = usage.totalTokens;
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens'] as const) {
      const amount = usage[key];
      if (Number.isFinite(amount) && amount >= 0) { this.usage[key] += amount; actor[key] += amount; }
    }
    this.checkBudget();
  }
  /** Soft token limit: warn the initial minion once, then drain at the limit instead of aborting in-flight steps. */
  private checkBudget(): void {
    const used = this.usage.totalTokens;
    const { maxTokens, warnTokens } = this.limits;
    if (!this.tokensExhausted && used >= maxTokens) {
      this.tokensExhausted = true;
      this.emit({ type: 'budget.tokens', data: { used, maxTokens } });
      this.wakeup?.();
    } else if (!this.tokenWarned && warnTokens > 0 && used >= warnTokens && used < maxTokens) {
      this.tokenWarned = true;
      this.emit({ type: 'budget.warning', data: { used, warnTokens, maxTokens } });
      if (this.phase === 'running') {
        const remaining = maxTokens - used;
        const critical = this.lastRequestTokens > 0 && remaining <= Math.ceil(this.lastRequestTokens * 1.5);
        const rootActor = this.actors.get(this.root);
        if (rootActor && rootActor.minion.status !== 'retired') {
          const notice = critical
            ? `Token budget notice: ${used} of ${maxTokens} tokens used (${remaining} left; last step used ${this.lastRequestTokens}). Your next request is likely the FINAL model call before stop — call org.complete IN THIS SAME REPLY (you may batch a final workspace.write right before org.complete; tools execute in order).`
            : `Token budget notice: ${used} of ${maxTokens} tokens used (${remaining} left). At the limit no new model requests start and the run stops. Wrap up now: deliver the result, or an honest partial result, with org.complete (batch final write + org.complete in one reply when ready).`;
          // If root is currently awaiting active workers via org.wait, queue the notice without waking it prematurely;
          // active workers below are alerted immediately and root will see this notice the moment they settle.
          const keepWait = Boolean(rootActor.waitingFor && rootActor.waitingFor.size > 0);
          this.enqueue('system', this.root, notice, keepWait ? { keepWait: true } : undefined);
        }
        // Also alert active workers so they stop extra polish loops and report back before the shared budget runs out.
        for (const actor of this.actors.values()) {
          if (actor.minion.id !== this.root && actor.minion.status === 'running') {
            const hasSend = actor.minion.capabilities.some(g => g.name === 'org.send');
            const action = hasSend ? 'report your result via org.send with yield:true' : 'reply concisely without tool calls to finish this wake';
            this.enqueue('system', actor.minion.id, `Token budget notice: ${used} of ${maxTokens} team tokens used (${remaining} left). Wrap up now and ${action} without extra checks.`);
          }
        }
      }
    }
  }
  private emit(event: RuntimeEvent): void {
    try { this.options.telemetry?.emit({ timestamp: new Date().toISOString(), ...event }); }
    catch { /* Observability must not crash or recursively emit into the scheduler. */ }
  }
  private changed(): void {
    if (!this.options.persistState) return;
    const preview = (message: Message) => ({ id: message.id, from: message.from, to: message.to, content: clip(message.content, 300) });
    const queued = [...this.actors.keys()].flatMap(id => this.mail.peek(id)).slice(0, 100).map(preview);
    const state: JsonObject = {
      rootId: this.root, status: this.phase, minions: this.list(), turns: this.turns,
      usage: { ...this.usage }, usageByMinion: Object.fromEntries([...this.actorUsage].map(([id, usage]) => [id, { ...usage }])),
      pendingMessages: Object.fromEntries([...this.actors.keys()].map(id => [id, this.mail.pending(id)])),
      queuedMessages: queued,
      deadLetters: this.deadLetters.map(({ message, reason }) => ({ ...preview(message), reason })),
      limits: { ...this.limits }, budget: { tokenWarned: this.tokenWarned, tokensExhausted: this.tokensExhausted },
      deadlockWakeups: this.deadlockWakeups,
      output: this.output, question: this.question, reason: this.reason,
    };
    this.persistence = this.persistence.then(() => this.options.persistState!(state)).catch(error => {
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
