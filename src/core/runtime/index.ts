import { CapabilityRegistry } from '../capability/index.js';
import { Mailboxes } from '../mailbox/index.js';
import {
  ACTIVE_WAIT_STATUSES, USER_CONTACT_ID, errorText, hasPausedWake, zeroUsage,
  type Actor,
} from './actor.js';
import { evaluateTokenBudget } from './budget-routing.js';
import type { RuntimeContext, RuntimePhase } from './context.js';
import { executeActorWake } from './executor.js';
import { canActorOwnGate, gateEventData, mergeAcceptanceGates } from './gates.js';
import { restoreRuntimeState, type RuntimeHydrationState } from './hydrate.js';
import { addUsageTo, budgetTokensOf, mergeRuntimeLimits, resolveRuntimeLimits } from './limits.js';
import {
  beginRetrySingleMinion, compactSingleMinion, resetMemberHistory, retrySingleMinion, stopSingleMinion, suspendOtherQueuedActors,
} from './member-controls.js';
import { rosterText } from './notices.js';
import { buildRuntimeStateSnapshot } from './snapshot.js';
import { validateMinionSpec, type GrantedSpec } from './spec.js';
import {
  activateMemberCapabilities, configureMember, retireMember, spawnMemberTeam,
} from './team-ops.js';
import {
  armActorWaitFor, checkActorWaitEdges, emitActorWait, notifyPeerWaiters, settlePeerWaiter,
  isWaitingOnPeers, waitForPeers,
} from './wait.js';
import type {
  AcceptanceGate, AttachmentRef, JsonObject, Message, Minion, MinionSpec, RetireResult, RuntimeContinueOverrides,
  RuntimeEvent, RuntimeLimits, RuntimeOptions, RuntimePort, RuntimeResult, RuntimeStallReason, RuntimeStartOptions,
  SpawnOptions, SpawnTeamOptions, Usage, WaitMode,
} from '../types/index.js';

export { USER_CONTACT_ID } from './actor.js';

/** Public operations only. Mutable coordination and hydration state stay internal. */
export type Runtime = Pick<RuntimeEngine,
  keyof RuntimePort | 'asPort' | 'getLimits' | 'getUserMessages' | 'updateConfig' | 'start' | 'run' | 'stop'
  | 'continueRun' | 'beginContinuation' | 'resume' | 'beginResume' | 'stopMinion' | 'retryMinion' | 'beginRetryMinion' | 'compactMinion'
  | 'cancelCompactions' | 'flushPersistence'
>;

/** Thin event-driven scheduler. All effects are supplied through replaceable ports. */
class RuntimeEngine implements RuntimePort, RuntimeContext, RuntimeHydrationState {
  readonly registry: CapabilityRegistry;
  readonly mail = new Mailboxes();
  readonly actors = new Map<string, Actor>();
  readonly active = new Map<string, Promise<void>>();
  readonly limits: Required<RuntimeLimits>;
  validModels?: Set<string>;
  defaultModel?: string;
  modelHints?: Record<string, string>;
  availableSkills?: Array<{ name: string; description: string }>;
  readonly usage: Usage = zeroUsage();
  readonly actorUsage = new Map<string, Usage>();
  readonly deliveryAttempts = new Map<string, number>();
  readonly deadLetters: Array<{ message: Message; reason: string }> = [];
  readonly priorTouched = new Map<string, Set<string>>();
  readonly lastTouchedByPair = new Map<string, Set<string>>();
  readonly interrupted = new Set<string>();
  root = '';
  nextId = 0;
  nextMessage = 0;
  turns = 0;
  deadlockWakeups = 0;
  lastRequestTokens = 0;
  tokensExhausted = false;
  tokenWarned = false;
  phase: RuntimePhase = 'running';
  output?: string;
  question?: string;
  askingActor?: string;
  readonly askingActors: string[] = [];
  userMessages: Array<{ id: string; from: string; content: string; timestamp: string; attachments?: AttachmentRef[] }> = [];
  readonly gatesByOwner = new Map<string, AcceptanceGate>();
  goal?: string;
  reason?: string;
  driving?: Promise<RuntimeResult>;
  wakeup?: () => void;
  persistence: Promise<void> = Promise.resolve();
  private persistDirty = false;
  private persistScheduled = false;
  readonly concurrencyScope: 'request' | 'wake';

  constructor(readonly options: RuntimeOptions) {
    this.limits = resolveRuntimeLimits(options.limits);
    this.mail.add(USER_CONTACT_ID);
    this.registry = new CapabilityRegistry(options.capabilities, options.defaultSend);
    if (options.validModels?.length) this.validModels = new Set(options.validModels);
    if (options.defaultModel?.trim()) this.defaultModel = options.defaultModel.trim();
    if (options.modelHints && Object.keys(options.modelHints).length) this.modelHints = { ...options.modelHints };
    if (options.availableSkills?.length) this.availableSkills = options.availableSkills.map(s => ({ ...s }));
    this.concurrencyScope = options.concurrencyScope ?? 'wake';
  }

  private ctx(): RuntimeContext {
    return this;
  }
  asPort(): RuntimePort {
    return this;
  }

  get rootId(): string { return this.root; }
  getLimits(): Readonly<Required<RuntimeLimits>> { return { ...this.limits }; }
  getUserMessages(): Message[] {
    return structuredClone(this.userMessages.map(message => ({ ...message, to: USER_CONTACT_ID })));
  }

