import type {
  ChatMessage, CapabilityContentResult, JsonObject, ModelErrorKind, RunnerContext, RunnerErrorKind, RuntimeEvent, ToolCall, Usage,
} from '../../core/types/index.js';
import {
  WIRE_FOLD_MIN_TOOL_CHARS, argumentsObject, callKey, errorText, formatToolResultPreview,
  shellPreview, toolText,
} from './wire.js';

const READ_ONLY_CAPS = new Set([
  'read', 'ls', 'search', 'members', 'diff',
  'workspace.read', 'workspace.list', 'workspace.search', 'org.list', 'org.diff',
]);

const SEND_CAPS = new Set(['send', 'org.send', 'org__send']);

/** A host can supply its own send tool without opting in to draft forwarding. */
export function acceptsDraft(tool: RunnerContext['capabilities'][number]): boolean {
  return Object.hasOwn(tool.parameters.properties ?? {}, 'useDraft');
}

/** Offer the compound call only on a wire copy. The registry's two grants stay independent. */
export function modelTools(tools: RunnerContext['capabilities']): RunnerContext['capabilities'] {
  if (!tools.some(t => t.name === 'sleep')) return tools;
  return tools.map(t => t.name !== 'send' ? t : {
    ...t,
    parameters: { ...t.parameters, properties: {
      ...(t.parameters.properties as JsonObject),
      sleep: { type: 'boolean', description: 'End this wake after successful delivery. Default false.' },
    } },
  });
}

/** One model call and one tool result. Both actions still require the caller's live grants. */
async function invokeSend(context: RunnerContext, name: string, args: JsonObject, sendFailed: boolean, draft?: string): Promise<unknown> {
  const { sleep, ...message } = args;
  if (sleep !== undefined && typeof sleep !== 'boolean') throw new Error('send.sleep must be a boolean');
  const canSleep = () => context.capabilities.some(c => c.name === 'sleep');
  if (sleep && !canSleep()) throw new Error('send.sleep requires the active sleep capability');
  const delivery = await context.invoke(name, message, draft === undefined ? undefined : { draft }) as JsonObject;
  if (!sleep || context.signal.aborted) return delivery;
  if (delivery?.queued !== true) throw new Error('Delivery was not confirmed. Sleep was skipped.');
  // Never turn a committed delivery into a failed send if stopping is blocked.
  const blocked = (sleepError: string) => ({ ...delivery, sleeping: false, sleepError });
  if (sendFailed) return blocked('An earlier send failed in this response.');
  if (!canSleep()) return blocked('The sleep capability is no longer active.');
  try {
    const receipt = await context.invoke('sleep', {}) as JsonObject;
    return { ...delivery, ...receipt };
  } catch (error) {
    return blocked(errorText(error));
  }
}

function isAttachmentRefShape(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return (ref.kind === 'workspace' || ref.kind === 'staged')
    && typeof ref.id === 'string'
    && typeof ref.uri === 'string'
    && typeof ref.mime === 'string'
    && typeof ref.bytes === 'number'
    && typeof ref.sha256 === 'string';
}

export function addRunnerUsage(target: Usage, delta?: Usage): void {
  if (!delta) return;
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.totalTokens += delta.totalTokens;
  if (delta.cachedInputTokens !== undefined) {
    target.cachedInputTokens = (target.cachedInputTokens ?? 0) + delta.cachedInputTokens;
  }
  if (delta.cacheWriteInputTokens !== undefined) {
    target.cacheWriteInputTokens = (target.cacheWriteInputTokens ?? 0) + delta.cacheWriteInputTokens;
  }
  if (delta.reasoningTokens !== undefined) {
    target.reasoningTokens = (target.reasoningTokens ?? 0) + delta.reasoningTokens;
  }
}

/** Remove any trailing assistant message whose toolCalls lack matching tool responses. */
export function stripDanglingToolCalls(messages: ChatMessage[]): void {
  while (messages.length > 0) {
    let i = messages.length - 1;
    const responded = new Set<string>();
    while (i >= 0 && messages[i]!.role === 'tool') {
      const id = messages[i]!.toolCallId;
      if (id) responded.add(id);
      i--;
    }
    const anchor = i >= 0 ? messages[i]! : undefined;
    if (anchor?.role === 'assistant' && anchor.toolCalls?.length) {
      const complete = anchor.toolCalls.every(call => responded.has(call.id));
      if (!complete) {
        messages.length = i;
        continue;
      }
    }
    break;
  }
}

export interface ClassifiedModelError {
  message: string;
  usage?: Usage;
  requestBytes?: number;
  attempts?: number;
  code?: string;
  status?: number;
  kind: ModelErrorKind;
  runnerErrorKind: RunnerErrorKind;
}

