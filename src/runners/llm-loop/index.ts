import type {
  ChatMessage, JsonObject, ModelAdapter, Runner, RunnerContext, RunnerResult, RuntimeEvent, ToolCall, Usage,
} from '../../core/types/index.js';

const MAX_TOOL_RESULT_CHARACTERS = 32_000;
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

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

function copyMessage(message: ChatMessage): ChatMessage {
  return { ...message, ...(message.toolCalls ? { toolCalls: message.toolCalls.map(call => ({ ...call })) } : {}) };
}

/** One wake = a bounded tool loop; the runtime, not this runner, owns actor histories. */
export class LlmRunner implements Runner {
  private readonly maxSteps: number;

  constructor(private readonly adapter: ModelAdapter, { maxSteps = 20 }: { maxSteps?: number } = {}) {
    if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) throw new Error('maxSteps must be a positive integer');
    this.maxSteps = maxSteps;
  }

  async run(context: RunnerContext): Promise<RunnerResult> {
    // Never mutate context.history: reset/rollback can replace it while a turn is running.
    const history = context.history.map(copyMessage);
    const usage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let text: string | undefined;
    const emit = (event: RuntimeEvent): void => context.emit({
      minionId: context.minion.id, model: context.minion.model, ...event,
    });
    const result = (): RunnerResult => ({ history, usage, ...(text === undefined ? {} : { text }) });
    if (context.signal.aborted) return result();
    for (const message of context.messages) {
      history.push({
        role: 'user',
        content: `[Message ${message.id} from ${message.from} at ${message.timestamp}]\n${message.content}`,
      });
    }

    for (let step = 0; step < this.maxSteps; step++) {
      if (context.signal.aborted) return result();
      // Rebuild instructions on each request so self-reconfiguration takes effect immediately.
      const system: ChatMessage = {
        role: 'system',
        content: `${context.minion.instructions}\n\nCurrent actor: ${context.minion.name} (${context.minion.id})\nWorkspace: ${context.workspace}`,
      };
      const messages = [system, ...history];
      const model = context.minion.model;
      const modelStarted = performance.now();
      let response;
      try {
        response = await this.adapter.complete({
          model, messages, capabilities: context.capabilities, signal: context.signal,
        });
      } catch (error) {
        emit({ type: 'model.error', model, durationMs: performance.now() - modelStarted, data: { error: errorText(error), aborted: context.signal.aborted } });
        if (context.signal.aborted) return result();
        throw error;
      }
      usage.inputTokens += response.usage.inputTokens;
      usage.outputTokens += response.usage.outputTokens;
      usage.totalTokens += response.usage.totalTokens;
      emit({
        type: 'model.complete', model, durationMs: performance.now() - modelStarted, usage: response.usage,
        data: {
          step: step + 1,
          promptCharacters: messages.reduce((sum, message) => sum + (message.content?.length ?? 0), 0),
          toolDescriptionCharacters: JSON.stringify(context.capabilities).length,
        },
      });
      if (response.message.role !== 'assistant') throw new Error('ModelAdapter must return an assistant message');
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
      for (const call of calls) {
        const toolStarted = performance.now();
        let content: string;
        try {
          if (context.signal.aborted) throw new Error('Tool skipped: wake was aborted; no action was executed.');
          if (!context.capabilities.some(capability => capability.name === call.name)) {
            throw new Error(`Tool ${call.name} is not currently granted. Use only the listed capabilities.`);
          }
          const value = await context.invoke(call.name, argumentsObject(call));
          content = toolText(value);
          emit({ type: 'tool.complete', durationMs: performance.now() - toolStarted, data: { name: call.name, toolCallId: call.id } });
        } catch (error) {
          content = toolText({ error: errorText(error), tool: call.name });
          emit({ type: 'tool.error', durationMs: performance.now() - toolStarted, data: { name: call.name, toolCallId: call.id, error: errorText(error), aborted: context.signal.aborted } });
        }
        history.push({ role: 'tool', content, toolCallId: call.id });
      }
      if (context.signal.aborted) return result();
    }
    emit({ type: 'runner.yield', data: { reason: 'max_steps', steps: this.maxSteps } });
    history.push({ role: 'user', content: `[Runtime: this wake reached its ${this.maxSteps}-step limit. Pause here; continue only on a new wake message.]` });
    return result();
  }
}