  /** Update active model aliases, routing hints, skill catalog, or budget limits between interactive turns. */
  updateConfig(patch: {
    defaultModel?: string;
    syncAllModels?: boolean;
    validModels?: string[];
    modelHints?: Record<string, string>;
    availableSkills?: Array<{ name: string; description: string }>;
    limits?: Partial<RuntimeLimits>;
  }): void {
    // Validate the entire limits patch before changing aliases, actors or any observable state.
    const nextLimits = patch.limits && mergeRuntimeLimits(this.limits, patch.limits);
    const limitsChanged = nextLimits && (Object.keys(nextLimits) as (keyof RuntimeLimits)[])
      .some(key => nextLimits[key] !== this.limits[key]);
    if (patch.validModels !== undefined) {
      this.validModels = patch.validModels.length ? new Set(patch.validModels) : undefined;
    }
    if (patch.defaultModel !== undefined) {
      this.defaultModel = patch.defaultModel.trim() || undefined;
    }
    if (patch.modelHints !== undefined) {
      this.modelHints = Object.keys(patch.modelHints).length ? { ...patch.modelHints } : undefined;
    }
    if (patch.availableSkills !== undefined) {
      this.availableSkills = patch.availableSkills.length ? patch.availableSkills.map(s => ({ ...s })) : undefined;
    }
    const modelEvents: RuntimeEvent[] = [];
    if (patch.defaultModel) {
      for (const actor of this.actors.values()) {
        if (actor.minion.status === 'retired') continue;
        // Resolve each live actor's model against the new profile aliases:
        // - If the new profile has a matching alias (exact or case-insensitive), keep/canonicalize to that alias;
        // - Otherwise fall back to the new profile's defaultModel.
        let nextModel: string | undefined;
        if (this.validModels?.size) {
          if (this.validModels.has(actor.minion.model)) {
            nextModel = actor.minion.model;
          } else {
            const lower = actor.minion.model.toLowerCase();
            const ciMatch = [...this.validModels].find(alias => alias.toLowerCase() === lower);
            nextModel = ciMatch ?? patch.defaultModel;
          }
        } else if (patch.syncAllModels === true || actor.minion.id === this.root) {
          nextModel = patch.defaultModel;
        }
        if (nextModel && actor.minion.model !== nextModel) {
          actor.minion.model = nextModel;
          modelEvents.push({
            type: 'minion.configured',
            minionId: actor.minion.id,
            model: nextModel,
            data: { fields: ['model'], model: nextModel },
          });
        }
      }
    }
    if (limitsChanged) {
      Object.assign(this.limits, nextLimits);
      const used = this.budgetTokens();
      this.tokensExhausted = this.limits.maxTokens > 0 && used >= this.limits.maxTokens;
      this.tokenWarned = this.limits.warnTokens > 0 && used >= this.limits.warnTokens;
    }
    // Observers see the final models and limits together, even on the first event.
    for (const event of modelEvents) this.emit(event);
    if (this.root && (modelEvents.length || limitsChanged)) this.changed();
    if (limitsChanged) this.wakeup?.();
  }

  list(options?: { includeHistory?: boolean }): Minion[] {
    return [...this.actors.values()].map(actor => this.view(actor, options?.includeHistory));
  }
  get(id: string, options?: { includeHistory?: boolean }): Minion {
    return this.view(this.actor(id), options?.includeHistory);
  }

  async start(spec: MinionSpec, options?: RuntimeStartOptions): Promise<Minion> {
    if (this.root) throw new Error('Runtime has already started');
    this.assertRunning();
    const expanded = { ...spec, name: spec.name.trim(), capabilities: this.registry.memberGrants(spec.capabilities) };
    this.validateSpec(expanded);
    this.assertUniqueLiveName(expanded.name);
    const actor = this.createActor(expanded);
    this.root = actor.minion.id;
    this.mail.connect(this.root, USER_CONTACT_ID);
    const goalText = expanded.initialMessage ?? 'Begin the task described in your instructions.';
    const startAttachments = options?.attachments?.length ? structuredClone(options.attachments) : undefined;
    this.goal = goalText;
    this.emit({
      type: 'runtime.start',
      minionId: this.root,
      data: {
        goal: goalText,
        limits: { ...this.limits },
        workspace: this.options.workspace,
        ...(this.options.availableSkills?.length ? { skills: this.options.availableSkills.map(s => s.name) } : {}),
        ...(startAttachments ? { attachments: startAttachments } : {}),
      },
    });
    this.emit({
      type: 'minion.spawn',
      minionId: this.root,
      model: actor.minion.model,
      data: this.buildSpawnData(actor, null, undefined, { ...expanded, initialMessage: goalText }, []),
    });
    this.enqueue('user', this.root, goalText, undefined, startAttachments);
    this.changed();
    await this.persistence;
    return this.view(actor);
  }

  async spawn(actorId: string, spec: MinionSpec, options?: SpawnOptions): Promise<Minion> {
    const [member] = await this.spawnTeam(actorId, [spec], options);
    return member!;
  }

  spawnTeam(actorId: string, specs: MinionSpec[], options?: SpawnTeamOptions): Promise<Minion[]> {
    return spawnMemberTeam(this.ctx(), actorId, specs, options);
  }

  configure(actorId: string, targetId: string, patch: Partial<MinionSpec>, options?: { gate?: AcceptanceGate | null }): Promise<Minion> {
    return configureMember(this.ctx(), actorId, targetId, patch, options);
  }

  retire(actorId: string, targetId: string, options?: { recursive?: boolean }): Promise<RetireResult> {
    return retireMember(this.ctx(), actorId, targetId, options);
  }

  send(fromId: string, toId: string, content: string, metadata?: JsonObject, options?: { attachments?: AttachmentRef[] }): void {
    this.sendMany(fromId, [toId], content, metadata, options);
  }

