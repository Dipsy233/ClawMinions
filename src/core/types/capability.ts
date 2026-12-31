import type { AttachmentRef, JsonObject } from './common.js';
import type { RuntimeEvent, RuntimePort } from './runtime.js';

export interface CapabilityGrant {
  name: string;
  delegable: boolean;
  /** When true, the minion holds & can delegate this capability, but its tool schema is omitted until activated via cap.activate. */
  deferred?: boolean;
}
export interface CapabilityDefinition {
  name: string;
  description: string;
  parameters: JsonObject;
  /** Only the built-in wake-ending tool is active for every member. */
  readonly builtinSleep?: true;
  /** Built-in contact delivery. Exposed to runners only when enabled as a member default. */
  readonly builtinSend?: true;
  /** Read-only capabilities may execute concurrently within a contiguous batch. */
  readOnly?: boolean;
  /** Optional bundle/namespace name (e.g. "github", "browser") for grouped delegation and lazy discovery. */
  bundle?: string;
}
export interface CapabilityContext {
  minionId: string;
  /** One-shot text supplied by the runner outside model-controlled arguments. */
  draft?: string;
  /** Authorize a secondary operation against the live grants of this wake. */
  requireCapability?(name: string): void;
  /** Last matching ref in this member's claimed mail or inbox history, never another member's. */
  receivedAttachment?(matches: (ref: Readonly<AttachmentRef>) => boolean): AttachmentRef | undefined;
  workspace: string;
  signal: AbortSignal;
  runtime: RuntimePort;
  emit(event: RuntimeEvent): void;
}
export interface Capability extends CapabilityDefinition {
  /** Optional alternate/legacy names normalized to `name` by CapabilityRegistry (never sent in model tool schemas). */
  aliases?: readonly string[];
  execute(args: JsonObject, context: CapabilityContext): Promise<unknown>;
}
