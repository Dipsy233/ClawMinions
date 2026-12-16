import { DEFAULT_COMPACT, type CompactConfig } from '../../core/types/index.js';
import { compactLimits, compactPrefix, messageTokens, planCompact, restoreCompact, summarize, textTokens } from './compact.js';
import type {
  ChatMessage, JsonObject, ModelAdapter, ModelErrorKind, ModelStreamDelta, Runner, RunnerContext, RunnerResult, RuntimeEvent, ToolCall, Usage,
} from '../../core/types/index.js';
import { attachStepContext, buildStepContext, buildSystemPrompt, formatAcceptanceGate } from './prompt.js';
import {
  REPEAT_NOTE, WIRE_FOLD_MIN_TOOL_CHARS, WIRE_FOLD_THRESHOLD_CHARS, argumentsObject, callKey, compactWireHistory,
  copyMessage, errorText, formatToolResultPreview, messageWireChars, shellPreview, shortCacheKey, toolText,
} from './wire.js';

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
