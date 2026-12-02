import type {
  ChatMessage, JsonObject, ModelAdapter, Runner, RunnerContext, RunnerResult, RuntimeEvent, ToolCall, Usage,
} from '../../core/types/index.js';

const MAX_TOOL_RESULT_CHARACTERS = 32_000;
/** Only fold old tool outputs on the wire once history exceeds this threshold, preserving prompt prefix cache on normal runs. */
const WIRE_FOLD_THRESHOLD_CHARS = 80_000;
const WIRE_FOLD_KEEP_RECENT = 6;
const WIRE_FOLD_MIN_TOOL_CHARS = 1_200;
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
/** Mechanism facts every minion needs, whatever instructions its creator wrote. */
const protocolFor = (hasSend: boolean): string => hasSend
  ? 'Runtime: replying without tool calls ends this wake; you sleep until a new message arrives, so do not poll for other minions\' work. Avoid repeated cosmetic rewrites or redundant checks; once your work meets the goal and passes one focused check, report via org.send with yield:true to sleep immediately. Batch independent tool calls in one reply.'
  : 'Runtime: replying without tool calls ends this wake; you sleep until a new message arrives, so do not poll for other minions\' work. Avoid repeated cosmetic rewrites or redundant checks; once your work meets the goal and passes one focused check, reply concisely without tool calls to finish this wake immediately. Batch independent tool calls in one reply.';
const REPEAT_NOTE = '\n[Runtime: same call and same result as earlier in this wake. If you are waiting for another minion, reply without tool calls to sleep until a message wakes you.]';

function toolText(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? 'null';
  if (text.length <= MAX_TOOL_RESULT_CHARACTERS) return text;
  const half = MAX_TOOL_RESULT_CHARACTERS / 2;
  return `${text.slice(0, half)}\n\n[Tool result truncated: ${text.length} characters. Request a narrower range or write large results to a workspace file.]\n\n${text.slice(-half)}`;
}

function argumentsObject(call: ToolCall): JsonObject {
  let args: unknown;
  try { args = JSON.parse(call.arguments); }
  catch (error) { throw new Error(`Invalid JSON arguments for ${call.name}: ${errorText(error)}. Retry with a JSON object matching the tool schema.`); }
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
}

/** One wake = a bounded tool loop; the runtime, not this runner, owns actor histories. */
export class LlmRunner implements Runner {
  private readonly maxSteps: number;
  private readonly maxStalledSteps: number;

  constructor(private readonly adapter: ModelAdapter, { maxSteps = 20, maxStalledSteps = 3 }: LlmRunnerOptions = {}) {
    if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) throw new Error('maxSteps must be a positive integer');
    if (!Number.isSafeInteger(maxStalledSteps) || maxStalledSteps < 1) throw new Error('maxStalledSteps must be a positive integer');
    this.maxSteps = maxSteps;
    this.maxStalledSteps = maxStalledSteps;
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
    let stalled = 0;
    for (let step = 0; step < this.maxSteps; step++) {
      if (context.signal.aborted) return result();
      const pause = context.yieldRequested?.();
      if (pause) {
        emit({ type: 'runner.yield', data: { reason: pause, steps: step } });
        return result();
      }
      if (step > 0) {
        const extra = context.drainMessages?.() ?? [];
        if (extra.length) { appendMessages(extra); stalled = 0; }
      }
      // Rebuild instructions on each request so self-reconfiguration and team changes take effect immediately.
      const team = context.teamSummary?.();
      const canDelegate = context.capabilities.some(c => c.name === 'org.spawn' || c.name === 'org.configure');
      const delegable = canDelegate
        ? context.minion.capabilities.filter(g => g.delegable).map(g => g.name)
        : [];
      const delegableLine = delegable.length ? `\nDelegable capabilities: ${delegable.join(', ')}` : '';
      const modelsLine = canDelegate && context.availableModels?.length
        ? `\nAvailable model aliases: ${context.availableModels.join(', ')}`
        : '';
      const hasSend = context.capabilities.some(c => c.name === 'org.send');
      const finalStepNote = this.maxSteps > 1 && step === this.maxSteps - 1
        ? `\nFinal step (${step + 1}/${this.maxSteps}) of this wake: ${hasSend ? 'deliver via org.complete, report via org.send(yield:true), or yield cleanly' : 'deliver via org.complete or reply without tool calls to finish cleanly'}.`
        : '';
      const system: ChatMessage = {
        role: 'system',
        content: `${context.minion.instructions}\n\nCurrent actor: ${context.minion.name} (${context.minion.id})\nWorkspace: ${context.workspace}${delegableLine}${modelsLine}${team ? `\nLive teammates: ${team}` : ''}${finalStepNote}\n${protocolFor(hasSend)}`,
      };
      const messages = [system, ...compactWireHistory(history)];
      const model = context.minion.model;
      const capabilities = context.capabilities;
      const modelStarted = performance.now();
      let response;
      try {
        response = await this.adapter.complete({
          model, messages, capabilities, signal: context.signal,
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
      // Execute serially: org mutation and dependent workspace tools have meaningful ordering.
      // Even on abort, every already-issued call receives a result, keeping history API-valid.
      let progressed = false;
      for (const call of calls) {
        if (context.signal.aborted) {
          // Keep the intent observable: skipped sends never reach a mailbox.
          emit({ type: 'tool.skipped', data: { name: call.name, toolCallId: call.id, arguments: call.arguments.slice(0, 1000) } });
          history.push({ role: 'tool', content: toolText({ error: 'Tool skipped: wake was aborted; no action was executed.', tool: call.name }), toolCallId: call.id });
          continue;
        }
        const toolStarted = performance.now();
        const argPreview = call.arguments.slice(0, 300);
        let content: string;
        try {
          if (!context.capabilities.some(capability => capability.name === call.name)) {
            throw new Error(`Tool ${call.name} is not currently granted. Use only the listed capabilities.`);
          }
          const value = await context.invoke(call.name, argumentsObject(call));
          content = toolText(value);
          emit({ type: 'tool.complete', durationMs: performance.now() - toolStarted, data: { name: call.name, toolCallId: call.id, arguments: argPreview } });
        } catch (error) {
          content = toolText({ error: errorText(error), tool: call.name });
          emit({ type: 'tool.error', durationMs: performance.now() - toolStarted, data: { name: call.name, toolCallId: call.id, arguments: argPreview, error: errorText(error), aborted: context.signal.aborted } });
        }
        const key = callKey(call);
        const repeated = seen.get(key) === content;
        seen.set(key, content);
        if (!repeated) progressed = true;
        history.push({ role: 'tool', content: repeated ? content + REPEAT_NOTE : content, toolCallId: call.id });
      }
      context.checkpoint?.(history, text);
      if (context.signal.aborted) return result();
      stalled = progressed ? 0 : stalled + 1;
      if (stalled >= this.maxStalledSteps) {
        emit({ type: 'runner.yield', data: { reason: 'stalled', steps: step + 1 } });
        history.push({ role: 'user', content: `[Runtime: ${stalled} consecutive steps only repeated earlier calls with unchanged results, so this wake paused. A new message will wake you; then change approach or report what blocks you.]` });
        return result();
      }
    }
    emit({ type: 'runner.yield', data: { reason: 'max_steps', steps: this.maxSteps } });
    history.push({ role: 'user', content: `[Runtime: this wake reached its ${this.maxSteps}-step limit. Pause here; continue only on a new wake message.]` });
    return result();
  }
}
