import type { FileTelemetry, LedgerSummary } from '../../adapters/telemetry/index.js';
import type { AttachmentRef, CapabilityGrant, JsonObject, Message, RuntimeEvent, RuntimeResult } from '../../core/types/index.js';
import type { Runtime } from '../../core/runtime/index.js';
import type { LlmRunner } from '../../runners/llm-loop/index.js';

/** Accepted input and the separately observable durable turn boundary. */
export interface BackendTurn {
  runId: string;
  runDir: string;
  completion: Promise<RuntimeResult & { messages: Message[] }>;
}

/** Hosts that need a run directory and state before the first event can prepare in advance. */
export interface PreparedRun {
  status?: string;
  question?: string;
  /** Includes retained deliveries from earlier turns. */
  readonly hasUserMessages: boolean;
  submit(input?: string, attachments?: AttachmentRef[]): Promise<BackendTurn>;
  answer(input: string): Promise<BackendTurn>;
  stop(reason: string): void;
  settle(): BackendTurn;
  summary(): { summary: LedgerSummary; logPath: string; stateDirectory: string; minionsCount: number };
}

export interface LiveSession {
  runId: string;
  stateDirectory: string;
  runLogPath: string;
  telemetry: FileTelemetry;
  runtime: Runtime;
  runner: LlmRunner;
  initialGrants: CapabilityGrant[];
  /** Release the plugin/MCP generation captured during session creation. */
  releaseExtensions?: () => void;
  activeTurn?: Promise<RuntimeResult>;
  /** The terminal runtime event was emitted but its turn is still being persisted. */
  settling?: boolean;
  latestResult?: RuntimeResult;
  latestPersistedState?: Record<string, unknown>;
  pendingHydratedWaiting: boolean;
  resumedFromRunId?: string;
  finalStatus: string;
  running: boolean;
  /** Monotonic 1-based sequence counter for non-ephemeral persisted events in this run (0 when empty). */
  nextEventSeq: number;
  eventBuffer: Array<RuntimeEvent & { runId?: string; seq?: number }>;
}

export interface DeferredSession {
  runId: string;
  directory: string;
  state: JsonObject;
}
