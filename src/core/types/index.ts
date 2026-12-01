/** Minimal replaceable boundaries. No provider SDK, filesystem, process or Git imports. */
export type JsonObject = Record<string, unknown>;
export interface CapabilityGrant { name: string; delegable: boolean }
export interface Message {
  id: string;
  from: string;
  to: string;
  content: string;
  timestamp: string;
  metadata?: JsonObject;
}
export interface ToolCall { id: string; name: string; arguments: string }
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  toolCalls?: ToolCall[];
  toolCallId?: string;
}
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}
export interface CapabilityDefinition {
  name: string;
  description: string;
  parameters: JsonObject;
}
export interface MinionSpec {
  name: string;
  instructions: string;
  model: string;
  capabilities: CapabilityGrant[];
  contacts?: string[];
  initialMessage?: string;
  metadata?: JsonObject;
}
export interface Minion extends MinionSpec {
  id: string;
  parentId?: string;
  status: string;
  history: ChatMessage[];
}
export interface RunnerContext {
  minion: Readonly<Minion>;
  messages: Message[];
  history: ChatMessage[];
  capabilities: CapabilityDefinition[];
  workspace: string;
  signal: AbortSignal;
  invoke(name: string, args: JsonObject): Promise<unknown>;
  emit(event: RuntimeEvent): void;
}
export interface RunnerResult {
  text?: string;
  history?: ChatMessage[];
  usage?: Usage;
}
export interface Runner { run(context: RunnerContext): Promise<RunnerResult> }
export interface RuntimeEvent {
  type: string;
  timestamp?: string;
  minionId?: string;
  model?: string;
  durationMs?: number;
  usage?: Usage;
  data?: JsonObject;
}
export interface Telemetry { emit(event: RuntimeEvent): void }
export interface RuntimeLimits {
  maxMinions?: number;
  maxConcurrent?: number;
  maxTurns?: number;
  maxTokens?: number;
  maxDeadlockWakeups?: number;
}
export interface RuntimeResult {
  status: 'completed' | 'waiting' | 'stopped';
  output?: string;
  question?: string;
  reason?: string;
  turns: number;
  usage: Usage;
}
/** Capability plugins depend on this port, never the concrete runtime. */
export interface RuntimePort {
  readonly rootId: string;
  list(): Minion[];
  get(id: string): Minion;
  spawn(actorId: string, spec: MinionSpec): Promise<Minion>;
  configure(actorId: string, targetId: string, patch: Partial<MinionSpec>): Promise<Minion>;
  retire(actorId: string, targetId: string): Promise<void>;
  connect(actorId: string, leftId: string, rightId: string): void;
  send(fromId: string, toId: string, content: string, metadata?: JsonObject): void;
  askUser(actorId: string, question: string): void;
  complete(actorId: string, output: string): void;
  resetHistory(actorId: string, targetId: string, lesson: string): void;
}
export interface CapabilityContext {
  minionId: string;
  workspace: string;
  signal: AbortSignal;
  runtime: RuntimePort;
  emit(event: RuntimeEvent): void;
}
export interface Capability extends CapabilityDefinition {
  execute(args: JsonObject, context: CapabilityContext): Promise<unknown>;
}
export interface RuntimeOptions {
  workspace: string;
  runner: Runner;
  capabilities: Capability[];
  telemetry?: Telemetry;
  limits?: RuntimeLimits;
  /** If supplied, runtime persists transparent org snapshot after state changes. */
  persistState?: (state: JsonObject) => void | Promise<void>;
}
export interface SnapshotAdapter {
  capture(label?: string): Promise<string>;
  restore(id: string): Promise<void>;
  diff(id: string): Promise<string>;
}
export interface ModelConfig {
  model: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
  headers?: Record<string, string>;
}
export interface ModelRequest {
  model: string;
  messages: ChatMessage[];
  capabilities: CapabilityDefinition[];
  signal?: AbortSignal;
}
export interface ModelResponse {
  message: ChatMessage;
  usage: Usage;
}
export interface ModelAdapter { complete(request: ModelRequest): Promise<ModelResponse> }
