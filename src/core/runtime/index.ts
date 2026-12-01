import { CapabilityRegistry } from '../capability/index.js';
import { Mailboxes } from '../mailbox/index.js';
import type {
  JsonObject, Message, Minion, MinionSpec, RuntimeEvent, RuntimeLimits,
  RuntimeOptions, RuntimePort, RuntimeResult, Usage,
} from '../types/index.js';

type Actor = { minion: Minion; revision: number; controller?: AbortController };
const zeroUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
const defaults: Required<RuntimeLimits> = {
  maxMinions: 32, maxConcurrent: 4, maxTurns: 100, maxTokens: 100_000, maxDeadlockWakeups: 1,
};
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Thin event-driven scheduler. All effects are supplied through replaceable ports. */
export class Runtime implements RuntimePort {
  private readonly registry: CapabilityRegistry;
  private readonly mail = new Mailboxes();
  private readonly actors = new Map<string, Actor>();
  private readonly active = new Map<string, Promise<void>>();
  private readonly limits: Required<RuntimeLimits>;
  private readonly usage = zeroUsage();
  private readonly actorUsage = new Map<string, Usage>();
  private root = '';
  private nextId = 0;
  private nextMessage = 0;
  private turns = 0;
  private deadlockWakeups = 0;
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
    this.limits = { ...defaults, ...options.limits };
    for (const [key, value] of Object.entries(this.limits)) {
      if (!Number.isFinite(value) || !Number.isInteger(value) || value < (key === 'maxDeadlockWakeups' ? 0 : 1)) {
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

  async retire(actorId: string, targetId: string): Promise<void> {
    this.authorize(actorId, 'org.retire');
    const target = this.managed(actorId, targetId);
    target.minion.status = 'retired';
    target.revision++;
    target.controller?.abort('retired');
    this.mail.remove(targetId);
    this.emit({ type: 'minion.retire', minionId: targetId, data: { actorId } });
    if (targetId === this.root) this.stop('root retired');
    this.changed();
    await this.persistence;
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

  send(fromId: string, toId: string, content: string, metadata?: JsonObject): void {
    this.authorize(fromId, 'org.send');
    this.liveActor(toId);
    if (!this.mail.connected(fromId, toId)) throw new Error(`Minions are not connected: ${fromId}, ${toId}`);
    this.enqueue(fromId, toId, content, metadata);
    this.changed();
  }

  askUser(actorId: string, question: string): void {
    this.authorize(actorId, 'org.ask_user');
    if (!question.trim()) throw new Error('Question must not be empty');
    this.phase = 'waiting'; this.question = question; this.askingActor = actorId;
    this.emit({ type: 'user.question', minionId: actorId, data: { question } });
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
    target.minion.history = [];
    this.mail.drain(targetId);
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
      if (this.usage.totalTokens >= this.limits.maxTokens) { this.stop('maxTokens'); break; }
      const ready = [...this.actors.values()].filter(actor =>
        actor.minion.status !== 'retired' && !this.active.has(actor.minion.id) && this.mail.pending(actor.minion.id));
      for (const actor of ready) {
        if (this.phase !== 'running' || this.active.size >= this.limits.maxConcurrent) break;
        if (this.turns >= this.limits.maxTurns) break;
        this.turns++;
        const id = actor.minion.id;
        // Defer execution until the active slot is registered (self-send remains nonreentrant).
        const task = Promise.resolve().then(() => this.execute(actor)).finally(() => { this.active.delete(id); });
        this.active.set(id, task);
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
      if (this.turns >= this.limits.maxTurns) { this.stop('maxTurns'); break; }
      if ([...this.actors.values()].some(actor => this.mail.pending(actor.minion.id))) continue;
      if (this.deadlockWakeups >= this.limits.maxDeadlockWakeups) { this.stop('deadlock'); break; }
      this.deadlockWakeups++;
      this.emit({ type: 'runtime.deadlock', minionId: this.root, data: { wakeup: this.deadlockWakeups } });
      this.enqueue('system', this.root, 'All minions are idle and the task has not been delivered. Resolve the deadlock, ask the user if needed, or deliver the result.');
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
    actor.minion.status = 'running';
    const started = Date.now();
    this.emit({ type: 'minion.wake', minionId: id, model: actor.minion.model, data: { messages: messages.length, concurrent: this.active.size } });
    this.changed();
    let modelUsageReported = false;
    const emitFromRunner = (event: RuntimeEvent): void => {
      if (event.type === 'model.complete' && event.usage) {
        modelUsageReported = true;
        this.addUsage(id, event.usage);
        this.changed();
        if (this.usage.totalTokens >= this.limits.maxTokens && this.phase === 'running') this.stop('maxTokens');
      }
      this.emit({ model: actor.minion.model, ...event, minionId: id });
    };
    try {
      const runtime = this;
      const context = {
        get minion() { return runtime.view(actor); },
        messages, history: structuredClone(actor.minion.history),
        get capabilities() { return runtime.registry.definitions(actor.minion.capabilities); },
        workspace: this.options.workspace,
        signal: controller.signal,
        emit: emitFromRunner,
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
      if (revision === actor.revision && actor.minion.status !== 'retired') {
        actor.minion.history = result.history ? structuredClone(result.history) : [
          ...actor.minion.history,
          ...messages.map(message => ({ role: 'user' as const, content: `[${message.from}] ${message.content}` })),
          ...(result.text === undefined ? [] : [{ role: 'assistant' as const, content: result.text }]),
        ];
      }
      this.emit({ type: 'minion.turn', minionId: id, model: actor.minion.model, durationMs: Date.now() - started, usage: result.usage });
    } catch (error) {
      if (!controller.signal.aborted) {
        this.emit({ type: 'minion.error', minionId: id, data: { error: errorText(error) } });
        if (id === this.root) this.stop(`runner error: ${errorText(error)}`);
        else if (this.phase === 'running') this.enqueue('system', this.root, `Minion ${id} failed: ${errorText(error)}`);
      } else if (this.isWaiting() && id !== this.askingActor && revision === actor.revision && actor.minion.status !== 'retired') {
        for (const message of messages) this.mail.enqueue(message);
      }
    } finally {
      if (actor.controller === controller) actor.controller = undefined;
      if (actor.minion.status !== 'retired') actor.minion.status = this.mail.pending(id) ? 'queued' : 'idle';
      this.emit({ type: 'minion.sleep', minionId: id, durationMs: Date.now() - started });
      this.changed();
    }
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
    this.registry.validate(spec.capabilities);
  }
  private isWaiting(): boolean { return this.phase === 'waiting'; }
  private assertRunning(): void {
    if (this.phase !== 'running') throw new Error(`Runtime is ${this.phase}`);
  }
  private enqueue(from: string, to: string, content: string, metadata?: JsonObject): void {
    if (typeof content !== 'string') throw new Error('Message content must be a string');
    const message: Message = { id: `message-${this.nextMessage++}`, from, to, content, metadata, timestamp: new Date().toISOString() };
    this.mail.enqueue(message);
    const actor = this.liveActor(to);
    if (actor.minion.status !== 'running') actor.minion.status = 'queued';
    this.emit({ type: 'mailbox.send', minionId: from, data: { to, messageId: message.id, content, metadata } });
    this.wakeup?.();
  }
  private abortActive(reason: string): void {
    for (const actor of this.actors.values()) actor.controller?.abort(reason);
  }
  private addUsage(id: string, usage: Usage): void {
    const actor = this.actorUsage.get(id)!;
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens'] as const) {
      const amount = usage[key];
      if (Number.isFinite(amount) && amount >= 0) { this.usage[key] += amount; actor[key] += amount; }
    }
  }
  private emit(event: RuntimeEvent): void {
    try { this.options.telemetry?.emit({ timestamp: new Date().toISOString(), ...event }); }
    catch { /* Observability must not crash or recursively emit into the scheduler. */ }
  }
  private changed(): void {
    if (!this.options.persistState) return;
    const state: JsonObject = {
      rootId: this.root, status: this.phase, minions: this.list(), turns: this.turns,
      usage: { ...this.usage }, usageByMinion: Object.fromEntries([...this.actorUsage].map(([id, usage]) => [id, { ...usage }])),
      pendingMessages: Object.fromEntries([...this.actors.keys()].map(id => [id, this.mail.pending(id)])),
      limits: { ...this.limits }, deadlockWakeups: this.deadlockWakeups,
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
