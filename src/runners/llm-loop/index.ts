import type {
  ChatMessage, JsonObject, ModelAdapter, Runner, RunnerContext, RunnerResult, RuntimeEvent, ToolCall, Usage,
} from '../../core/types/index.js';

const MAX_TOOL_RESULT_CHARACTERS = 32_000;
/** Only fold old tool outputs on the wire once history exceeds this threshold, preserving prompt prefix cache on normal runs. */
const WIRE_FOLD_THRESHOLD_CHARS = 80_000;
const WIRE_FOLD_KEEP_RECENT = 6;
const WIRE_FOLD_MIN_TOOL_CHARS = 1_200;
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
const REPEAT_NOTE = '\n[Runtime: same call and same result as earlier in this wake. If you are waiting for another minion, reply without tool calls to sleep until a message wakes you.]';

/**
 * Assemble a capability-gated, domain-agnostic system prompt for any minion at any depth.
 * Keeps messages[0] completely stable across steps (no per-step status churn) so provider KV prefix caches stay warm
 * across the entire conversation history; volatile step status is attached at the wire tail via buildStepContext().
 */
export function buildSystemPrompt(
  context: Pick<RunnerContext, 'minion' | 'workspace' | 'capabilities' | 'availableModels' | 'modelHints' | 'deferredBundles' | 'acceptanceGate'>,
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
  const sections: string[] = [
    context.minion.instructions,
    `${actorLine}\nWorkspace: ${context.workspace}${scopeLine}`,
  ];

  const protocol: string[] = [
    `Runtime: replying without tool calls ends this wake and puts you to sleep until a new message arrives—never poll for others' work. Be proportional and fast: batch independent tool calls in one reply, and avoid cosmetic rewrites or redundant verification commands (one focused check is enough once verified).`,
  ];

  if (canDelegate) {
    const canHandoffDelivery = context.minion.capabilities.some(g => g.name === 'org.complete' && g.delegable);
    const hasTeam = has('org.spawn_team');
    const handoffHint = canHandoffDelivery
      ? ` Prefer assembling a self-contained autonomous team in ONE ${hasTeam ? 'org.spawn_team(..., stepBack:true)' : 'batch of org.spawn'} call over acting as a central hub: run independent unit/sub-domain owners in parallel (only chain waitFor between work units when a downstream unit literally needs an upstream unit's finished output—keep peer units parallel against shared contracts), plus a downstream integrator/deliverer using waitFor:[...upstreams], contacts:[...upstreams], org.send/org.wait (only for real cross-unit rework), and org.complete—then step back at 0 tokens (never call org.wait when your team already owns org.complete; the runtime wakes you only on unhandled failure or deadlock).`
      : '';
    const waitHint = has('org.wait')
      ? ' Use org.wait only when you personally need sub-workers\' results to continue your own scope (never after delegating org.complete); pass mode:"any" (or waitMode:"any") to wake on the first settled peer for progressive streaming or competitive racing (retire unneeded racers via org.retire).'
      : '';
    const connectHint = has('org.connect') ? ' Wire peer links via spawn/spawn_team contacts (or org.connect); use manager to transfer supervision (parentId), and start:"standby" for on-demand specialists.' : '';
    const listHint = has('org.list') ? ' Use org.list only when full member details are needed.' : '';
    protocol.push(
      `Delegation: take at most 1 quick top-level look (e.g. directory layout/index) before forming a team—do NOT read every sub-unit's details, diagnose per-unit issues yourself, or read extra files just to fill seedFiles. Keep each worker's scope lean so context stays small (when a sub-domain has several independent units, either split directly into focused unit workers or give a sub-manager delegable org.spawn_team/org.spawn + org.wait to fan out internally; assign one writer per file and set writablePaths to prevent cross-unit clobbering or edits to read-only test/spec files). When objective acceptance criteria exist (required files, forbidden regex patterns, immutable test/spec paths, or a fast test command), attach a gate on org.spawn_team/org.configure so org.complete verifies them deterministically. Have parallel workers verify only their own local scope (leave cross-unit/full-suite checks to the waitFor downstream owner). Grant only needed capabilities (delegable defaults false; omit org.send for routine waitFor upstream workers so their final reply + touchedFiles flow straight downstream without waking peers unnecessarily), pick model aliases proportionally to difficulty, and pass thinkingLevel:"none" on implementation and doc workers once contracts are locked so steps finish in seconds without spinning on long internal reasoning (reserve higher thinking levels for your own initial triage).${handoffHint}${waitHint}${connectHint}${listHint}`,
    );
  }

  if (hasWorkspace) {
    const toolsHint = has('workspace.read') && has('workspace.edit')
      ? ' Prefer workspace.read (returns line numbers; for large CSV/JSONL/log files read only a small range like startLine:1, endLine:25 to inspect structure rather than loading entire tables into context), workspace.search, workspace.list, and workspace.edit (supports batch edits[]) over rewriting whole files or using shell for file inspection.'
      : '';
    const shellHint = has('workspace.shell')
      ? ' Treat shell commands as direct actions; for temporary calculations/checks, run inline (e.g. node -e / python -c) or delete temp files in the same shell command rather than leaving scratch files or writing "../" outside workspace.'
      : '';
    protocol.push(
      `Workspace: keep artifacts inside the shared workspace using relative paths (never "../"), and exchange short intent plus file paths/line ranges instead of copying long contents.${toolsHint}${shellHint}`,
    );
  }

  const hasShell = has('workspace.shell');
  if (hasSend && !hasComplete) {
    const checkClause = hasShell
      ? 'passes at most one focused workspace.shell check (never write temp check files outside writablePaths)'
      : 'your assigned file edits are complete (do NOT re-read your output or inspect peers\' files)';
    protocol.push(`Reporting: once ${checkClause}, report concisely via org.send with yield:true to sleep immediately. Avoid courtesy/ack-only org.send replies that wake idle peers unnecessarily.`);
  } else if (hasSend && hasComplete) {
    protocol.push('Delivery: plain assistant text does not deliver to the user. If tests pass and upstream summaries already provide the needed facts, do NOT re-read every passing source file just to write a summary report; if fixes are needed, batch workspace.read calls together and batch workspace.edit fixes together. Mutating tools execute strictly in order—always emit any final report workspace.write AND org.complete TOGETHER in the SAME reply (use org.send only when requesting targeted fixes from upstream peers—never send a completion report back to an idle manager when you hold org.complete).');
  } else if (hasComplete) {
    protocol.push('Delivery: plain assistant text does not deliver to the user. If tests pass and upstream summaries already provide the needed facts, do NOT re-read every passing source file just to write a summary report; if fixes are needed, batch workspace.read calls together and batch workspace.edit fixes together. Mutating tools execute strictly in order—always emit any final report workspace.write AND org.complete TOGETHER in the SAME reply.');
  } else if (hasShell) {
    protocol.push('Completion: once your assigned work meets its goal, run at most ONE focused check via workspace.shell (use assigned test files or inline node -e—never write temporary check files outside writablePaths, and do NOT re-read prose/docs you just wrote), then reply concisely without tool calls so your summary flows downstream automatically.');
  } else {
    protocol.push('Completion: once you have written/edited your assigned file(s), STOP immediately and reply concisely without tool calls—do NOT re-read your own output or read/search peers\' files (downstream verification handles execution checks).');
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

  sections.push(protocol.join('\n'));

  if (canDelegate) {
    const meta: string[] = [];
    const delegable = context.minion.capabilities.filter(g => g.delegable && g.deferred !== true).map(g => g.name);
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

  return sections.join('\n\n');
}

/** Build ephemeral per-step status lines attached only at the wire tail (never mutating system or persisted history). */
export function buildStepContext(
  context: Pick<RunnerContext, 'capabilities' | 'teamSummary' | 'budgetStatus'>,
  options: { step: number; maxSteps: number },
): string | undefined {
  const capNames = new Set(context.capabilities.map(c => c.name));
  const hasSend = capNames.has('org.send');
  const hasComplete = capNames.has('org.complete');
  const dynamic: string[] = [];
  const team = context.teamSummary?.();
  if (team) dynamic.push(`Live teammates: ${team}`);
  const budget = context.budgetStatus?.();
  if (budget) dynamic.push(budget);
  if (options.maxSteps > 1 && options.step === options.maxSteps - 1) {
    dynamic.push(
      `Final step (${options.step + 1}/${options.maxSteps}) of this wake: ${hasComplete ? 'deliver via org.complete, ' : ''}${hasSend ? 'report via org.send(yield:true), or yield cleanly' : 'reply without tool calls to finish cleanly'}.`,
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
  return [...messages.slice(0, -1), { ...last, content: prefix + suffix }];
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
  return { ...message, ...(message.toolCalls ? { toolCalls: message.toolCalls.map(call => ({ ...call })) } : {}) };
}

/** Deterministic wire-only folding of old bulky tool outputs when context grows very large; keeps all tool_call_ids intact. */
export function compactWireHistory(history: ChatMessage[], threshold = WIRE_FOLD_THRESHOLD_CHARS): ChatMessage[] {
  let totalChars = 0;
  for (const m of history) totalChars += (m.content?.length ?? 0);
  if (totalChars <= threshold || history.length <= WIRE_FOLD_KEEP_RECENT) return history;
  const cutoff = history.length - WIRE_FOLD_KEEP_RECENT;
  return history.map((m, index) => {
    if (index >= cutoff || m.role !== 'tool' || !m.content || m.content.length <= WIRE_FOLD_MIN_TOOL_CHARS) return m;
    const omitted = m.content.length - 700;
    return {
      ...m,
      content: `${m.content.slice(0, 400)}\n[... ${omitted} chars of earlier tool output folded; re-read if needed ...]\n${m.content.slice(-300)}`,
    };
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

    const seen = new Map<string, string>();
    const toolErrorStreak = new Map<string, number>();
    let stalled = 0;
    let consecutiveErrorSteps = 0;
    for (let step = 0; step < this.maxSteps; step++) {
      if (context.signal.aborted) return result();
      const pause = context.yieldRequested?.();
      if (pause) {
        emit({ type: 'runner.yield', data: { reason: pause, steps: step } });
        return result();
      }
      if (step > 0) {
        const extra = context.drainMessages?.() ?? [];
        if (extra.length) { appendMessages(extra); stalled = 0; consecutiveErrorSteps = 0; toolErrorStreak.clear(); }
      }
      // Rebuild instructions on each request so self-reconfiguration takes effect immediately,
      // while attaching volatile step status only at the wire tail to preserve full-history KV prefix cache.
      const system: ChatMessage = {
        role: 'system',
        content: buildSystemPrompt(context),
      };
      const stepContext = buildStepContext(context, { step, maxSteps: this.maxSteps });
      const messages = attachStepContext([system, ...compactWireHistory(history)], stepContext);
      const model = context.minion.model;
      const capabilities = context.capabilities;
      const modelStarted = performance.now();
      let response;
      try {
        response = await this.adapter.complete({
          model,
          ...(context.minion.thinkingLevel === undefined ? {} : { thinkingLevel: context.minion.thinkingLevel }),
          messages, capabilities, signal: context.signal,
          onRetry: info => emit({ type: 'model.retry', model, data: { ...info } }),
        });
      } catch (error) {
        emit({ type: 'model.error', model, durationMs: performance.now() - modelStarted, data: { error: errorText(error), aborted: context.signal.aborted } });
        if (context.signal.aborted) return result();
        return result(errorText(error));
      }
      usage.inputTokens += response.usage.inputTokens;
      usage.outputTokens += response.usage.outputTokens;
      usage.totalTokens += response.usage.totalTokens;
      if (response.usage.cachedInputTokens !== undefined) {
        usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + response.usage.cachedInputTokens;
      }
      if (response.usage.reasoningTokens !== undefined) {
        usage.reasoningTokens = (usage.reasoningTokens ?? 0) + response.usage.reasoningTokens;
      }
      emit({
        type: 'model.complete', model, durationMs: performance.now() - modelStarted, usage: response.usage,
        data: {
          step: step + 1,
          toolCount: capabilities.length,
          promptCharacters: messages.reduce((sum, message) => sum + (message.content?.length ?? 0), 0),
          toolDescriptionCharacters: JSON.stringify(capabilities).length,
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
          const value = await context.invoke(call.name, argumentsObject(call, () => { jsonRepaired = true; }));
          const content = toolText(value);
          emit({ type: 'tool.complete', durationMs: performance.now() - toolStarted, data: { name: call.name, toolCallId: call.id, arguments: argPreview, ...(jsonRepaired ? { jsonRepaired: true } : {}) } });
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