  sendMany(fromRef: string, toIds: string[], content: string, metadata?: JsonObject, options?: { attachments?: AttachmentRef[]; preserveContent?: boolean }): Record<string, string> {
    const sender = this.authorize(fromRef, 'send');
    const fromId = sender.minion.id;
    if (!Array.isArray(toIds) || toIds.length === 0) throw new Error('At least one recipient is required');

    // Resolve and validate every recipient before delivering any message. This keeps a
    // multi-recipient send from partially succeeding when a later target is invalid.
    const resolvedTargets = new Map<string, Actor | undefined>();
    for (const toId of toIds) {
      if (typeof toId !== 'string' || !toId.trim()) throw new Error('Recipient must be a nonempty string');
      const recipient = toId === USER_CONTACT_ID ? undefined : this.liveActor(toId);
      const resolved = recipient?.minion.id ?? USER_CONTACT_ID;
      if (!this.mail.connected(fromId, resolved)) {
        if (resolved === USER_CONTACT_ID) throw new Error(`Minion ${fromId} is not connected to "user".${this.formatContacts(fromId)}`);
        throw new Error(`Minions ${fromId} and ${resolved} are not connected.${this.formatContacts(fromId)}`);
      }
      resolvedTargets.set(toId, recipient);
    }

    // Name and ID may denote the same peer. Deliver once; report actual queue state by input reference.
    for (const recipient of new Set(resolvedTargets.values())) {
      this.sendOne(sender, recipient, content, metadata, options?.attachments, options?.preserveContent);
    }
    this.changed();
    return Object.fromEntries([...resolvedTargets].map(([ref, target]) => [ref, target?.minion.status ?? USER_CONTACT_ID]));
  }

  private sendOne(sender: Actor, recipient: Actor | undefined, content: string, metadata?: JsonObject, refs?: AttachmentRef[], preserveContent?: boolean): void {
    if (!recipient) {
      const attachments = refs?.length ? structuredClone(refs) : undefined;
      const messageId = `message-${this.nextMessage++}`;
      const timestamp = new Date().toISOString();
      this.userMessages.push({
        id: messageId,
        from: sender.minion.id,
        content,
        timestamp,
        ...(attachments ? { attachments } : {}),
      });
      this.output = content;
      const touched = this.formatIncrementalTouched(sender.minion.id, USER_CONTACT_ID);
      this.emit({
        type: 'mailbox.send',
        minionId: sender.minion.id,
        data: {
          from: sender.minion.id, to: USER_CONTACT_ID,
          messageId,
          content,
          ...(touched ? { touchedFiles: touched } : {}),
          ...(metadata ? { metadata } : {}),
          ...(attachments ? { attachments } : {}),
        },
      });
      this.emit({
        type: 'user.message',
        minionId: sender.minion.id,
        data: {
          messageId,
          content,
          ...(touched ? { touchedFiles: touched } : {}),
          ...(metadata ? { metadata } : {}),
          ...(attachments ? { attachments } : {}),
        },
      });
      return;
    }

    const resolvedTo = recipient.minion.id;
    const touched = preserveContent ? undefined : this.formatIncrementalTouched(sender.minion.id, resolvedTo);
    let delivered = content;
    if (touched) {
      const fromHandle = this.handleOf(sender.minion.id);
      const needsNote = !content.includes(touched.split(', ')[0]!);
      if (needsNote) delivered = `${content}\n[Files touched by ${fromHandle}: ${touched}]`;
    }
    this.enqueue(sender.minion.id, resolvedTo, delivered, metadata, refs);
  }

  sleep(actorRef: string): { sleeping: true; wakeId: number } {
    const actor = this.authorize(actorRef, 'sleep');
    if (actor.minion.status !== 'running' || actor.controller === undefined) {
      throw new Error('sleep can only end the caller\'s running wake');
    }
    actor.sleepRequested = true;
    const wakeId = actor.wakeId ?? 0;
    this.changed();
    return { sleeping: true, wakeId };
  }

  wait(actorId: string, minionIds?: string[], mode: WaitMode = 'all') {
    return waitForPeers(this.ctx(), actorId, minionIds, mode);
  }

  getGate(): AcceptanceGate | undefined {
    return mergeAcceptanceGates(this.gatesByOwner, this.root);
  }

  setGate(actorId: string, gate: AcceptanceGate | null): void {
    const actor = this.authorize(actorId, 'hire');
    this.assertCanOwnGate(actor.minion.id, actor);
    this.applyGate(actor.minion.id, gate);
    this.changed();
  }

