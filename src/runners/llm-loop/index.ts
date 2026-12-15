import { DEFAULT_COMPACT, type CompactConfig } from '../../core/types/index.js';
import { compactLimits, compactPrefix, messageTokens, planCompact, restoreCompact, summarize, textTokens } from './compact.js';
import type {
  AcceptanceGate, ChatMessage, JsonObject, ModelAdapter, ModelErrorKind, ModelStreamDelta, Runner, RunnerContext, RunnerResult, RuntimeEvent, ToolCall, Usage,
} from '../../core/types/index.js';

const MAX_TOOL_RESULT_CHARACTERS = 32_000;
/**
 * Only fold old tool outputs and bulky tool-call arguments once wire history crosses ~55k+ tokens (200k chars),
 * because cloud KV-cached tokens cost ~0.1x whereas mutating mid-history invalidates downstream prefix cache.
 */
const WIRE_FOLD_THRESHOLD_CHARS = 200_000;
const WIRE_FOLD_KEEP_RECENT = 6;
const WIRE_FOLD_STRIDE = 16;
const WIRE_FOLD_MIN_TOOL_CHARS = 1_200;
const asciiCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
function shortCacheKey(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  return `claw-${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
}
const REPEAT_NOTE = '\n[Runtime: same call and same result as earlier in this wake. If you are waiting for another minion, reply without tool calls to sleep until a message wakes you.]';

function formatAcceptanceGate(gate?: Readonly<AcceptanceGate>): string | undefined {
  if (!gate) return undefined;
  const parts: string[] = [];
  if (gate.requiredFiles?.length) parts.push(`requiredFiles=[${gate.requiredFiles.join(', ')}]`);
  if (gate.protectedPaths?.length) parts.push(`protectedPaths=[${gate.protectedPaths.join(', ')}]`);
  if (gate.forbiddenPatterns?.length) parts.push(`forbiddenPatterns=[${gate.forbiddenPatterns.join(', ')}]`);
  if (gate.command) parts.push(`command="${gate.command}"`);
  return parts.length ? `Acceptance gate (verified automatically on org.complete): ${parts.join('; ')}.` : undefined;
}

/**
 * Assemble a capability-gated, domain-agnostic system prompt for any minion at any depth.
 * Keeps messages[0] completely stable across steps (no per-step status churn) so provider KV prefix caches stay warm
 * across the entire conversation history; volatile step status is attached at the wire tail via buildStepContext().
 */
export function buildSystemPrompt(
  context: Pick<RunnerContext, 'minion' | 'workspace' | 'capabilities' | 'availableModels' | 'modelHints' | 'deferredBundles' | 'availableSkills' | 'acceptanceGate'>,
): string {
  const capNames = new Set(context.capabilities.map(c => c.name));
  const has = (name: string): boolean => capNames.has(name);
  const canDelegate = has('spawn') || has('spawn_team') || has('configure');
  const hasSend = has('send');
  const hasUserContact = Boolean(context.minion.contacts?.includes('user'));
  const hasWorkspace = has('read') || has('write') || has('edit') || has('ls') || has('search') || has('shell')
    || [...capNames].some(name => name.startsWith('workspace.'));

  const actorLine = context.minion.parentId
    ? `Current actor: ${context.minion.name} (${context.minion.id}) | Manager: ${context.minion.parentId}`
    : `Current actor: ${context.minion.name} (${context.minion.id})`;
  const scopeLine = context.minion.writablePaths?.length
    ? `\nAssigned writable scope: ${context.minion.writablePaths.join(', ')}`
    : '';

  const protocol: string[] = [
    'Runtime: Replying without tool calls ends this wake and sleeps at 0 tokens until a message wakes you—never poll. Batch independent tool calls in one reply.',
  ];

  if (canDelegate) {
    const mechanisms: string[] = [];
    if (has('spawn_team')) {
      mechanisms.push('spawn_team creates linked peers. sharedCapabilities grants common tools once; links alone do not grant send. waitFor collects final replies at 0 tokens; manager transfers parentId, configure/retire authority, and failure routing to a peer.');
    }
    if (has('spawn')) mechanisms.push('spawn creates one member.');
    if (has('configure')) mechanisms.push('configure adjusts existing members.');
    if (has('spawn') || has('spawn_team')) mechanisms.push('seedFiles preloads workspace slices into the first message instead of a separate read turn.');
    const userShareHint = hasUserContact ? ' Share "user" via contacts: ["user"] or connect so a member can message the user directly.' : '';
    const stepBackHint = (has('spawn') || has('spawn_team')) ? ' stepBack:true sleeps after launch.' : '';
    protocol.push(`Delegation: ${mechanisms.join(' ')} Grant only needed tools; delegable:true allows onward grants.${userShareHint}${stepBackHint}`);
  }
  if (has('wait')) {
    protocol.push('Use wait (all/any) for dependencies. It also returns unread final replies from idle members.');
  }

  if (hasWorkspace) {
    const shellHint = has('shell')
      ? ' Use shell for execution and verification; its working directory is the workspace. Filter verbose output at the source.'
      : '';
    protocol.push(
      `Workspace: Use relative paths inside the shared workspace (never "../"), and reference file paths/line ranges when messaging peers instead of pasting large contents.${shellHint}`,
    );
  }

  if (hasUserContact && hasSend) {
    protocol.push('User contact: "user" is in your contacts. Use send({ to: "user", content }) to ask questions, share updates, or reply to the user (plain text replies never reach the user).');
  }
  if (hasSend) {
    protocol.push('Messaging: Coordinate with connected peers via send. When awaited (waitFor / wait), reply concisely without tool calls so your summary and touchedFiles settle waiters automatically.');
  } else {
    protocol.push('Completion: When your assignment is finished, reply concisely without tool calls so your summary flows downstream.');
  }

  if (has('snapshot')) {
    protocol.push('Snapshots: snapshot captures workspace state.');
  }
  if (has('restore')) {
    protocol.push('restore rolls back workspace files and resets target history with a concise lesson (external/network side effects are not undone).');
  }

  // Order shared sections FIRST (protocol -> workspace -> shared catalogs -> Team brief) and per-member
  // identity/instructions LAST so co-workers sharing a model & capability set hit each other's Step-1 KV prefix cache.
  const sections: string[] = [
    protocol.join('\n'),
    `Workspace: ${context.workspace}`,
  ];

  if (canDelegate) {
    const meta: string[] = [];
    const delegable = context.minion.capabilities
      .filter(g => g.delegable && g.deferred !== true)
      .map(g => g.name)
      .sort(asciiCompare);
    if (delegable.length) meta.push(`Delegable capabilities: ${delegable.join(', ')}`);
    if (context.availableModels?.length) {
      const aliases = context.availableModels.map(alias => {
        const hint = context.modelHints?.[alias]?.trim();
        return hint ? `${alias} (${hint})` : alias;
      });
      meta.push(`Available model aliases: ${aliases.join(', ')}`);
    }
    if (meta.length) sections.push(meta.join('\n'));
  }

  if (context.deferredBundles?.length) {
    const list = context.deferredBundles.map(b => `${b.bundle} (${b.count} tools)`).join(', ');
    const action = has('activate_tools')
      ? canDelegate ? 'delegate "bundle:<name>" to members who need them (or with deferred:true + activate_tools), or call activate_tools for yourself' : 'call activate_tools to load when needed'
      : 'delegate with "bundle:<name>"';
    sections.push(`Deferred capability bundles (${action}): ${list}`);
  }

  if (context.availableSkills?.length && has('skill')) {
    const list = context.availableSkills.map(s => `${s.name} (${s.description})`).join('; ');
    const action = canDelegate
      ? 'call skill(name) to read full instructions, or delegate skill to specialists'
      : 'call skill(name) to read full instructions when relevant';
    sections.push(`Available skills (${action}): ${list}`);
  }

  if (context.minion.brief?.trim()) {
    sections.push(`Team brief (shared mission & contracts):\n${context.minion.brief.trim()}`);
  }

  sections.push(`${actorLine}${scopeLine}\n\n${context.minion.instructions}`);

  return sections.join('\n\n');
}

/** Build ephemeral per-step status lines attached only at the wire tail (never mutating system or persisted history). */
export function buildStepContext(
  context: Pick<RunnerContext, 'capabilities' | 'teamSummary' | 'awaitedBy' | 'capacityStatus' | 'budgetStatus' | 'workspaceOverview'> & { gateUpdate?: string },
  options: { step: number; maxSteps: number },
): string | undefined {
  const capNames = new Set(context.capabilities.map(c => c.name));
  const hasSend = capNames.has('send') || capNames.has('org.send');
  const dynamic: string[] = [];
  if (context.workspaceOverview?.trim()) dynamic.push(context.workspaceOverview.trim());
  if (context.gateUpdate) dynamic.push(context.gateUpdate);
  const team = context.teamSummary?.();
  if (team) dynamic.push(`Live teammates: ${team}`);
  const waiters = context.awaitedBy?.();
  if (waiters?.length) {
    dynamic.push(`Awaited by: ${waiters.join(', ')} (reply without tool calls when done—your summary and touchedFiles settle their wait automatically; do not call send just to report completion).`);
  }
  const capacity = context.capacityStatus?.();
  if (capacity) dynamic.push(capacity);
  const budget = context.budgetStatus?.();
  if (budget) dynamic.push(budget);
  if (options.maxSteps > 1 && options.step === options.maxSteps - 1) {
    dynamic.push(
      `Final step (${options.step + 1}/${options.maxSteps}) of this wake (step limit reached—summarize immediately): ${hasSend ? 'reply via send(yield:true) or without tool calls' : 'summarize and reply without tool calls to finish cleanly'}.`,
    );
  } else if (options.maxSteps > 2 && options.step === options.maxSteps - 2) {
    dynamic.push(
      `Step limit low (${options.step + 1}/${options.maxSteps}, 2 steps remaining in this wake): wrap up and summarize now${hasSend ? ' (send your reply via send(yield:true) or reply without tool calls)' : ' (reply concisely without tool calls)'}.`,
    );
  }
  return dynamic.length ? dynamic.join('\n') : undefined;
}

/** Attach ephemeral step status to the tail message on the wire so all preceding messages keep an identical KV prefix. */
export function attachStepContext(messages: ChatMessage[], stepContext?: string): ChatMessage[] {
  if (!stepContext || messages.length === 0) return messages;
  const last = messages[messages.length - 1]!;
  if (last.role !== 'user' && last.role !== 'tool') return messages;
  const prefix = last.content ?? '';
  const suffix = `${prefix ? '\n\n' : ''}[Runtime status]\n${stepContext}`;
  const contentParts = last.contentParts?.length
    ? [...last.contentParts, { type: 'text' as const, text: `\n\n[Runtime status]\n${stepContext}` }]
    : undefined;
  return [...messages.slice(0, -1), { ...last, bodyLength: last.bodyLength ?? prefix.length, content: prefix + suffix, ...(contentParts ? { contentParts } : {}) }];
}

/** After the budget warning, shrink only already-incomplete shell output, not successful full results. */
function shellPreview(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const result = value as JsonObject;
  if (result.truncated !== true || typeof result.stdout !== 'string' || typeof result.stderr !== 'string') return undefined;
  const clip = (s: string) => s.length > 3200
    ? `${s.slice(0, 1500)}\n[... output truncated for budget; narrow the command output ...]\n${s.slice(-1500)}`
    : s;
  return toolText({ ...result, stdout: clip(result.stdout), stderr: clip(result.stderr) });
}

function toolText(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? 'null';
  if (text.length <= MAX_TOOL_RESULT_CHARACTERS) return text;
  const half = MAX_TOOL_RESULT_CHARACTERS / 2;
  return `${text.slice(0, half)}\n\n[Tool result truncated: ${text.length} characters. Request a narrower range or write large results to a workspace file.]\n\n${text.slice(-half)}`;
}

const MAX_EVENT_RESULT_PREVIEW = 2_400;
function formatToolResultPreview(toolName: string, value: unknown, fallbackText: string): string {
  const clip = (s: string): string => s.length <= MAX_EVENT_RESULT_PREVIEW
    ? s
    : `${s.slice(0, 1500)}\n… (${s.length - 2200} chars omitted) …\n${s.slice(-700)}`;
  if ((toolName === 'shell' || toolName === 'workspace.shell') && value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as JsonObject;
    const parts: string[] = [];
    if (typeof obj.stdout === 'string' && obj.stdout.trim()) parts.push(obj.stdout.trimEnd());
    if (typeof obj.stderr === 'string' && obj.stderr.trim()) parts.push(`[stderr]\n${obj.stderr.trimEnd()}`);
    const exitNote = typeof obj.exitCode === 'number' ? `exit ${obj.exitCode}` : '';
    const body = parts.join('\n\n') || (exitNote ? `(${exitNote}, no output)` : '(no output)');
    return clip(body);
  }
  return clip(fallbackText);
}

function nextNonWs(text: string, start: number): { ch: string; idx: number } {
  let idx = start;
  while (idx < text.length) {
    const c = text.charCodeAt(idx);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) return { ch: text[idx]!, idx };
    idx++;
  }
  return { ch: '', idx };
}

/**
 * Deterministic fallback repair for common LLM tool-argument JSON slips (unescaped quotes or raw
 * newlines/tabs inside long prose strings, or trailing commas before } / ]). Never called when JSON.parse succeeds.
 */
export function repairJsonArguments(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return undefined;
  const stack: Array<'{' | '['> = [];
  let expectKey = false;
  let inString = false;
  let isKey = false;
  let escaped = false;
  let out = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (!inString) {
      if (ch === '{') { stack.push('{'); expectKey = true; out += ch; }
      else if (ch === '[') { stack.push('['); expectKey = false; out += ch; }
      else if (ch === '}' || ch === ']') { stack.pop(); expectKey = false; out += ch; }
      else if (ch === ',') {
        const next = nextNonWs(trimmed, i + 1);
        if (next.ch === '}' || next.ch === ']') continue;
        expectKey = stack[stack.length - 1] === '{';
        out += ch;
      } else if (ch === ':') { expectKey = false; out += ch; }
      else if (ch === '"') { inString = true; isKey = expectKey; expectKey = false; out += ch; }
      else out += ch;
      continue;
    }
    if (escaped) { escaped = false; out += ch; continue; }
    if (ch === '\\') { escaped = true; out += ch; continue; }
    if (ch === '\n') { out += '\\n'; continue; }
    if (ch === '\r') { out += '\\r'; continue; }
    if (ch === '\t') { out += '\\t'; continue; }
    const code = ch.charCodeAt(0);
    if (code < 0x20) { out += `\\u${code.toString(16).padStart(4, '0')}`; continue; }
    if (ch === '"') {
      const next = nextNonWs(trimmed, i + 1);
      let closes = false;
      if (isKey) {
        closes = next.ch === ':';
      } else {
        const top = stack[stack.length - 1];
        if (next.ch === '') {
          closes = true;
        } else if ((next.ch === '}' && top === '{') || (next.ch === ']' && top === '[')) {
          const after = nextNonWs(trimmed, next.idx + 1).ch;
          closes = after === '' || after === ',' || after === '}' || after === ']';
        } else if (next.ch === ',') {
          const after = nextNonWs(trimmed, next.idx + 1).ch;
          closes = top === '{'
            ? (after === '"' || after === '}')
            : (after === '"' || after === '{' || after === '[' || after === ']' || after === '-' || (after >= '0' && after <= '9') || after === 't' || after === 'f' || after === 'n');
        }
      }
      if (closes) { inString = false; out += '"'; }
      else out += '\\"';
      continue;
    }
    out += ch;
  }
  return out;
}

function argumentsObject(call: ToolCall, onRepaired?: () => void): JsonObject {
  let args: unknown;
  try {
    args = JSON.parse(call.arguments);
  } catch (error) {
    const truncHint = call.arguments.length > 2_000 && !/[}\]]\s*$/.test(call.arguments)
      ? ' Tool arguments appear truncated mid-stream (likely output token limit); write a more concise payload or split into smaller edit steps.'
      : ' Retry with a JSON object matching the tool schema.';
    const repaired = repairJsonArguments(call.arguments);
    if (repaired !== undefined) {
      try {
        args = JSON.parse(repaired);
        onRepaired?.();
      } catch {
        throw new Error(`Invalid JSON arguments for ${call.name}: ${errorText(error)}.${truncHint}`);
      }
    } else {
      throw new Error(`Invalid JSON arguments for ${call.name}: ${errorText(error)}.${truncHint}`);
    }
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error(`Arguments for ${call.name} must be a JSON object, not null, an array, or a primitive.`);
  }
  return args as JsonObject;
}

/** Same call regardless of whitespace in the model's JSON arguments. */
function callKey(call: ToolCall): string {
  let args = call.arguments;
  try { args = JSON.stringify(JSON.parse(call.arguments)); } catch { /* keep raw text */ }
  return `${call.name}\u0000${args}`;
}

function copyMessage(message: ChatMessage): ChatMessage {
  return {
    ...message,
    ...(message.contentParts ? { contentParts: structuredClone(message.contentParts) } : {}),
    ...(message.toolCalls ? { toolCalls: message.toolCalls.map(call => ({ ...call })) } : {}),
    ...(message.providerData ? { providerData: structuredClone(message.providerData) } : {}),
  };
}

function messageWireChars(message: ChatMessage): number {
  let chars = 0;
  if (message.contentParts?.length) {
    for (const part of message.contentParts) if (part.type === 'text') chars += part.text.length;
  } else {
    chars += message.content?.length ?? 0;
  }
  if (message.toolCalls?.length) {
    for (const call of message.toolCalls) chars += call.arguments.length;
  }
  return chars;
}

function foldToolCallArguments(call: ToolCall): ToolCall {
  if (call.arguments.length <= WIRE_FOLD_MIN_TOOL_CHARS) return call;
  let parsed: unknown;
  try {
    parsed = JSON.parse(call.arguments);
  } catch {
    return call;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return call;
  const obj = parsed as Record<string, unknown>;
  let folded: Record<string, unknown> | undefined;
  if ((call.name === 'write' || call.name === 'workspace.write') && typeof obj.path === 'string' && typeof obj.content === 'string') {
    folded = {
      path: obj.path,
      content: `[earlier tool argument folded (${obj.content.length} chars written to ${obj.path}); use read if needed]`,
    };
  } else if ((call.name === 'edit' || call.name === 'workspace.edit') && typeof obj.path === 'string') {
    folded = {
      path: obj.path,
      oldText: '[folded]',
      newText: `[earlier edit argument folded (${call.arguments.length} chars applied to ${obj.path}); use read if needed]`,
    };
  } else if ((call.name === 'spawn' || call.name === 'org.spawn') && typeof obj.instructions === 'string' && obj.instructions.length > 500) {
    folded = {
      ...obj,
      instructions: `${obj.instructions.slice(0, 240)}… [folded ${obj.instructions.length} chars; use members({id}) if needed]`,
      ...(typeof obj.initialMessage === 'string' && obj.initialMessage.length > 350
        ? { initialMessage: `${obj.initialMessage.slice(0, 200)}… [folded ${obj.initialMessage.length} chars]` }
        : {}),
    };
  } else if ((call.name === 'spawn_team' || call.name === 'org.spawn_team') && Array.isArray(obj.members)) {
    folded = {
      ...obj,
      ...(typeof obj.brief === 'string' && obj.brief.length > 500
        ? { brief: `${obj.brief.slice(0, 240)}… [folded ${obj.brief.length} chars]` }
        : {}),
      members: obj.members.map(raw => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
        const m = raw as Record<string, unknown>;
        return {
          ...m,
          ...(typeof m.instructions === 'string' && m.instructions.length > 400
            ? { instructions: `${m.instructions.slice(0, 200)}… [folded ${m.instructions.length} chars]` }
            : {}),
          ...(typeof m.initialMessage === 'string' && m.initialMessage.length > 300
            ? { initialMessage: `${m.initialMessage.slice(0, 160)}… [folded ${m.initialMessage.length} chars]` }
            : {}),
        };
      }),
    };
  }
  if (!folded) return call;
  const serialized = JSON.stringify(folded);
  return serialized.length + 120 < call.arguments.length ? { ...call, arguments: serialized } : call;
}

/** Deterministic wire-only folding of old bulky tool outputs and write/spawn arguments in fixed stride blocks so consecutive steps keep an identical KV cache prefix. */
export function compactWireHistory(
  history: ChatMessage[],
  threshold = WIRE_FOLD_THRESHOLD_CHARS,
  options: { keepRecent?: number; aggressive?: boolean } = {},
): ChatMessage[] {
  const keepRecent = options.keepRecent ?? WIRE_FOLD_KEEP_RECENT;
  const aggressive = options.aggressive === true;
  let totalChars = 0;
  for (const m of history) totalChars += messageWireChars(m);
  if ((!aggressive && totalChars <= threshold) || history.length <= keepRecent) return history;
  const rawCutoff = history.length - keepRecent;
  const cutoff = aggressive
    ? rawCutoff
    : rawCutoff >= WIRE_FOLD_STRIDE
      ? Math.floor(rawCutoff / WIRE_FOLD_STRIDE) * WIRE_FOLD_STRIDE
      : rawCutoff >= 6
        ? 6
        : rawCutoff >= 3
          ? 3
          : rawCutoff;
  return history.map((m, index) => {
    if (index >= cutoff) return m;
    if (m.role === 'tool' && m.content && m.content.length > WIRE_FOLD_MIN_TOOL_CHARS) {
      const omitted = m.content.length - 700;
      return {
        ...m,
        content: `${m.content.slice(0, 400)}\n[... ${omitted} chars of earlier tool output folded; re-read if needed ...]\n${m.content.slice(-300)}`,
      };
    }
    if (aggressive && m.role === 'user' && m.source && m.source.from !== 'user' && index > 0 && m.content && m.content.length > 2_400 && !m.contentParts?.length) {
      const omitted = m.content.length - 1_000;
      return {
        ...m,
        content: `${m.content.slice(0, 600)}\n[... ${omitted} chars of earlier message folded to fit context window ...]\n${m.content.slice(-400)}`,
      };
    }
    if (m.role === 'assistant' && m.toolCalls?.some(c => c.arguments.length > WIRE_FOLD_MIN_TOOL_CHARS)) {
      let changed = false;
      const nextCalls = m.toolCalls.map(c => {
        const next = foldToolCallArguments(c);
        if (next !== c) changed = true;
        return next;
      });
      return changed ? { ...m, toolCalls: nextCalls } : m;
    }
    return m;
  });
}

export interface LlmRunnerOptions {
  compact?: CompactConfig;
  /** Model requests per wake. Default 0 (unlimited; >= 1 caps steps per wake). */
  maxSteps?: number;
  /** Consecutive steps whose calls all repeat an earlier call with an identical result before the wake pauses. Default 3 (0 disables). */
  maxStalledSteps?: number;
  /** Consecutive steps where every executed tool call errored before the wake pauses. Default max(maxStalledSteps + 1, 4) (0 disables). */
  maxConsecutiveErrorSteps?: number;
  /** Max concurrent executions within a contiguous read-only tool batch. Default 8. */
  maxReadConcurrency?: number;
}

async function runBounded<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length <= concurrency) return Promise.all(items.map(fn));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await fn(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

/** One wake = a tool loop; the runtime, not this runner, owns actor histories. */
export class LlmRunner implements Runner {
  private compactConfig: Required<CompactConfig>;
  /** A running wake keeps its current policy. */
  setCompactConfig(config: CompactConfig): void {
    this.compactConfig = { ...DEFAULT_COMPACT, ...config };
  }
  private readonly maxSteps: number;
  private readonly maxStalledSteps: number;
  private readonly maxConsecutiveErrorSteps: number;
  private readonly maxReadConcurrency: number;

  constructor(
    private readonly adapter: ModelAdapter,
    { compact, maxSteps = 0, maxStalledSteps = 3, maxConsecutiveErrorSteps, maxReadConcurrency = 8 }: LlmRunnerOptions = {},
  ) {
    this.compactConfig = { ...DEFAULT_COMPACT, ...compact };
    if (!Number.isSafeInteger(maxSteps) || maxSteps < 0) throw new Error('maxSteps must be a nonnegative integer (0 = unlimited)');
    if (!Number.isSafeInteger(maxStalledSteps) || maxStalledSteps < 0) throw new Error('maxStalledSteps must be a nonnegative integer');
    const errorLimit = maxConsecutiveErrorSteps ?? (maxStalledSteps > 0 ? Math.max(maxStalledSteps + 1, 4) : 4);
    if (!Number.isSafeInteger(errorLimit) || errorLimit < 0) throw new Error('maxConsecutiveErrorSteps must be a nonnegative integer');
    if (!Number.isSafeInteger(maxReadConcurrency) || maxReadConcurrency < 1) throw new Error('maxReadConcurrency must be a positive integer');
    this.maxSteps = maxSteps;
    this.maxStalledSteps = maxStalledSteps;
    this.maxConsecutiveErrorSteps = errorLimit;
    this.maxReadConcurrency = maxReadConcurrency;
  }
  async run(context: RunnerContext): Promise<RunnerResult> {
    // Never mutate context.history: reset/rollback can replace it while a turn is running.
    const history = context.history.map(copyMessage);
    const savedCompact = context.minion.compact;
    let compact = restoreCompact(history, savedCompact);
    const { enabled, thresholdPercent, maxRequests } = this.compactConfig;
    // One assistant record per accepted ordinary response. Retained tail calls predate the reset.
    let requests = 0;
    if (enabled && maxRequests > 0) {
      for (let i = compact?.requestStart ?? compact?.end ?? 0; i < history.length; i++) {
        if (history[i]!.role === 'assistant') requests++;
      }
    }
    let prefix = compact ? compactPrefix(history, compact) : [];
    const compactResult = () => compact ?? (savedCompact ? null : undefined);
    const usage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let text: string | undefined;
    const emit = (event: RuntimeEvent): void => context.emit({
      minionId: context.minion.id, model: context.minion.model, ...event,
    });
    // Partial history is always returned, so completed steps and consumed messages survive a failure.
    const result = (error?: string, yieldReason?: string): RunnerResult => ({
      history,
      ...(compactResult() !== undefined ? { compact: compactResult() } : {}),
      usage,
      ...(text === undefined ? {} : { text }),
      ...(error === undefined ? {} : { error }),
      ...(yieldReason === undefined ? {} : { yieldReason }),
    });
    if (context.signal.aborted) return result();
    const appendMessages = (incoming: typeof context.messages): void => {
      for (const message of incoming) {
        history.push({
          role: 'user',
          source: { id: message.id, from: message.from },
          content: `[Message ${message.id} from ${message.from} at ${message.timestamp}]\n${message.content}`,
        });
      }
    };
    const isFreshHistory = history.length === 0;
    const pinnedGate = context.initialAcceptanceGate !== undefined
      ? (context.initialAcceptanceGate ?? undefined)
      : (isFreshHistory ? context.acceptanceGate : undefined);
    let lastGateLine = formatAcceptanceGate(pinnedGate) ?? '';
    let overviewSent = !isFreshHistory || !context.workspaceOverview?.trim();
    appendMessages(context.messages);

    const accumulateUsage = (delta: Usage): void => {
      usage.inputTokens += delta.inputTokens;
      usage.outputTokens += delta.outputTokens;
      usage.totalTokens += delta.totalTokens;
      if (delta.cachedInputTokens !== undefined) {
        usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + delta.cachedInputTokens;
      }
      if (delta.cacheWriteInputTokens !== undefined) {
        usage.cacheWriteInputTokens = (usage.cacheWriteInputTokens ?? 0) + delta.cacheWriteInputTokens;
      }
      if (delta.reasoningTokens !== undefined) {
        usage.reasoningTokens = (usage.reasoningTokens ?? 0) + delta.reasoningTokens;
      }
    };
    const seen = new Map<string, { content: string; index: number }>();
    const previews = new Map<number, { original?: number; length: number; text: string }>();
    const projectHistory = (aggressive: boolean, threshold: number): ChatMessage[] => {
      const start = compact?.end ?? 0;
      const tail = start ? history.slice(start) : history;
      const wire = aggressive
        ? compactWireHistory(tail, 0, { keepRecent: 2, aggressive: true })
        : compactWireHistory(tail, threshold);
      const projected = previews.size ? wire.slice() : wire;
      for (const [index, { original, length, text }] of previews) {
        if (index < start || (original !== undefined && (original < start || wire[original - start] !== history[original]))) continue;
        if (wire[index - start] !== history[index]) continue;
        const message = wire[index - start]!;
        projected[index - start] = { ...message, content: text + message.content!.slice(length) };
      }
      return start ? [...prefix, ...projected] : projected;
    };
    const toolErrorStreak = new Map<string, number>();
    let lastTeamKey = '';
    let lastWaitersKey = '';
    let lastCapacity: string | undefined;
    let stalled = 0;
    let consecutiveErrorSteps = 0;
    let consecutiveTruncations = 0;
    let forceAggressiveFold = false;
    let overflowError: string | undefined;
    let compactBlocked = false;
    let refreshStatus = false;
    for (let step = 0; this.maxSteps === 0 || step < this.maxSteps; step++) {
      if (context.signal.aborted) return result();
      const pause = context.yieldRequested?.();
      if (pause) {
        emit({ type: 'runner.yield', data: { reason: pause, steps: step } });
        return result();
      }
      if (step > 0) {
        const extra = context.drainMessages?.() ?? [];
        if (extra.length) { appendMessages(extra); stalled = 0; consecutiveErrorSteps = 0; consecutiveTruncations = 0; toolErrorStreak.clear(); }
      }
      // Keep messages[0] acceptanceGate pinned to this wake's initial snapshot so mid-wake gate updates never bust
      // the system prefix KV cache; any mid-wake gate change is emitted append-only in buildStepContext below.
      const capabilities = context.capabilities;
      const isCoordinator = capabilities.some(c =>
        c.name === 'spawn' || c.name === 'spawn_team' || c.name === 'wait' || c.name === 'configure' || c.name === 'retire'
        || c.name === 'org.spawn' || c.name === 'org.spawn_team' || c.name === 'org.wait' || c.name === 'org.configure' || c.name === 'org.retire',
      );
      const hasComplete = capabilities.some(c => c.name === 'org.complete');
      const system: ChatMessage = {
        role: 'system',
        content: buildSystemPrompt({
          minion: context.minion,
          workspace: context.workspace,
          capabilities,
          availableModels: context.availableModels,
          modelHints: context.modelHints,
          deferredBundles: context.deferredBundles,
          availableSkills: context.availableSkills,
          acceptanceGate: pinnedGate,
        }),
      };
      let gateUpdate: string | undefined;
      if (hasComplete) {
        const currentGateLine = formatAcceptanceGate(context.acceptanceGate) ?? '';
        if (refreshStatus || currentGateLine !== lastGateLine) {
          lastGateLine = currentGateLine;
          gateUpdate = currentGateLine || 'Acceptance gate cleared.';
        }
      }
      const refreshAfterCompact = refreshStatus;
      refreshStatus = false;
      const workspaceOverview = !overviewSent ? context.workspaceOverview : undefined;
      if (workspaceOverview) overviewSent = true;
      const stepContext = buildStepContext(
        {
          capabilities,
          workspaceOverview,
          gateUpdate,
          teamSummary: () => {
            const raw = context.teamSummary?.();
            if (!raw) return undefined;
            const key = isCoordinator
              ? raw.replace(/, \d+ queued/g, '')
              : raw.replace(/\((?:running|queued)(?=[,)])/g, '(active');
            if (key === lastTeamKey) return undefined;
            lastTeamKey = key;
            return raw;
          },
          awaitedBy: () => {
            const waiters = context.awaitedBy?.();
            const key = waiters?.join(',') ?? '';
            if (!waiters?.length || key === lastWaitersKey) return undefined;
            lastWaitersKey = key;
            return waiters;
          },
          capacityStatus: () => {
            const current = context.capacityStatus?.();
            if (current === lastCapacity) return undefined;
            lastCapacity = current;
            return current;
          },
          budgetStatus: context.budgetStatus,
        },
        { step, maxSteps: this.maxSteps },
      );
      if (stepContext && history.length > 0) {
        const updated = attachStepContext(history, stepContext);
        history[history.length - 1] = updated[updated.length - 1]!;
      }
      const model = context.minion.model;
      const ctxWin = this.adapter.contextWindowTokens?.(model);
      const foldThreshold = ctxWin ? Math.max(16_000, Math.floor(ctxWin * 2.2)) : WIRE_FOLD_THRESHOLD_CHARS;
      const wireHistory = projectHistory(forceAggressiveFold, foldThreshold);
      const messages = [system, ...wireHistory];
      const byCount = maxRequests > 0 && requests >= maxRequests;
      const canSummarize = enabled && !compactBlocked && !context.budgetStatus?.() && (this.maxSteps === 0 || step + 1 < this.maxSteps);
      if (canSummarize && (ctxWin || byCount || forceAggressiveFold)) {
        const fixed = messageTokens([system]) + textTokens(JSON.stringify(capabilities));
        const before = fixed + messageTokens(wireHistory);
        const window = ctxWin ?? before;
        const { trigger, summary } = compactLimits(window, this.adapter.outputReserveTokens?.(model), thresholdPercent);
        const plan = (forceAggressiveFold || byCount || before >= trigger) && planCompact(history, compact, window);
        const tail = plan ? compactWireHistory(history.slice(plan.end), foldThreshold) : [];
        const retained = fixed + messageTokens(tail);
        if (plan && (forceAggressiveFold || byCount || retained + summary < trigger)) {
          compactBlocked = true;
          const started = performance.now();
          const candidate = await summarize(plan, this.adapter, model, step + 1, context.signal, emit, accumulateUsage);
          if (context.signal.aborted) return result();
          let after = before;
          if (candidate) {
            const candidatePrefix = compactPrefix(history, candidate);
            after = retained + messageTokens(candidatePrefix);
            if (after < before) {
              compact = candidate;
              requests = 0;
              prefix = candidatePrefix;
              refreshStatus = true;
              overflowError = undefined;
              lastTeamKey = lastWaitersKey = '';
              lastCapacity = undefined;
              context.checkpoint?.(history, text, compact);
            }
          }
          emit({ type: 'context.compact', model, durationMs: performance.now() - started,
            data: { before, after, end: plan.end, applied: after < before, reason: forceAggressiveFold ? 'overflow' : byCount ? 'requests' : 'threshold' } });
          // Count this request as a step. Recheck cancellation, budget, mail and live configuration.
          continue;
        }
      }
      if (overflowError) return result(overflowError);
      const scopeKey = context.minion.brief ?? capabilities.map(c => c.name).join(',');
      const cacheKey = shortCacheKey(`${context.workspace}\0${model}\0${scopeKey}`);
      const modelStarted = performance.now();
      const requestId = `${context.minion.id}:s${step + 1}:${Math.round(modelStarted)}`;
      emit({ type: 'model.start', model, ephemeral: true, data: { step: step + 1, requestId } });
      let pendingKind: ModelStreamDelta['kind'] | null = null;
      let pendingBuf = '';
      let deltaTimer: ReturnType<typeof setTimeout> | null = null;
      const flushDelta = (): void => {
        if (deltaTimer !== null) { clearTimeout(deltaTimer); deltaTimer = null; }
        if (!pendingKind || !pendingBuf) return;
        emit({ type: 'model.delta', model, ephemeral: true, data: { step: step + 1, requestId, kind: pendingKind, delta: pendingBuf } });
        pendingBuf = '';
      };
      const onDelta = (delta: ModelStreamDelta): void => {
        if (!delta.text) return;
        if (pendingKind && pendingKind !== delta.kind) flushDelta();
        const isFirst = pendingKind === null;
        pendingKind = delta.kind;
        pendingBuf += delta.text;
        if (isFirst || pendingBuf.length >= 240) {
          flushDelta();
        } else if (deltaTimer === null) {
          deltaTimer = setTimeout(flushDelta, 75);
        }
      };
      let response;
      try {
        response = await this.adapter.complete({
          model,
          messages, capabilities, signal: context.signal, cacheKey,
          onRetry: info => emit({ type: 'model.retry', model, data: { ...info } }),
          onDelta,
        });
      } catch (error) {
        flushDelta();
        const msg = errorText(error);
        const meta = (error && typeof error === 'object')
          ? error as { usage?: Usage; requestBytes?: number; attempts?: number; code?: string; kind?: ModelErrorKind; status?: number }
          : {};
        const inferredKind: ModelErrorKind = meta.kind
          ?? (meta.code === 'length' || /finish_reason=length/i.test(msg)
            ? 'length'
            : /context.?length.?exceeded|maximum context length|prompt is too long|too many tokens|exceeds the maximum number of tokens/i.test(msg)
              ? 'context_length'
              : /credential|api.?key|unauthorized/i.test(msg)
                ? 'auth'
                : /insufficient_quota|quota|billing/i.test(msg)
                  ? 'quota'
                  : /stream stalled/i.test(msg)
                    ? 'stream_idle'
                    : /timed? ?out/i.test(msg)
                      ? 'timeout'
                      : /429|rate.?limit/i.test(msg)
                        ? 'rate_limit'
                        : 'upstream');
        if (meta.usage) accumulateUsage(meta.usage);
        emit({
          type: 'model.error',
          model,
          durationMs: performance.now() - modelStarted,
          ...(meta.usage ? { usage: meta.usage } : {}),
          data: {
            requestId,
            error: msg,
            kind: inferredKind,
            aborted: context.signal.aborted,
            ...(meta.status === undefined ? {} : { status: meta.status }),
            ...(meta.requestBytes === undefined ? {} : { requestBytes: meta.requestBytes }),
            ...(meta.attempts === undefined ? {} : { attempts: meta.attempts }),
          },
        });
        if (context.signal.aborted) return result();
        const hasMoreSteps = this.maxSteps === 0 || step + 1 < this.maxSteps;
        if (inferredKind === 'context_length' && !forceAggressiveFold && hasMoreSteps) {
          // Retrying an identical oversized request only consumes another step.
          const smaller = projectHistory(true, foldThreshold);
          const chars = (items: ChatMessage[]) => items.reduce((sum, item) => sum + messageWireChars(item), 0);
          if (chars(smaller) >= chars(wireHistory)) overflowError = msg;
          forceAggressiveFold = true;
          consecutiveErrorSteps++;
          continue;
        }
        const isLengthTruncated = inferredKind === 'length';
        if (isLengthTruncated && consecutiveTruncations === 0 && hasMoreSteps) {
          consecutiveTruncations++;
          consecutiveErrorSteps++;
          history.push({
            role: 'user',
            content: '[Runtime: your previous response hit the model output token limit (finish_reason=length) and was discarded because truncated tool calls cannot execute safely. Retry in smaller chunks: use targeted edit or ranged writes, avoid echoing large text, and emit fewer tool calls per reply.]',
          });
          context.checkpoint?.(history, text, compactResult());
          continue;
        }
        return result(msg);
      }
      flushDelta();
      consecutiveTruncations = 0;
      if (refreshAfterCompact) compactBlocked = false;
      forceAggressiveFold = false;
      accumulateUsage(response.usage);
      const reasoningSummary = response.message.reasoningContent?.trim().slice(0, 6_000);
      const contentPreview = response.message.content?.trim().slice(0, 4_000);
      emit({
        type: 'model.complete', model, durationMs: performance.now() - modelStarted, usage: response.usage,
        data: {
          step: step + 1,
          requestId,
          toolCount: capabilities.length,
          promptCharacters: messages.reduce((sum, message) => sum + messageWireChars(message), 0),
          toolDescriptionCharacters: JSON.stringify(capabilities).length,
          ...(reasoningSummary ? { reasoning: reasoningSummary } : {}),
          ...(contentPreview ? { contentPreview } : {}),
          ...(response.ttftMs === undefined ? {} : { ttftMs: response.ttftMs }),
          ...(response.requestBytes === undefined ? {} : { requestBytes: response.requestBytes }),
          ...(response.attempts === undefined ? {} : { attempts: response.attempts }),
        },
      });
      if (response.message.role !== 'assistant') return result('ModelAdapter must return an assistant message');
      requests++;
      const assistant = copyMessage(response.message);
      history.push(assistant);
      if (assistant.content !== null) text = assistant.content;
      const calls = assistant.toolCalls ?? [];
      if (!calls.length) {
        emit({ type: 'runner.yield', data: { reason: context.signal.aborted ? 'aborted' : 'model_done', steps: step + 1 } });
        return result();
      }
      // Run contiguous read-only batches concurrently while keeping mutating calls as ordered barriers.
      // Even on abort, every already-issued call receives a result in original order, keeping history API-valid.
      const readOnlyCaps = new Set(capabilities.filter(capability => capability.readOnly).map(capability => capability.name));
      let progressed = false;
      let stepExecuted = 0;
      let stepSucceeded = false;
      type Outcome = { call: ToolCall; content: string; skipped: boolean; failed: boolean; preview?: string };
      const executeCall = async (call: ToolCall): Promise<Outcome> => {
        if (context.signal.aborted) {
          emit({ type: 'tool.skipped', data: { name: call.name, toolCallId: call.id, arguments: call.arguments.slice(0, 1000) } });
          return {
            call,
            content: toolText({ error: 'Tool skipped: wake was aborted; no action was executed.', tool: call.name }),
            skipped: true,
            failed: false,
          };
        }
        const toolStarted = performance.now();
        const argPreview = call.arguments.slice(0, 1200);
        try {
          if (!context.capabilities.some(capability => capability.name === call.name)) {
            const available = context.capabilities.map(c => c.name).join(', ');
            throw new Error(`Tool "${call.name}" is not granted. Available tools: ${available || '(none)'}.`);
          }
          let jsonRepaired = false;
          const parsedArgs = argumentsObject(call, () => { jsonRepaired = true; });
          let target: string | undefined;
          for (const key of ['path', 'command', 'targetId', 'to', 'toId', 'pattern', 'name', 'snapshotId'] as const) {
            const val = parsedArgs[key];
            if (typeof val === 'string' && val.trim()) {
              const range = key === 'path' && typeof parsedArgs.startLine === 'number'
                ? `:${parsedArgs.startLine}${typeof parsedArgs.endLine === 'number' ? `-${parsedArgs.endLine}` : ''}`
                : '';
              target = `${val.trim()}${range}`.slice(0, 120);
              break;
            }
            if (key === 'to' && Array.isArray(val) && val.length) {
              target = val.map(v => String(v)).join(',').slice(0, 120);
              break;
            }
          }
          emit({
            type: 'tool.start',
            data: {
              name: call.name,
              toolCallId: call.id,
              arguments: argPreview,
              ...(target ? { target } : {}),
            },
          });
          const value = await context.invoke(call.name, parsedArgs);
          const content = toolText(value);
          const exitCode = (call.name === 'shell' || call.name === 'workspace.shell') && value && typeof value === 'object' && typeof (value as JsonObject).exitCode === 'number'
            ? (value as JsonObject).exitCode as number
            : undefined;
          emit({
            type: 'tool.complete',
            durationMs: performance.now() - toolStarted,
            data: {
              name: call.name,
              toolCallId: call.id,
              arguments: argPreview,
              resultPreview: formatToolResultPreview(call.name, value, content),
              ...(exitCode !== undefined ? { exitCode } : {}),
              ...(target ? { target } : {}),
              ...(jsonRepaired ? { jsonRepaired: true } : {}),
            },
          });
          const preview = (call.name === 'shell' || call.name === 'workspace.shell') && context.budgetStatus?.() ? shellPreview(value) : undefined;
          return { call, content, skipped: false, failed: false, preview };
        } catch (error) {
          const content = toolText({ error: errorText(error), tool: call.name });
          emit({ type: 'tool.error', durationMs: performance.now() - toolStarted, data: { name: call.name, toolCallId: call.id, arguments: argPreview, error: errorText(error), aborted: context.signal.aborted } });
          return { call, content, skipped: false, failed: true };
        }
      };
      const recordOutcome = (outcome: Outcome): void => {
        if (outcome.skipped) {
          history.push({ role: 'tool', content: outcome.content, toolCallId: outcome.call.id });
          return;
        }
        stepExecuted++;
        const key = callKey(outcome.call);
        const previous = seen.get(key);
        const repeated = previous?.content === outcome.content;
        if (!repeated) {
          seen.set(key, { content: outcome.content, index: history.length });
        } else if (!outcome.failed && readOnlyCaps.has(outcome.call.name)
          && outcome.call.name !== 'read' && outcome.call.name !== 'workspace.read' && outcome.content.length > WIRE_FOLD_MIN_TOOL_CHARS) {
          // All calls still execute. Only omit identical large read results on the wire.
          const text = `[Identical result to ${history[previous.index]!.toolCallId}]`;
          previews.set(history.length, { original: previous.index, length: outcome.content.length, text });
        }
        if (outcome.preview && outcome.preview.length < outcome.content.length) {
          previews.set(history.length, { length: outcome.content.length, text: outcome.preview });
        }
        if (!repeated) progressed = true;
        let note = repeated ? REPEAT_NOTE : '';
        if (outcome.failed) {
          const streak = (toolErrorStreak.get(outcome.call.name) ?? 0) + 1;
          toolErrorStreak.set(outcome.call.name, streak);
          if (!repeated && streak >= 2) {
            note = `\n[Runtime: ${outcome.call.name} failed ${streak} times in a row. Re-read the target range/context or change approach instead of repeating similar failing calls.]`;
          }
        } else {
          stepSucceeded = true;
          toolErrorStreak.delete(outcome.call.name);
        }
        history.push({ role: 'tool', content: outcome.content + note, toolCallId: outcome.call.id });
      };
      for (let i = 0; i < calls.length; ) {
        if (!context.signal.aborted && readOnlyCaps.has(calls[i]!.name)) {
          let j = i + 1;
          while (j < calls.length && readOnlyCaps.has(calls[j]!.name)) j++;
          if (j - i > 1) {
            const outcomes = await runBounded(calls.slice(i, j), this.maxReadConcurrency, executeCall);
            for (const outcome of outcomes) recordOutcome(outcome);
            i = j;
            continue;
          }
        }
        recordOutcome(await executeCall(calls[i]!));
        i++;
      }
      context.checkpoint?.(history, text, compactResult());
      if (context.signal.aborted) return result();
      stalled = progressed ? 0 : stalled + 1;
      if (this.maxStalledSteps > 0 && stalled >= this.maxStalledSteps) {
        emit({ type: 'runner.yield', data: { reason: 'stalled', steps: step + 1 } });
        history.push({ role: 'user', content: `[Runtime: ${stalled} consecutive steps only repeated earlier calls with unchanged results, so this wake paused. A new message will wake you; then change approach or report what blocks you.]` });
        return result(undefined, 'stalled');
      }
      consecutiveErrorSteps = stepExecuted > 0 && !stepSucceeded ? consecutiveErrorSteps + 1 : 0;
      if (this.maxConsecutiveErrorSteps > 0 && consecutiveErrorSteps >= this.maxConsecutiveErrorSteps) {
        emit({ type: 'runner.yield', data: { reason: 'error_loop', steps: step + 1 } });
        history.push({ role: 'user', content: `[Runtime: ${consecutiveErrorSteps} consecutive steps failed every tool call, so this wake paused. A new message will wake you; change approach or report what blocks you.]` });
        return result(undefined, 'error_loop');
      }
    }
    emit({ type: 'runner.yield', data: { reason: 'max_steps', steps: this.maxSteps } });
    history.push({ role: 'user', content: `[Runtime: this wake reached its ${this.maxSteps}-step limit. Pause here; continue only on a new wake message.]` });
    return result(undefined, 'max_steps');
  }
}