export function classifyModelError(error: unknown): ClassifiedModelError {
  const message = errorText(error);
  const meta = (error && typeof error === 'object')
    ? error as { usage?: Usage; requestBytes?: number; attempts?: number; code?: string; kind?: ModelErrorKind; status?: number }
    : {};
  const kind: ModelErrorKind = meta.kind
    ?? (meta.code === 'length' || /finish_reason=length/i.test(message)
      ? 'length'
      : /context.?length.?exceeded|maximum context length|prompt is too long|too many tokens|exceeds the maximum number of tokens/i.test(message)
        ? 'context_length'
        : /credential|api.?key|unauthorized/i.test(message)
          ? 'auth'
          : /insufficient_quota|quota|billing/i.test(message)
            ? 'quota'
            : /stream stalled/i.test(message)
              ? 'stream_idle'
              : /timed? ?out/i.test(message)
                ? 'timeout'
                : /429|rate.?limit/i.test(message)
                  ? 'rate_limit'
                  : 'upstream');
  const runnerErrorKind: RunnerErrorKind = (kind === 'auth' || kind === 'quota')
    ? 'global_config'
    : (kind === 'context_length' || kind === 'length' || (meta.status !== undefined && meta.status >= 400 && meta.status < 500 && meta.status !== 408 && meta.status !== 409 && meta.status !== 425 && meta.status !== 429))
      ? 'task_blocked'
      : 'transient_infra';
  return {
    message,
    usage: meta.usage,
    requestBytes: meta.requestBytes,
    attempts: meta.attempts,
    code: meta.code,
    status: meta.status,
    kind,
    runnerErrorKind,
  };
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

interface BatchEntry {
  key: string;
  content: string;
  failed: boolean;
}

export interface ToolBatchState {
  history: ChatMessage[];
  previousBatch?: BatchEntry[];
  seen: Map<string, { content: string; index: number }>;
  previews: Map<number, { original?: number; length: number; text: string }>;
  toolErrorStreak: Map<string, number>;
}

export interface ToolBatchSummary {
  progressed: boolean;
  stepExecuted: number;
  stepSucceeded: boolean;
}

function isCapabilityContentResult(value: unknown): value is CapabilityContentResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const result = value as Partial<CapabilityContentResult>;
  if (result.kind !== 'content' || typeof result.content !== 'string' || !Array.isArray(result.contentParts)) return false;
  return result.contentParts.every(part => part && typeof part === 'object'
    && (part.type === 'text' && typeof part.text === 'string'
      || part.type === 'image_url' && !!part.image_url && typeof part.image_url.url === 'string'
      || part.type === 'image_ref' && isAttachmentRefShape(part.ref)));
}

/**
 * Execute one assistant turn's tool calls: contiguous read-only calls run concurrently
 * (up to maxReadConcurrency), while mutating calls act as ordered barriers.
 * Even on abort, every already-issued call receives a paired tool result in order.
 */
