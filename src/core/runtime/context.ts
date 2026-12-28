import type { CapabilityRegistry } from '../capability/index.js';
import type { Mailboxes } from '../mailbox/index.js';
import type {
  AcceptanceGate,
  AttachmentRef,
  JsonObject,
  Message,
  Minion,
  MinionSpec,
  RetireResult,
  RunnerErrorKind,
  RuntimeEvent,
  RuntimeLimits,
  RuntimeOptions,
  RuntimePort,
  RuntimeResult,
  RuntimeStallReason,
  Usage,
  WaitMode,
} from '../types/index.js';
import type { Actor } from './actor.js';
import type { GrantedSpec } from './spec.js';

export type RuntimePhase = 'running' | 'waiting' | 'completed' | 'stopped';

/**
 * Narrow internal coordinator contract shared by runtime domain modules
 * (`team-ops.ts`, `failure-routing.ts`, `member-controls.ts`) without
 * creating circular imports back to `index.ts`.
 */
export interface RuntimeContext {
  readonly options: RuntimeOptions;
  readonly registry: CapabilityRegistry;
  readonly mail: Mailboxes;
  readonly actors: Map<string, Actor>;
  readonly active: Map<string, Promise<void>>;
  readonly limits: Required<RuntimeLimits>;
  readonly actorUsage: Map<string, Usage>;
  readonly deliveryAttempts: Map<string, number>;
  readonly deadLetters: Array<{ message: Message; reason: string }>;
  readonly lastTouchedByPair: Map<string, Set<string>>;
  readonly interrupted: Set<string>;
  readonly gatesByOwner: Map<string, AcceptanceGate>;
  readonly askingActors: string[];
  validModels?: Set<string>;
  defaultModel?: string;
  modelHints?: Record<string, string>;
  availableSkills?: Array<{ name: string; description: string }>;
  readonly concurrencyScope: 'request' | 'wake';
  askingActor?: string;
  turns: number;
  root: string;
  phase: RuntimePhase;
  output?: string;
  reason?: string;
  deadlockWakeups: number;
  tokensExhausted: boolean;
  tokenWarned: boolean;
  lastRequestTokens: number;
  userMessages: Array<{ id: string; from: string; content: string; timestamp: string; attachments?: AttachmentRef[] }>;
  driving?: Promise<RuntimeResult>;
  wakeup?: () => void;
  readonly persistence: Promise<void>;

  authorize(id: string, capability: string): Actor;
  assertCanOwnGate(actorId: string, actor: Actor): void;
  applyGate(actorId: string, gate: AcceptanceGate | null): void;
  getGate(): AcceptanceGate | undefined;
  schedulable(actor: Actor): boolean;
  isWaiting(): boolean;
  assertRunning(): void;
  asPort(): RuntimePort;
  validateSpec(spec: GrantedSpec): void;
  assertUniqueLiveName(name: string, excludeId?: string): void;
  createActor(spec: GrantedSpec, parentId?: string): Actor;
  buildSpawnData(
    actor: Actor,
    parentId: string | null,
    actorId: string | undefined,
    spec: Pick<MinionSpec, 'start' | 'waitMode' | 'initialMessage'>,
    waitForIds: string[],
  ): JsonObject;
  actor(ref: string): Actor;
  liveActor(id: string): Actor;
  managed(actorId: string, targetId: string): Actor;
  isManaged(actorId: string, targetId: string): boolean;
  manager(actor: Actor): string;
  resolveContactEndpoint(actorId: string, ref: string): string;
  view(actor: Actor): Minion;
  handleOf(id: string): string;
  formatContacts(actorId: string): string;
  filesOf(minionId: string): string[];
  formatTouched(minionId: string): string | undefined;
  checkWaitEdges(target: Actor, edges: string[], mode?: WaitMode): void;
  armWaitFor(
    actor: Actor,
    waitActors: Actor[],
    waitMode: WaitMode | undefined,
    prompt?: string,
    senderId?: string,
    forceAwaitNext?: boolean,
  ): void;
  settleWaiter(waiter: Actor, fallbackDetail?: string): void;
  emitWait(actor: Actor, pending: string[]): void;
  notifyWaiters(targetId: string, state: 'idle' | 'failed' | 'retired'): void;
  sleep(actorId: string): { sleeping: true; wakeId: number };
  enqueue(from: string, to: string, content: string, metadata?: JsonObject, attachments?: AttachmentRef[]): Message;
  deadLetter(message: Message, reason: string): void;
  addUsage(id: string, usage: Usage): void;
  budgetTokens(): number;
  emit(event: RuntimeEvent): void;
  emitStall(reason: RuntimeStallReason, data?: JsonObject): void;
  changed(): void;
  stop(reason?: string, extra?: JsonObject): void;
  run(): Promise<RuntimeResult>;
}

export type { RetireResult, RunnerErrorKind };