  askUser(actorRef: string, question: string): void {
    if (this.phase !== 'running' && this.phase !== 'waiting') throw new Error(`Runtime is ${this.phase}`);
    const asker = this.authorizeActor(actorRef, 'org.ask_user');
    const actorId = asker.minion.id;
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
      if (actor.controller && actor.minion.id !== actorId && !isWaitingOnPeers(actor)) this.interrupted.add(actor.minion.id);
    }
    this.emit({
      type: 'user.question',
      minionId: actorId,
      data: { question, interrupted: [...this.interrupted] },
    });
    this.abortActive('waiting for user');
    this.changed();
  }

  complete(actorRef: string, output: string): void {
    const actorId = this.authorize(actorRef, 'org.complete').minion.id;
    this.phase = 'completed';
    this.output = output;
    this.emit({ type: 'runtime.complete', minionId: actorId, data: { output } });
    this.abortActive('completed');
    this.changed();
  }

  resetHistory(actorId: string, targetId: string, lesson: string): void {
    resetMemberHistory(this.ctx(), actorId, targetId, lesson);
  }

  activateCapabilities(actorId: string, selector: { bundle?: string; names?: string[] }) {
    return activateMemberCapabilities(this.ctx(), actorId, selector);
  }

  /** Rehydrate a persisted state.json snapshot into a resumable Runtime instance. */
  static hydrate(snapshot: JsonObject, options: RuntimeOptions): Runtime {
    if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.rootId !== 'string' || !Array.isArray(snapshot.minions)) {
      throw new Error('Invalid persisted runtime state: missing rootId or minions');
    }
    const savedLimits = (snapshot.limits && typeof snapshot.limits === 'object' && !Array.isArray(snapshot.limits))
      ? snapshot.limits as RuntimeLimits
      : {};
    const runtime = new RuntimeEngine({
      ...options, limits: { ...savedLimits, ...options.limits },
      defaultSend: options.defaultSend && snapshot.defaultSend === true,
    });
    restoreRuntimeState(runtime, snapshot);
    return runtime;
  }

  /** Resolve the whole list before mutating contacts, mailboxes or continuation state. */
  private userRecipients(targetIds: string[]): string[] {
    if (!Array.isArray(targetIds) || !targetIds.length) throw new Error('targetIds must be a non-empty array');
    const ids = new Set<string>();
    for (const ref of targetIds) {
      if (typeof ref !== 'string' || !ref.trim()) throw new Error('Recipient must be a nonempty string');
      ids.add(this.liveActor(ref.trim()).minion.id);
    }
    return [...ids];
  }

  /**
   * Continue a hydrated (or completed/stopped/waiting) runtime:
   * - waiting: answers askingActor and wakes interrupted peers (requires input);
   * - completed: starts a follow-up on explicit targets or root (requires input);
   * - stopped: lifts budgets if overrides raise them, optionally delivers input to explicit targets or root,
   *   and resumes pending work.
   */
  async continueRun(input?: string, overrides: RuntimeContinueOverrides = {}): Promise<RuntimeResult> {
    const { completion } = await this.beginContinuation(input, overrides);
    return completion;
  }

  /** Acknowledge validated, enqueued input without waiting for the ensuing model turns. */
  async beginContinuation(input?: string, overrides: RuntimeContinueOverrides = {}): Promise<{ completion: Promise<RuntimeResult> }> {
    if (!this.root) throw new Error('Runtime has not started');
    if (this.driving) {
      await this.driving;
      if (this.driving !== undefined) throw new Error('Another continuation is already running');
    }
    const { targetId, targetIds } = overrides;
    if (targetId !== undefined && targetIds !== undefined) throw new Error('targetId and targetIds are mutually exclusive');
    const explicit = targetId !== undefined ? [targetId] : targetIds;
    const recipients = explicit === undefined ? undefined : this.userRecipients(explicit);
    if (this.phase === 'waiting' && recipients) {
      throw new Error('Cannot target a minion while runtime is waiting for user input; use resume to answer the pending question');
    }
    const continueAttachments = overrides.attachments?.length ? structuredClone(overrides.attachments) : undefined;
    const trimmedInput = input?.trim() || (continueAttachments ? '[Attached image]' : undefined);
    const previousPhase = this.phase;
    if (!trimmedInput && previousPhase === 'completed') throw new Error('Continuing a completed run requires a follow-up user instruction');
    if (!trimmedInput && previousPhase === 'waiting') throw new Error('Resuming a waiting run requires a user answer');
    // Stage the entire patch: rejecting a continuation must not partially raise the running budget.
    const { maxTokens, maxTurns, warnTokens } = overrides;
    for (const [key, value] of Object.entries({ maxTokens, maxTurns, warnTokens })) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new Error(`${key} must be a nonnegative integer`);
    }
    const limits = mergeRuntimeLimits(this.limits, {
      maxTokens: maxTokens === this.limits.maxTokens ? undefined : maxTokens, maxTurns, warnTokens,
    });
    const usedBudget = previousPhase === 'completed' ? 0 : this.budgetTokens();
    if (previousPhase !== 'completed') this.assertResumeBudget(limits, usedBudget);
    Object.assign(this.limits, limits);
    this.tokensExhausted = false;
    this.tokenWarned = limits.warnTokens > 0 && usedBudget >= limits.warnTokens;
    if (previousPhase === 'completed') {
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
      const hadGates = this.gatesByOwner.size > 0;
      this.gatesByOwner.clear();
      if (hadGates) {
        this.emit({ type: 'gate.updated', minionId: this.root, data: gateEventData(undefined) });
      }
    }
    if (previousPhase === 'waiting') {
      this.emit({ type: 'runtime.resume', minionId: this.askingActor ?? this.root, data: { fromStatus: previousPhase, ...(overrides.resumedFrom ? { resumedFrom: overrides.resumedFrom } : {}) } });
      return this.beginResume(trimmedInput!, continueAttachments);
    }
    this.phase = 'running';
    this.reason = undefined;
    this.deadlockWakeups = 0;
    if (trimmedInput) {
      this.goal = trimmedInput;
      this.userMessages = [];
      this.output = undefined;
    }
    const replyTarget = recipients?.[0] ?? this.root;
    this.emit({
      type: 'runtime.start',
      minionId: replyTarget,
      data: {
        ...(trimmedInput ? { goal: trimmedInput } : (this.goal ? { goal: this.goal } : {})),
        limits: { ...this.limits },
        ...(overrides.resumedFrom ? { resumedFrom: overrides.resumedFrom } : {}),
        ...(continueAttachments ? { attachments: continueAttachments } : {}),
        continuedFromPhase: previousPhase,
      },
    });
    const hasPending = [...this.actors.values()].some(actor => this.schedulable(actor));
    for (const id of recipients ?? [replyTarget]) {
      if (trimmedInput) {
        this.enqueue('user', id, trimmedInput, undefined, continueAttachments);
      } else if (recipients || !hasPending) {
        this.enqueue('system', id, 'Resumed from previous checkpoint. Continue from where the run stopped.');
      }
    }
    if (overrides.onlyTarget === true && recipients) {
      suspendOtherQueuedActors(this.ctx(), new Set(recipients));
    }
    this.emit({ type: 'runtime.resume', minionId: replyTarget, data: { fromStatus: previousPhase, ...(overrides.resumedFrom ? { resumedFrom: overrides.resumedFrom } : {}) } });
    this.changed();
    return { completion: this.run() };
  }

  /** Queue a non-preemptive note for each selected minion (default: root). */
  sendFromUser(content: string, targetId?: string, attachments?: AttachmentRef[]): Message;
  sendFromUser(content: string, targetIds: string[], attachments?: AttachmentRef[]): Message[];
  sendFromUser(content: string, target?: string | string[], attachments?: AttachmentRef[]): Message | Message[];
  sendFromUser(content: string, target: string | string[] = this.root, attachments?: AttachmentRef[]): Message | Message[] {
    if (!this.root) throw new Error('Runtime has not started');
    if (this.phase !== 'running') throw new Error(`Cannot send live user note while runtime is ${this.phase}; use resume or continueRun`);
    const clonedAttachments = attachments?.length ? structuredClone(attachments) : undefined;
    const textContent = typeof content === 'string' && content.trim()
      ? content
      : (clonedAttachments?.length ? '[Attached image]' : '');
    if (!textContent) throw new Error('Message content must not be empty');
    const recipients = this.userRecipients(Array.isArray(target) ? target : [target]);
    const messages = recipients.map(id => this.enqueue('user', id, textContent, undefined, clonedAttachments));
    this.changed();
    return Array.isArray(target) ? messages : messages[0]!;
  }
  run(): Promise<RuntimeResult> {
    if (!this.root) return Promise.reject(new Error('Call start before run'));
    if (this.driving) return this.driving;
    this.driving = this.drive().finally(() => { this.driving = undefined; });
    return this.driving;
  }
  private assertResumeBudget(limits: Required<RuntimeLimits>, usedBudget: number): void {
    if (limits.maxTokens > 0 && usedBudget >= limits.maxTokens) {
      throw new Error(`Token budget already exhausted (${usedBudget}/${limits.maxTokens}); pass a higher --max-tokens (or 0 for unlimited) to resume`);
    }
    if (limits.maxTurns > 0 && this.turns >= limits.maxTurns) {
      throw new Error(`Turn budget already exhausted (${this.turns}/${limits.maxTurns}); raise maxTurns (or 0 for unlimited) to resume`);
    }
  }
  /** Answer a pending user question and continue from the preserved actor histories and mailboxes. */
  async resume(content: string, attachments?: AttachmentRef[]): Promise<RuntimeResult> {
    return (await this.beginResume(content, attachments)).completion;
  }
  async beginResume(content: string, attachments?: AttachmentRef[], resumedFrom?: string): Promise<{ completion: Promise<RuntimeResult> }> {
    if (this.phase === 'waiting' && this.driving) {
      await this.driving;
      if (this.driving !== undefined) throw new Error('Another continuation is already running');
    }
    if (this.phase !== 'waiting' || (!this.askingActor && !this.askingActors.length)) {
      throw new Error('Runtime is not waiting for user input');
    }
    if (!content.trim()) {
      if (!attachments?.length) throw new Error('Resuming a waiting run requires a user answer');
      content = '[Attached image]';
    }
    this.assertResumeBudget(this.limits, this.budgetTokens());
    const rawRecipients = this.askingActors.length ? [...this.askingActors] : [this.askingActor!];
    const recipients = rawRecipients.filter(id => {
      const a = this.actors.get(id);
      return Boolean(a && a.minion.status !== 'retired');
    });
    if (!recipients.length) this.liveActor(rawRecipients[0]!);
    const primaryRecipient = recipients[0]!;
    const recipientSet = new Set(recipients);
    const clonedAttachments = attachments?.length ? structuredClone(attachments) : undefined;
    if (resumedFrom) this.emit({ type: 'runtime.resume', minionId: primaryRecipient, data: { fromStatus: 'waiting', resumedFrom } });
    this.phase = 'running';
    this.question = undefined;
    this.askingActor = undefined;
    this.askingActors.length = 0;
    this.deadlockWakeups = 0;
    const resumedPeers = [...this.interrupted];
    for (const targetId of recipients) {
      this.enqueue('user', targetId, content, undefined, clonedAttachments);
    }
    for (const id of this.interrupted) {
      const actor = this.actors.get(id);
      if (!recipientSet.has(id) && actor && actor.minion.status !== 'retired' && !actor.suspended && !isWaitingOnPeers(actor) && !this.mail.pending(id)) {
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
        ...(clonedAttachments ? { attachments: clonedAttachments } : {}),
        resumedPeers,
      },
    });
    this.changed();
    return { completion: this.run() };
  }
  stop(reason = 'cancelled', extra?: JsonObject): void {
    if (this.phase === 'completed' || this.phase === 'stopped') return;
    this.phase = 'stopped'; this.reason = reason;
    this.abortActive(reason);
    this.emit({ type: 'runtime.stop', data: { reason, ...(extra ?? {}) } });
    this.changed();
  }

  stopMinion(targetRef: string, reason = 'Stopped by user'): { minionId: string; wasRunning: boolean } {
    return stopSingleMinion(this.ctx(), targetRef, reason);
  }

  beginRetryMinion(targetRef: string): Promise<{ minionId: string; completion: Promise<RuntimeResult> }> {
    return beginRetrySingleMinion(this.ctx(), targetRef);
  }

  retryMinion(targetRef: string): Promise<RuntimeResult> {
    return retrySingleMinion(this.ctx(), targetRef);
  }

  compactMinion(targetRef: string, options?: { resumeAfter?: boolean }) {
    return compactSingleMinion(this.ctx(), targetRef, options);
  }

  /** Manual compaction can outlive a drive. Cancel it without changing a pending question or terminal state. */
  async cancelCompactions(reason: string): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const actor of this.actors.values()) {
      if (actor.compactDone) pending.push(actor.compactDone);
      actor.compactController?.abort(reason);
    }
    await Promise.all(pending);
  }

  private async drive(): Promise<RuntimeResult> {
    const failures: unknown[] = [];
    while (this.phase === 'running') {
      // After the token budget is reached, running wakes drain (finish their current step) but nothing new starts.
      if (!this.tokensExhausted) {
        const ready = [...this.actors.values()]
          .filter(actor => this.schedulable(actor) && !this.active.has(actor.minion.id))
          .sort((a, b) => this.mail.compareOldest(a.minion.id, b.minion.id));
        for (const actor of ready) {
          if (this.concurrencyScope === 'wake' && this.limits.maxConcurrent > 0 && this.active.size >= this.limits.maxConcurrent) break;
          if (this.limits.maxTurns > 0 && this.turns >= this.limits.maxTurns) break;
          this.turns++;
          const id = actor.minion.id;
          // Defer execution until the active slot is registered (self-send remains nonreentrant).
          const task = Promise.resolve().then(() => this.execute(actor));
          this.active.set(id, task);
          const settled = (): void => {
            this.active.delete(id);
            this.wakeup?.();
          };
          task.then(settled, error => { failures.push(error); settled(); });
        }
      }
      if (this.active.size || [...this.actors.values()].some(actor => actor.compactDone)) {
        // Mail, limit changes, wake settlement and manual compaction all signal this waiter.
        // Each task has only one listener, even if many messages arrive before it settles.
        // Keep the notification turn formerly provided by Promise.race, so a spawn
        // can finish its immediate follow-up before dispatching the new actors.
        await new Promise<void>(resolve => { this.wakeup = resolve; }).then(() => {
          this.wakeup = undefined;
        });
        if (failures.length) throw failures[0];
        continue;
      }
      if (this.phase !== 'running') break;
      if (this.tokensExhausted) { this.stop('maxTokens'); break; }
      if (this.limits.maxTurns > 0 && this.turns >= this.limits.maxTurns) { this.stop('maxTurns'); break; }
      if ([...this.actors.values()].some(actor => this.schedulable(actor))) continue;
      const unresolved = [...this.actors.values()].some(actor =>
        actor.minion.status !== 'retired' && !actor.pausedByUser && (
          ACTIVE_WAIT_STATUSES.has(actor.minion.status) || actor.minion.status === 'failed'
          || actor.suspended || actor.suspendedWait || isWaitingOnPeers(actor) || hasPausedWake(actor)
        ),
      );
      if (!unresolved) {
        // The scheduler has drained. User messages are optional output, never a completion signal.
        this.phase = 'completed';
        this.emit({ type: 'runtime.complete', data: {
          ...(this.output !== undefined ? { output: this.output } : {}), messageCount: this.userMessages.length,
        } });
        this.changed();
        break;
      }
      const root = this.actors.get(this.root)!;
      if (this.deadlockWakeups >= this.limits.maxDeadlockWakeups || root.minion.status === 'retired'
        || root.suspended || isWaitingOnPeers(root)) {
        this.emitStall('stalled', {
          wakeup: this.deadlockWakeups,
          maxWakeups: this.limits.maxDeadlockWakeups,
        });
        this.stop('stalled (no progress after deadlock wakeup)');
        break;
      }
      this.deadlockWakeups++;
      this.emitStall('unresolved', { wakeup: this.deadlockWakeups });
      this.enqueue('system', this.root, `Some minions remain unresolved while no wake is schedulable.${this.roster()}\nCoordinate/reconfigure, retry, or retire blocked members.`);
      this.changed();
    }
    await Promise.all([...this.active.values(), ...[...this.actors.values()].flatMap(actor => actor.compactDone ? [actor.compactDone] : [])]);
    await this.persistence;
    return this.result();
  }

  private async execute(actor: Actor): Promise<void> {
    return executeActorWake(this.ctx(), actor);
  }
  assertCanOwnGate(actorId: string, actor: Actor): void {
    const hasUserContact = this.mail.connected(actorId, USER_CONTACT_ID);
    if (!canActorOwnGate(actorId, actor, this.root, hasUserContact)) {
      throw new Error('Only the orchestrator or a delegating supervisor with user-contact authority may set or clear the acceptance gate');
    }
  }

  applyGate(actorId: string, gate: AcceptanceGate | null): void {
    if (gate === null) this.gatesByOwner.delete(actorId);
    else this.gatesByOwner.set(actorId, structuredClone(gate));
    this.emit({ type: 'gate.updated', minionId: actorId, data: gateEventData(this.getGate()) });
  }

  checkWaitEdges(target: Actor, edges: string[], mode: WaitMode = 'all'): void {
    checkActorWaitEdges(this.ctx(), target, edges, mode);
  }
  armWaitFor(actor: Actor, waitActors: Actor[], waitMode: WaitMode | undefined, prompt?: string, senderId?: string, forceAwaitNext = false): void {
    armActorWaitFor(this.ctx(), actor, waitActors, waitMode, prompt, senderId, forceAwaitNext);
  }
  settleWaiter(waiter: Actor, fallbackDetail?: string): void {
    settlePeerWaiter(this.ctx(), waiter, fallbackDetail);
  }
  emitWait(actor: Actor, pending: string[]): void {
    emitActorWait(this.ctx(), actor, pending);
  }
  notifyWaiters(targetId: string, state: 'idle' | 'failed' | 'retired'): void {
    notifyPeerWaiters(this.ctx(), targetId, state);
  }

  schedulable(actor: Actor): boolean {
    return actor.minion.status !== 'retired'
      && !actor.suspended
      && !actor.compacting
      && !isWaitingOnPeers(actor)
      && (this.mail.pending(actor.minion.id) > 0 || actor.forceWake === true);
  }
  filesOf(minionId: string): string[] {
    const live = this.options.touchedFiles?.(minionId) ?? [];
    const prior = this.priorTouched.get(minionId);
    if (!prior?.size) return live;
    return [...new Set([...prior, ...live])].sort();
  }
  formatTouched(minionId: string): string | undefined {
    const files = this.filesOf(minionId);
    if (!files?.length) return undefined;
    return files.length > 16 ? `${files.slice(0, 16).join(', ')}, +${files.length - 16} more` : files.join(', ');
  }
  private formatIncrementalTouched(fromId: string, toId: string): string | undefined {
    const all = this.filesOf(fromId);
    if (!all.length) return undefined;
    const key = `${fromId}->${toId}`;
    const reported = this.lastTouchedByPair.get(key) ?? new Set<string>();
    const delta = all.filter(f => !reported.has(f));
    if (!delta.length) return undefined;
    for (const f of delta) reported.add(f);
    this.lastTouchedByPair.set(key, reported);
    return delta.length > 8 ? `${delta.slice(0, 8).join(', ')}, +${delta.length - 8} more` : delta.join(', ');
  }
  buildSpawnData(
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
      // Preserve the assignment once, independent of later configure calls and history compaction.
      initialInstructions: actor.minion.instructions,
      instructionsPreview: actor.minion.instructions.slice(0, 500),
    };
  }
  private roster(): string {
    return rosterText({ actors: this.actors, root: this.root, pending: id => this.mail.pending(id) });
  }
  createActor(spec: GrantedSpec, parentId?: string): Actor {
    const id = `minion-${this.nextId++}`;
    const minion: Minion = {
      ...structuredClone(spec),
      id,
      parentId,
      status: 'idle',
      history: [],
    };
    const actor: Actor = { minion, revision: 0 };
    this.actors.set(id, actor);
    this.mail.add(id);
    this.actorUsage.set(id, zeroUsage());
    return actor;
  }
  validateSpec(spec: GrantedSpec): void {
    validateMinionSpec(spec, { registry: this.registry, validModels: this.validModels });
  }
  assertUniqueLiveName(name: string, excludeId?: string): void {
    const trimmed = name.trim();
    // References resolve IDs before names, including IDs allocated later.
    if (/^minion-\d+$/i.test(trimmed)) throw new Error(`Minion name "${trimmed}" is reserved for internal member IDs`);
    for (const actor of this.actors.values()) {
      if (actor.minion.status === 'retired' || actor.minion.id === excludeId) continue;
      if (actor.minion.name.trim() === trimmed) {
        throw new Error(`Minion name "${trimmed}" is already in use by a live member; choose a unique name`);
      }
    }
  }
  handleOf(id: string): string {
    if (id === USER_CONTACT_ID || id === 'system') return id;
    return this.actors.get(id)?.minion.name ?? id;
  }
  formatContacts(actorId: string): string {
    const contacts = this.mail.contacts(actorId).map(cid => (cid === USER_CONTACT_ID ? '"user"' : this.handleOf(cid)));
    return contacts.length ? ` Your contacts: ${contacts.join(', ')}.` : ' You have no connected contacts.';
  }
  private resolveActorId(ref: string): string {
    if (this.actors.has(ref)) return ref;
    const matches = [...this.actors.values()].filter(actor => actor.minion.status !== 'retired' && actor.minion.name === ref);
    if (matches.length === 1) return matches[0]!.minion.id;
    if (matches.length > 1) {
      throw new Error(`Ambiguous minion name "${ref}" (${matches.map(actor => actor.minion.id).join(', ')}); use an explicit id`);
    }
    const retired = [...this.actors.values()].filter(actor => actor.minion.status === 'retired' && actor.minion.name === ref);
    if (retired.length === 1) return retired[0]!.minion.id;
    const live = [...this.actors.values()]
      .filter(actor => actor.minion.status !== 'retired')
      .slice(0, 12)
      .map(actor => actor.minion.name);
    throw new Error(`Unknown minion: ${ref}${live.length ? `. Live members: ${live.join(', ')}` : ''}`);
  }
  actor(ref: string): Actor {
    return this.actors.get(this.resolveActorId(ref))!;
  }
  resolveContactEndpoint(actorId: string, ref: string): string {
    if (ref === USER_CONTACT_ID) {
      if (!this.mail.connected(actorId, USER_CONTACT_ID)) {
        throw new Error(`Actor ${actorId} does not hold "user" contact and cannot delegate it`);
      }
      return USER_CONTACT_ID;
    }
    return this.liveActor(ref).minion.id;
  }
  liveActor(id: string): Actor {
    const actor = this.actor(id);
    if (actor.minion.status === 'retired') throw new Error(`Minion is retired: ${actor.minion.id}`);
    return actor;
  }
  view(actor: Actor, includeHistory = true): Minion {
    const member = { ...actor.minion, contacts: this.mail.contacts(actor.minion.id) };
    if (!includeHistory) {
      member.history = [];
      delete member.compact;
    }
    return structuredClone(member);
  }
  authorize(id: string, capability: string): Actor {
    this.assertRunning();
    return this.authorizeActor(id, capability);
  }
  private authorizeActor(id: string, capability: string): Actor {
    const actor = this.liveActor(id);
    actor.controller?.signal.throwIfAborted();
    this.registry.require(actor.minion.capabilities, capability);
    if (actor.minion.status === 'running' && (actor.sleepRequested || actor.wakeYield)) {
      throw new Error(`Cannot call ${capability}() in a wake that already yielded (${actor.wakeYield ?? 'sleep'})`);
    }
    return actor;
  }
  isManaged(actorId: string, targetId: string): boolean {
    if (actorId === targetId) return true;
    let current = this.actors.get(targetId)?.minion.parentId;
    while (current) {
      if (current === actorId) return true;
      current = this.actors.get(current)?.minion.parentId;
    }
    return false;
  }
  managed(actorId: string, targetId: string): Actor {
    const target = this.liveActor(targetId);
    if (!this.isManaged(actorId, target.minion.id)) {
      throw new Error(`Minion ${actorId} does not manage ${target.minion.id}`);
    }
    return target;
  }
  /** Nearest live ancestor: failures go to whoever manages the minion, not always to the initial one. */
  manager(actor: Actor): string {
    let current = actor.minion.parentId;
    while (current) {
      const candidate = this.actors.get(current);
      if (candidate && candidate.minion.status !== 'retired') return current;
      current = candidate?.minion.parentId;
    }
    return this.root;
  }
  enqueue(from: string, to: string, content: string, metadata?: JsonObject, attachments?: AttachmentRef[]): Message {
    if (typeof content !== 'string') throw new Error('Message content must be a string');
    const actor = this.liveActor(to);
    // A user-initiated direct message establishes the return path for this recipient only.
    if (from === USER_CONTACT_ID && !this.mail.connected(to, USER_CONTACT_ID)) {
      this.mail.connect(to, USER_CONTACT_ID);
      this.emit({ type: 'mailbox.connect', minionId: to, data: { leftId: to, rightId: USER_CONTACT_ID } });
    }
    const clonedAttachments = attachments?.length ? structuredClone(attachments) : undefined;
    const message: Message = {
      id: `message-${this.nextMessage++}`,
      from,
      to,
      content,
      metadata,
      ...(clonedAttachments ? { attachments: clonedAttachments } : {}),
      timestamp: new Date().toISOString(),
    };
    this.mail.enqueue(message);
    // Control notices are queued for recovery but must not retry a failed or user-paused actor.
    if (!actor.suspended || from !== 'system' || !metadata) {
      actor.suspended = false;
      actor.pausedByUser = false;
      if (actor.minion.status !== 'running') actor.minion.status = isWaitingOnPeers(actor) ? 'waiting' : 'queued';
    }
    this.emit({
      type: 'mailbox.send',
      minionId: from,
      data: {
        from, to,
        messageId: message.id,
        content,
        metadata,
        ...(clonedAttachments ? { attachments: clonedAttachments } : {}),
        recipientStatus: actor.minion.status,
        pending: this.mail.pending(to),
      },
    });
    this.wakeup?.();
    return message;
  }
  deadLetter(message: Message, reason: string): void {
    this.deliveryAttempts.delete(message.id);
    this.deadLetters.push({ message, reason });
    this.emit({ type: 'mailbox.dead_letter', minionId: message.to, data: { messageId: message.id, from: message.from, reason } });
  }
  isWaiting(): boolean {
    return this.phase === 'waiting';
  }
  assertRunning(): void {
    if (this.phase !== 'running') throw new Error(`Runtime is ${this.phase}`);
  }
  private abortActive(reason: string): void {
    for (const actor of this.actors.values()) {
      actor.controller?.abort(reason);
      actor.compactController?.abort(reason);
    }
  }
  budgetTokens(): number {
    return budgetTokensOf(this.usage);
  }
  addUsage(id: string, usage: Usage): void {
    const actor = this.actorUsage.get(id)!;
    const stepBudget = budgetTokensOf(usage);
    if (Number.isFinite(stepBudget) && stepBudget > 0) this.lastRequestTokens = stepBudget;
    addUsageTo(this.usage, usage);
    addUsageTo(actor, usage);
    evaluateTokenBudget(this.ctx(), this.usage);
  }
  emitStall(reason: RuntimeStallReason, data: JsonObject = {}): void {
    this.emit({ type: 'runtime.deadlock', data: { reason, ...data } });
  }
  emit(event: RuntimeEvent): void {
    try { this.options.telemetry?.emit({ timestamp: new Date().toISOString(), ...event }); }
    catch { /* Observability must not crash or recursively emit into the scheduler. */ }
  }
  private buildStateSnapshot(): JsonObject {
    return buildRuntimeStateSnapshot({
      defaultSend: this.registry.defaultSend,
      root: this.root, status: this.phase, goal: this.goal, minions: this.list(), turns: this.turns,
      nextId: this.nextId, nextMessage: this.nextMessage, usage: this.usage, actorUsage: this.actorUsage,
      mail: this.mail, actors: this.actors, filesOf: id => this.filesOf(id), gatesByOwner: this.gatesByOwner,
      effectiveGate: this.getGate(), deadLetters: this.deadLetters, deliveryAttempts: this.deliveryAttempts, limits: this.limits,
      tokenWarned: this.tokenWarned, tokensExhausted: this.tokensExhausted, budgetTokens: this.budgetTokens(),
      deadlockWakeups: this.deadlockWakeups, askingActor: this.askingActor, askingActors: this.askingActors,
      interrupted: this.interrupted, userMessages: this.userMessages,
      output: this.output, question: this.question, reason: this.reason,
    });
  }
  /** Drain coalesced state writes, including any follow-up batch scheduled during the wait. */
  async flushPersistence(): Promise<void> {
    let pending: Promise<void>;
    do {
      pending = this.persistence;
      await pending;
    } while (pending !== this.persistence);
  }

  /** Coalesce bursts of synchronous/in-flight state mutations so only the latest snapshot is serialized & flushed. */
  changed(): void {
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

export const Runtime: {
  new (options: RuntimeOptions): Runtime;
  hydrate(snapshot: JsonObject, options: RuntimeOptions): Runtime;
} = RuntimeEngine;
