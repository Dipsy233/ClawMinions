import type { FileTelemetry } from '../adapters/telemetry/index.js';
import type { CapabilityGrant, JsonObject, RuntimeEvent, RuntimeResult } from '../core/types/index.js';
import type { Runtime } from '../core/runtime/index.js';
import type { LlmRunner } from '../runners/llm-loop/index.js';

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
