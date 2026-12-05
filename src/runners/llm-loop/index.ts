import type {
  ChatMessage, JsonObject, ModelAdapter, ModelErrorKind, Runner, RunnerContext, RunnerResult, RuntimeEvent, ToolCall, Usage,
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
  const canDelegate = has('org.spawn') || has('org.spawn_team') || has('org.configure');
  const hasSend = has('org.send');
  const hasComplete = has('org.complete');
  const hasWorkspace = [...capNames].some(name => name.startsWith('workspace.'));

  const actorLine = context.minion.parentId
    ? `Current actor: ${context.minion.name} (${context.minion.id}) | Manager: ${context.minion.parentId}`
    : `Current actor: ${context.minion.name} (${context.minion.id})`;
  const scopeLine = context.minion.writablePaths?.length
    ? `\nAssigned writable scope: ${context.minion.writablePaths.join(', ')}`
    : '';

  const protocol: string[] = [
    `Runtime: replying without tool calls ends this wake and puts you to sleep at 0 tokens until woken—never poll for others' work. Batch independent tool calls in one reply, and avoid cosmetic rewrites or redundant checks.`,
  ];

  if (canDelegate) {
    const canHandoffDelivery = context.minion.capabilities.some(g => g.name === 'org.complete' && g.delegable);
    const hasTeam = has('org.spawn_team');
    const handoffHint = canHandoffDelivery
      ? (hasTeam
          ? ' Prefer assembling a complementary crew via org.spawn_team({ brief, members, gate?, stepBack:true })—put shared goals & interface contracts once in brief (crewmates & waitFor peers auto-link as contacts), assign focused scope owners (without org.complete—they finish by replying without tool calls) + ONE waitFor integrator/verifier holding org.complete + org.send + org.wait so you stepBack and sleep at 0 tokens while the crew collaborates and delivers (never outsource a whole task to a single pass-through clone subagent, and never call org.wait after delegating org.complete).'
          : ' When delegating execution + org.complete, pass stepBack:true so you sleep at 0 tokens instead of acting as a central hub (never call org.wait after delegating org.complete).')
      : '';
    const waitHint = has('org.wait')
      ? ' Use org.spawn / org.spawn_team + org.wait when you need scouts\' or sub-workers\' findings to continue your own scope (never after delegating org.complete); pass mode:"any" (or waitMode:"any") to wake on the first settled peer (retire unneeded racers via org.retire).'
      : '';
    const connectHint = has('org.connect') ? ' org.spawn_team links batch peers & waitFor dependencies automatically (pass linkPeers:false to isolate); use org.connect for ad-hoc links, manager to transfer supervision, and start:"standby" for on-demand specialists.' : '';
    const listHint = has('org.list') ? ' Use org.list only when full member details are needed.' : '';
    protocol.push(
      `Delegation: orient briefly before delegating rather than reading and pre-solving every sub-unit yourself. Give each member a focused scope (one writer per file, optional writablePaths to prevent clobbering or editing read-only specs/tests), grant minimal capabilities (delegable defaults false; grant delegable org.spawn_team/org.spawn + org.wait to sub-managers when hierarchical decomposition fits), route model aliases from Available model aliases by role difficulty, and attach an objective gate when clear acceptance criteria exist.${handoffHint}${waitHint}${connectHint}${listHint}`,
    );
  }

  if (hasWorkspace) {
    const toolsHint = has('workspace.read') && has('workspace.edit')
      ? ' Prefer workspace.read (use startLine/endLine on large files/tables rather than loading them in full), workspace.search, workspace.list, and workspace.edit (supports batch edits[]) over full-file rewrites or shell inspection.'
      : '';
    const shellHint = has('workspace.shell')
      ? ' Use workspace.shell for execution and verification; run temporary checks/calculations inline or clean them up in the same command rather than writing scratch files outside writablePaths.'
      : '';
    protocol.push(
      `Workspace: keep artifacts inside the shared workspace using relative paths (never "../"), and exchange concise paths/line ranges instead of pasting whole files.${toolsHint}${shellHint}`,
    );
  }

  const hasShell = has('workspace.shell');
  if (hasSend && !hasComplete) {
    protocol.push('Reporting: coordinate directly with connected teammates (marked "contact" in Live teammates) via org.send when aligning cross-scope interfaces or waking a standby peer. When your scope or rework is done: if a teammate is awaiting you (waitFor / org.wait), finish by replying concisely without tool calls so your summary flows to them automatically; otherwise report via org.send with yield:true only when messaging a specific contact.');
  } else if (hasComplete) {
    const reworkHint = hasSend && has('org.wait')
      ? ' (if an upstream teammate\'s work fails checks, violates contracts, or lies outside your writablePaths, send targeted rework via org.send to that contact and call org.wait({minionIds:[peer]}) in the same reply so they fix it with warm context; never echo completion back to an idle manager)'
      : (hasSend ? ' (use org.send only for targeted upstream rework, never to echo completion back to an idle manager)' : '');
    protocol.push(`Delivery: plain assistant text never reaches the user—deliver via org.complete. Rely on passing checks and upstream summaries rather than re-reading everything, batch small integration fixes when within your scope, and emit any final file write + org.complete together in the same reply${reworkHint}.`);
  } else if (hasShell) {
    protocol.push('Completion: verify only your assigned scope via workspace.shell (within writablePaths), then reply concisely without tool calls so your summary flows downstream.');
  } else {
    protocol.push('Completion: once your assigned file changes are written, STOP immediately and reply concisely without tool calls (downstream verification handles execution checks).');
  }

  if (has('org.ask_user')) {
    protocol.push('Clarification: the user never sees plain assistant text—to ask or confirm requirements with the user, you MUST call org.ask_user(question) (which pauses the run until answered).');
  }
  if (has('org.snapshot')) {
    protocol.push('Snapshots: capture a snapshot before risky workspace edits; restore cannot undo external/network side effects, and on rollback keep a short lesson rather than the failed conversation.');
  }
  if (hasComplete && context.acceptanceGate) {
    const g = context.acceptanceGate;
    const parts: string[] = [];
    if (g.requiredFiles?.length) parts.push(`requiredFiles=[${g.requiredFiles.join(', ')}]`);
    if (g.protectedPaths?.length) parts.push(`protectedPaths=[${g.protectedPaths.join(', ')}]`);
    if (g.forbiddenPatterns?.length) parts.push(`forbiddenPatterns=[${g.forbiddenPatterns.join(', ')}]`);
    if (g.command) parts.push(`command="${g.command}"`);
    if (parts.length) {
      protocol.push(`Acceptance gate (verified automatically when org.complete is called — no need to re-run the gate command yourself right before org.complete): ${parts.join('; ')}.`);
    }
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
    const action = has('cap.activate')
      ? canDelegate ? 'call cap.activate to load for yourself, or delegate with "bundle:<name>"' : 'call cap.activate to load when needed'
      : 'delegate with "bundle:<name>"';
    sections.push(`Deferred capability bundles (${action}): ${list}`);
  }

  if (context.availableSkills?.length && has('skill.load')) {
    const list = context.availableSkills.map(s => `${s.name} (${s.description})`).join('; ');
    const action = canDelegate
      ? 'call skill.load(name) to read full instructions, or delegate skill.load to specialists'
      : 'call skill.load(name) to read full instructions when relevant';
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
  context: Pick<RunnerContext, 'capabilities' | 'teamSummary' | 'awaitedBy' | 'budgetStatus'>,
  options: { step: number; maxSteps: number },
): string | undefined {
  const capNames = new Set(context.capabilities.map(c => c.name));
  const hasSend = capNames.has('org.send');
  const hasComplete = capNames.has('org.complete');
  const dynamic: string[] = [];
  const team = context.teamSummary?.();
  if (team) dynamic.push(`Live teammates: ${team}`);
  const waiters = context.awaitedBy?.();
  if (waiters?.length) {
    dynamic.push(`Awaited by: ${waiters.join(', ')} (reply without tool calls when done—your summary and touchedFiles settle their wait automatically; do not call org.send just to report completion).`);
  }
  const budget = context.budgetStatus?.();
  if (budget) dynamic.push(budget);
  if (options.maxSteps > 1 && options.step === options.maxSteps - 1) {
    dynamic.push(
      `Final step (${options.step + 1}/${options.maxSteps}) of this wake (step limit reached—summarize immediately): ${hasComplete ? 'deliver via org.complete in THIS reply, ' : ''}${hasSend ? 'report via org.send(yield:true), or reply without tool calls' : 'summarize and reply without tool calls to finish cleanly'}.`,
    );
  } else if (options.maxSteps > 2 && options.step === options.maxSteps - 2) {
    dynamic.push(
      `Step limit low (${options.step + 1}/${options.maxSteps}, 2 steps remaining in this wake): wrap up and summarize now${hasComplete ? ' (finish any final write and deliver via org.complete)' : hasSend ? ' (report via org.send(yield:true) or reply without tool calls)' : ' (reply concisely without tool calls)'}.`,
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
  return [...messages.slice(0, -1), { ...last, content: prefix + suffix, ...(contentParts ? { contentParts } : {}) }];
}

function toolText(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? 'null';
  if (text.length <= MAX_TOOL_RESULT_CHARACTERS) return text;
  const half = MAX_TOOL_RESULT_CHARACTERS / 2;
  return `${text.slice(0, half)}\n\n[Tool result truncated: ${text.length} characters. Request a narrower range or write large results to a workspace file.]\n\n${text.slice(-half)}`;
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
    const repaired = repairJsonArguments(call.arguments);
    if (repaired !== undefined) {
      try {
        args = JSON.parse(repaired);
        onRepaired?.();
      } catch {
        throw new Error(`Invalid JSON arguments for ${call.name}: ${errorText(error)}. Retry with a JSON object matching the tool schema.`);
      }
    } else {
      throw new Error(`Invalid JSON arguments for ${call.name}: ${errorText(error)}. Retry with a JSON object matching the tool schema.`);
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
  if (call.name === 'workspace.write' && typeof obj.path === 'string' && typeof obj.content === 'string') {
    folded = {
      path: obj.path,
      content: `[earlier tool argument folded (${obj.content.length} chars written to ${obj.path}); use workspace.read if needed]`,
    };
  } else if (call.name === 'workspace.edit' && typeof obj.path === 'string') {
    folded = {
      path: obj.path,
      oldText: '[folded]',
      newText: `[earlier edit argument folded (${call.arguments.length} chars applied to ${obj.path}); use workspace.read if needed]`,
    };
  } else if (call.name === 'org.spawn' && typeof obj.instructions === 'string' && obj.instructions.length > 500) {
    folded = {
      ...obj,
      instructions: `${obj.instructions.slice(0, 240)}… [folded ${obj.instructions.length} chars; use org.list({id}) if needed]`,
      ...(typeof obj.initialMessage === 'string' && obj.initialMessage.length > 350
        ? { initialMessage: `${obj.initialMessage.slice(0, 200)}… [folded ${obj.initialMessage.length} chars]` }
        : {}),
    };
  } else if (call.name === 'org.spawn_team' && Array.isArray(obj.members)) {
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
    if (aggressive && m.role === 'user' && m.content && m.content.length > 2_400 && !m.contentParts?.length) {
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
  /** Model requests per wake. Default 20. */
  maxSteps?: number;
  /** Consecutive steps whose calls all repeat an earlier call with an identical result before the wake pauses. Default 3. */
  maxStalledSteps?: number;
  /** Consecutive steps where every executed tool call errored before the wake pauses. Default max(maxStalledSteps + 1, 4). */
  maxConsecutiveErrorSteps?: number;
}

/** One wake = a bounded tool loop; the runtime, not this runner, owns actor histories. */
export class LlmRunner implements Runner {
  private readonly maxSteps: number;
  private readonly maxStalledSteps: number;
  private readonly maxConsecutiveErrorSteps: number;

  constructor(private readonly adapter: ModelAdapter, { maxSteps = 20, maxStalledSteps = 3, maxConsecutiveErrorSteps }: LlmRunnerOptions = {}) {
    if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) throw new Error('maxSteps must be a positive integer');
    if (!Number.isSafeInteger(maxStalledSteps) || maxStalledSteps < 1) throw new Error('maxStalledSteps must be a positive integer');
    const errorLimit = maxConsecutiveErrorSteps ?? Math.max(maxStalledSteps + 1, 4);
    if (!Number.isSafeInteger(errorLimit) || errorLimit < 1) throw new Error('maxConsecutiveErrorSteps must be a positive integer');
    this.maxSteps = maxSteps;
    this.maxStalledSteps = maxStalledSteps;
    this.maxConsecutiveErrorSteps = errorLimit;
  }
  async run(context: RunnerContext): Promise<RunnerResult> {
    // Never mutate context.history: reset/rollback can replace it while a turn is running.
    const history = context.history.map(copyMessage);
    const usage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let text: string | undefined;
    const emit = (event: RuntimeEvent): void => context.emit({
      minionId: context.minion.id, model: context.minion.model, ...event,
    });
    // Partial history is always returned, so completed steps and consumed messages survive a failure.
    const result = (error?: string): RunnerResult => ({
      history, usage, ...(text === undefined ? {} : { text }), ...(error === undefined ? {} : { error }),
    });
    if (context.signal.aborted) return result();
    const appendMessages = (incoming: typeof context.messages): void => {
      for (const message of incoming) {
        history.push({
          role: 'user',
          content: `[Message ${message.id} from ${message.from} at ${message.timestamp}]\n${message.content}`,
        });
      }
    };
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
    const seen = new Map<string, string>();
    const toolErrorStreak = new Map<string, number>();
    let lastTeamKey = '';
    let lastWaitersKey = '';
    let stalled = 0;
    let consecutiveErrorSteps = 0;
    let consecutiveTruncations = 0;
    let contextOverflowRetries = 0;
    let forceAggressiveFold = false;
    for (let step = 0; step < this.maxSteps; step++) {
      if (context.signal.aborted) return result();
      const pause = context.yieldRequested?.();
      if (pause) {
        emit({ type: 'runner.yield', data: { reason: pause, steps: step } });
        return result();
      }
      if (step > 0) {
        const extra = context.drainMessages?.() ?? [];
        if (extra.length) { appendMessages(extra); stalled = 0; consecutiveErrorSteps = 0; consecutiveTruncations = 0; contextOverflowRetries = 0; toolErrorStreak.clear(); }
      }
      // Rebuild instructions on each request so self-reconfiguration takes effect immediately.
      // Emit step status deltas ONLY when changed, and commit them append-only onto the tail message so previously
      // sent messages are NEVER stripped or mutated on subsequent steps (preserving 100% cloud KV prefix cache).
      const capabilities = context.capabilities;
      const isCoordinator = capabilities.some(c =>
        c.name === 'org.spawn' || c.name === 'org.spawn_team' || c.name === 'org.wait' || c.name === 'org.configure' || c.name === 'org.retire',
      );
      const system: ChatMessage = {
        role: 'system',
        content: buildSystemPrompt(context),
      };
      const stepContext = buildStepContext(
        {
          capabilities,
          teamSummary: () => {
            const raw = context.teamSummary?.();
            if (!raw) return undefined;
            const key = isCoordinator
              ? raw.replace(/, \d+ queued/g, '')
              : raw.replace(/\((?:running|queued)(?:, [^)]*)?\)/g, '(active)');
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
      const wireHistory = forceAggressiveFold
        ? compactWireHistory(history, 0, { keepRecent: 2, aggressive: true })
        : compactWireHistory(history, foldThreshold);
      const messages = [system, ...wireHistory];
      const cacheKey = shortCacheKey(`${context.workspace}\0${model}\0${context.minion.brief ?? context.minion.id}`);
      const modelStarted = performance.now();
      let response;
      try {
        response = await this.adapter.complete({
          model,
          messages, capabilities, signal: context.signal, cacheKey,
          onRetry: info => emit({ type: 'model.retry', model, data: { ...info } }),
        });
      } catch (error) {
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
            error: msg,
            kind: inferredKind,
            aborted: context.signal.aborted,
            ...(meta.status === undefined ? {} : { status: meta.status }),
            ...(meta.requestBytes === undefined ? {} : { requestBytes: meta.requestBytes }),
            ...(meta.attempts === undefined ? {} : { attempts: meta.attempts }),
          },
        });
        if (context.signal.aborted) return result();
        if (inferredKind === 'context_length' && contextOverflowRetries === 0 && step + 1 < this.maxSteps) {
          contextOverflowRetries++;
          forceAggressiveFold = true;
          consecutiveErrorSteps++;
          continue;
        }
        const isLengthTruncated = inferredKind === 'length';
        if (isLengthTruncated && consecutiveTruncations === 0 && step + 1 < this.maxSteps) {
          consecutiveTruncations++;
          consecutiveErrorSteps++;
          history.push({
            role: 'user',
            content: '[Runtime: your previous response hit the model output token limit (finish_reason=length) and was discarded because truncated tool calls cannot execute safely. Retry in smaller chunks: use targeted workspace.edit or ranged writes, avoid echoing large text, and emit fewer tool calls per reply.]',
          });
          context.checkpoint?.(history, text);
          continue;
        }
        return result(msg);
      }
      consecutiveTruncations = 0;
      contextOverflowRetries = 0;
      accumulateUsage(response.usage);
      emit({
        type: 'model.complete', model, durationMs: performance.now() - modelStarted, usage: response.usage,
        data: {
          step: step + 1,
          toolCount: capabilities.length,
          promptCharacters: messages.reduce((sum, message) => sum + messageWireChars(message), 0),
          toolDescriptionCharacters: JSON.stringify(capabilities).length,
          ...(response.ttftMs === undefined ? {} : { ttftMs: response.ttftMs }),
          ...(response.requestBytes === undefined ? {} : { requestBytes: response.requestBytes }),
          ...(response.attempts === undefined ? {} : { attempts: response.attempts }),
        },
      });
      if (response.message.role !== 'assistant') return result('ModelAdapter must return an assistant message');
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
      const executeCall = async (call: ToolCall): Promise<{ call: ToolCall; content: string; skipped: boolean; failed: boolean }> => {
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
        const argPreview = call.arguments.slice(0, 300);
        try {
          if (!context.capabilities.some(capability => capability.name === call.name)) {
            throw new Error(`Tool ${call.name} is not currently granted. Use only the listed capabilities.`);
          }
          let jsonRepaired = false;
          const parsedArgs = argumentsObject(call, () => { jsonRepaired = true; });
          let target: string | undefined;
          for (const key of ['path', 'command', 'targetId', 'toId', 'pattern', 'name', 'snapshotId'] as const) {
            const val = parsedArgs[key];
            if (typeof val === 'string' && val.trim()) {
              const range = key === 'path' && typeof parsedArgs.startLine === 'number'
                ? `:${parsedArgs.startLine}${typeof parsedArgs.endLine === 'number' ? `-${parsedArgs.endLine}` : ''}`
                : '';
              target = `${val.trim()}${range}`.slice(0, 120);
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
          emit({
            type: 'tool.complete',
            durationMs: performance.now() - toolStarted,
            data: {
              name: call.name,
              toolCallId: call.id,
              arguments: argPreview,
              ...(target ? { target } : {}),
              ...(jsonRepaired ? { jsonRepaired: true } : {}),
            },
          });
          return { call, content, skipped: false, failed: false };
        } catch (error) {
          const content = toolText({ error: errorText(error), tool: call.name });
          emit({ type: 'tool.error', durationMs: performance.now() - toolStarted, data: { name: call.name, toolCallId: call.id, arguments: argPreview, error: errorText(error), aborted: context.signal.aborted } });
          return { call, content, skipped: false, failed: true };
        }
      };
      const recordOutcome = (outcome: { call: ToolCall; content: string; skipped: boolean; failed: boolean }): void => {
        if (outcome.skipped) {
          history.push({ role: 'tool', content: outcome.content, toolCallId: outcome.call.id });
          return;
        }
        stepExecuted++;
        const key = callKey(outcome.call);
        const repeated = seen.get(key) === outcome.content;
        seen.set(key, outcome.content);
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
            const outcomes = await Promise.all(calls.slice(i, j).map(executeCall));
            for (const outcome of outcomes) recordOutcome(outcome);
            i = j;
            continue;
          }
        }
        recordOutcome(await executeCall(calls[i]!));
        i++;
      }
      context.checkpoint?.(history, text);
      if (context.signal.aborted) return result();
      stalled = progressed ? 0 : stalled + 1;
      if (stalled >= this.maxStalledSteps) {
        emit({ type: 'runner.yield', data: { reason: 'stalled', steps: step + 1 } });
        history.push({ role: 'user', content: `[Runtime: ${stalled} consecutive steps only repeated earlier calls with unchanged results, so this wake paused. A new message will wake you; then change approach or report what blocks you.]` });
        return result();
      }
      consecutiveErrorSteps = stepExecuted > 0 && !stepSucceeded ? consecutiveErrorSteps + 1 : 0;
      if (consecutiveErrorSteps >= this.maxConsecutiveErrorSteps) {
        emit({ type: 'runner.yield', data: { reason: 'error_loop', steps: step + 1 } });
        history.push({ role: 'user', content: `[Runtime: ${consecutiveErrorSteps} consecutive steps failed every tool call, so this wake paused. A new message will wake you; change approach or report what blocks you.]` });
        return result();
      }
    }
    emit({ type: 'runner.yield', data: { reason: 'max_steps', steps: this.maxSteps } });
    history.push({ role: 'user', content: `[Runtime: this wake reached its ${this.maxSteps}-step limit. Pause here; continue only on a new wake message.]` });
    return result();
  }
}