export async function executeToolBatch(
  calls: ToolCall[],
  context: RunnerContext,
  emit: (event: RuntimeEvent) => void,
  state: ToolBatchState,
  maxReadConcurrency: number,
  draft?: string,
): Promise<ToolBatchSummary> {
  type Outcome = { call: ToolCall; content: string; skipped: boolean; failed: boolean; readOnly?: boolean; preview?: string; structured?: CapabilityContentResult };
  const batch: BatchEntry[] = [];
  let progressed = false;
  let stepSucceeded = false;
  let sendFailed = false;

  const executeCall = async (call: ToolCall): Promise<Outcome> => {
    if (context.signal.aborted || (sendFailed && ['sleep', 'org.sleep', 'org__sleep', 'wait', 'org.wait', 'org__wait'].includes(call.name))) {
      const reason = context.signal.aborted ? 'wake was aborted' : 'an earlier send failed in this response';
      emit({ type: 'tool.skipped', data: { name: call.name, toolCallId: call.id, arguments: call.arguments.slice(0, 1000), reason } });
      return {
        call,
        content: toolText({ error: `Tool skipped: ${reason}. No action was executed.`, tool: call.name }),
        skipped: true,
        failed: false,
      };
    }
    const toolStarted = performance.now();
    const argPreview = call.arguments.slice(0, 1200);
    try {
      let jsonRepaired = false;
      const parsedArgs = argumentsObject(call, () => { jsonRepaired = true; });
      // Consume before grant and argument checks. Even a rejected attempt spends the draft.
      const isSend = SEND_CAPS.has(call.name);
      const forwarded = isSend && parsedArgs.useDraft === true ? draft : undefined;
      if (forwarded !== undefined) draft = undefined;
      const tools = context.capabilities;
      const tool = tools.find(capability => capability.name === call.name);
      if (!tool) {
        const deferred = context.deferredBundles?.find(bundle => bundle.tools.includes(call.name));
        if (deferred) {
          throw new Error(`Tool "${call.name}" is in deferred bundle "${deferred.bundle}" and is not active yet. Call activate_tools with bundle "${deferred.bundle}" before using it.`);
        }
        const available = tools.map(c => c.name).join(', ');
        throw new Error(`Tool "${call.name}" is not granted. Available tools: ${available || '(none)'}.`);
      }
      if (isSend && parsedArgs.useDraft === true && !acceptsDraft(tool)) {
        throw new Error('This send tool does not support useDraft. Provide content.');
      }
      let target: string | undefined;
      for (const key of ['path', 'command', 'targetId', 'member', 'to', 'toId', 'pattern', 'name', 'snapshotId'] as const) {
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
      const value = isSend
        ? await invokeSend(context, call.name, parsedArgs, sendFailed, forwarded)
        : await context.invoke(call.name, parsedArgs);
      const structured = isCapabilityContentResult(value) ? value : undefined;
      const content = structured ? structured.content : toolText(value);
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
      return { call, content, skipped: false, failed: false, readOnly: tool.readOnly, preview, ...(structured ? { structured } : {}) };
    } catch (error) {
      const content = toolText({ error: errorText(error), tool: call.name });
      emit({ type: 'tool.error', durationMs: performance.now() - toolStarted, data: { name: call.name, toolCallId: call.id, arguments: argPreview, error: errorText(error), aborted: context.signal.aborted } });
      return { call, content, skipped: false, failed: true };
    }
  };

  const recordOutcome = (outcome: Outcome): void => {
    if (outcome.skipped) {
      state.history.push({ role: 'tool', content: outcome.content, toolCallId: outcome.call.id });
      return;
    }
    const key = callKey(outcome.call);
    // Only an unchanged adjacent batch is a stall. A later recheck may still use a wire preview.
    const prior = state.previousBatch?.[batch.length];
    if (prior?.key !== key || prior.content !== outcome.content || prior.failed !== outcome.failed) progressed = true;
    batch.push({ key, content: outcome.content, failed: outcome.failed });
    const previous = state.seen.get(key);
    const repeated = previous?.content === outcome.content;
    if (!repeated) {
      state.seen.set(key, { content: outcome.content, index: state.history.length });
    } else if (!outcome.failed && outcome.readOnly !== false && READ_ONLY_CAPS.has(outcome.call.name)
      && outcome.call.name !== 'read' && outcome.call.name !== 'workspace.read' && outcome.content.length > WIRE_FOLD_MIN_TOOL_CHARS) {
      // All calls still execute. Only omit identical large read results on the wire.
      const text = `[Identical result to ${state.history[previous.index]!.toolCallId}]`;
      state.previews.set(state.history.length, { original: previous.index, length: outcome.content.length, text });
    }
    if (outcome.preview && outcome.preview.length < outcome.content.length) {
      state.previews.set(state.history.length, { length: outcome.content.length, text: outcome.preview });
    }
    let note = '';
    if (outcome.failed) {
      if (SEND_CAPS.has(outcome.call.name)) sendFailed = true;
      const streak = (state.toolErrorStreak.get(outcome.call.name) ?? 0) + 1;
      state.toolErrorStreak.set(outcome.call.name, streak);
      if (!repeated && streak >= 2) {
        note = `\n[Runtime: ${outcome.call.name} failed ${streak} times in a row. Re-read the target range/context or change approach instead of repeating similar failing calls.]`;
      }
    } else {
      stepSucceeded = true;
      state.toolErrorStreak.delete(outcome.call.name);
    }
    state.history.push({
      role: 'tool', content: outcome.content + note, toolCallId: outcome.call.id,
      ...(outcome.structured ? { contentParts: structuredClone(outcome.structured.contentParts) } : {}),
    });
  };

  const isReadOnly = (name: string): boolean => context.capabilities.find(capability => capability.name === name)?.readOnly
    ?? READ_ONLY_CAPS.has(name);
  for (let i = 0; i < calls.length; ) {
    const yieldReason = context.yieldRequested?.();
    const sleeping = context.sleepRequested?.();
    const organizationYield = yieldReason === 'waiting_on_peers' || yieldReason === 'stepped_back';
    if (organizationYield || sleeping) {
      const reason = organizationYield ? `wake yielded (${yieldReason})` : 'wake sleeping';
      const detail = organizationYield
        ? `Tool skipped: this wake yielded (${yieldReason}) before the call could execute.`
        : 'Tool skipped: this wake ended with sleep before the call could execute.';
      for (; i < calls.length; i++) {
        const call = calls[i]!;
        emit({ type: 'tool.skipped', data: { name: call.name, toolCallId: call.id, arguments: call.arguments.slice(0, 1000), reason } });
        state.history.push({ role: 'tool', content: toolText({ error: detail, tool: call.name }), toolCallId: call.id });
      }
      break;
    }
    if (!context.signal.aborted && isReadOnly(calls[i]!.name)) {
      let j = i + 1;
      while (j < calls.length && isReadOnly(calls[j]!.name)) j++;
      if (j - i > 1) {
        const outcomes = await runBounded(calls.slice(i, j), maxReadConcurrency, executeCall);
        for (const outcome of outcomes) recordOutcome(outcome);
        i = j;
        continue;
      }
    }
    recordOutcome(await executeCall(calls[i]!));
    i++;
  }

  if (batch.length > 0 && batch.length !== state.previousBatch?.length) progressed = true;
  state.previousBatch = batch;
  return { progressed, stepExecuted: batch.length, stepSucceeded };
}
