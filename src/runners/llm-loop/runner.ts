import { createModelStream } from './stream.js';
import { createAttachmentStore } from '../../adapters/attachments/index.js';
import { DEFAULT_COMPACT, type CompactConfig } from '../../core/types/index.js';
import { compactLimits, compactPrefix, messageTokens, planCompact, restoreCompact, summarize, textTokens } from './compact.js';
import type {
  AttachmentRef, AttachmentResolver, ChatContentPart, ChatMessage, CompactRunContext, CompactRunResult, ModelAdapter,
  Runner, RunnerContext, RunnerErrorKind, RunnerResult, RuntimeEvent, Usage,
} from '../../core/types/index.js';
import { attachStepContext, buildStepContext, buildSystemPrompt, formatAcceptanceGate } from './prompt.js';
import {
  WIRE_FOLD_THRESHOLD_CHARS, compactWireHistory, copyMessage, messageWireChars, shortCacheKey,
} from './wire.js';
import {
  addRunnerUsage, classifyModelError, executeToolBatch, stripDanglingToolCalls,
} from './tool-batch.js';

export interface LlmRunnerOptions {
  /** Per-minion context compaction policy (enabled by default). */
  compact?: CompactConfig;
  /** Maximum model/tool steps per wake; 0 (default) means unlimited. */
  maxSteps?: number;
  /** Consecutive no-progress steps before yielding a wake so a stuck minion stops burning tokens. Default 3; 0 disables. */
  maxStalledSteps?: number;
  /** Consecutive steps where every tool call failed before yielding a wake. Default 4 (or maxStalledSteps + 1); 0 disables. */
  maxConsecutiveErrorSteps?: number;
  /** Max concurrent executions within a contiguous read-only tool batch. Default 8. */
  maxReadConcurrency?: number;
  /** Optional attachment resolver for hydrating `image_ref` parts on the wire (defaults to `createAttachmentStore(context.workspace)`). */
  attachments?: AttachmentResolver;
}

export function formatMessageAttachments(attachments?: readonly AttachmentRef[]): string {
  if (!attachments?.length) return '';
  const lines = attachments.map(att => {
    const dims = att.width !== undefined && att.height !== undefined ? `, ${att.width}x${att.height}` : '';
    const sizeKiB = Math.max(1, Math.ceil(att.bytes / 1024));
    const extras: string[] = [];
    if (att.name && att.name !== att.uri && att.name !== att.id) extras.push(att.name);
    if (att.caption) extras.push(`"${att.caption}"`);
    const meta = extras.length ? ` [${extras.join(' — ')}]` : '';
    return `- ${att.id}: ${att.uri} (${att.mime}${dims}, ${sizeKiB} KiB)${meta} — inspect with read("${att.uri}")`;
  });
  return `\n[Attachments]\n${lines.join('\n')}`;
}

async function hydrateWireMessages(
  messages: ChatMessage[],
  resolver: AttachmentResolver,
  signal: AbortSignal,
): Promise<ChatMessage[]> {
  if (!messages.some(m => m.contentParts?.some(p => p.type === 'image_ref'))) return messages;
  const out: ChatMessage[] = [];
  for (const message of messages) {
    if (!message.contentParts?.some(p => p.type === 'image_ref')) {
      out.push(message);
      continue;
    }
    const hydratedParts: ChatContentPart[] = [];
    for (const part of message.contentParts) {
      if (part.type !== 'image_ref') {
        hydratedParts.push(part);
        continue;
      }
      try {
        const dataUrl = await resolver.toDataUrl(part.ref, { signal });
        hydratedParts.push({
          type: 'image_url',
          image_url: { url: dataUrl, ...(part.detail ? { detail: part.detail } : {}) },
        });
      } catch (err) {
        if (signal.aborted) throw err;
        hydratedParts.push({
          type: 'text',
          text: `[Unavailable image attachment: ${part.ref.uri}]`,
        });
      }
    }
    out.push({ ...message, contentParts: hydratedParts });
  }
  return out;
}

/** One wake = a tool loop; the runtime, not this runner, owns actor histories. */
export class LlmRunner implements Runner {
  private compactConfig: Required<CompactConfig>;
  /** A running wake keeps its current policy. */
  setCompactConfig(config: CompactConfig): void {
    this.compactConfig = { ...DEFAULT_COMPACT, ...config };
  }
  private maxSteps: number;
  /** Update the per-wake step cap for subsequent wakes (and remaining checks of this wake). */
  setMaxSteps(maxSteps: number): void {
    if (!Number.isSafeInteger(maxSteps) || maxSteps < 0) throw new Error('maxSteps must be a nonnegative integer (0 = unlimited)');
    this.maxSteps = maxSteps;
  }
  private readonly maxStalledSteps: number;
  private readonly maxConsecutiveErrorSteps: number;
  private readonly maxReadConcurrency: number;
  private readonly attachments?: AttachmentResolver;
  private readonly fallbackStores = new Map<string, AttachmentResolver>();

  constructor(
    private readonly adapter: ModelAdapter,
    { compact, maxSteps = 0, maxStalledSteps = 3, maxConsecutiveErrorSteps, maxReadConcurrency = 8, attachments }: LlmRunnerOptions = {},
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
    this.attachments = attachments;
  }

  private resolverFor(workspace: string): AttachmentResolver {
    if (this.attachments) return this.attachments;
    let store = this.fallbackStores.get(workspace);
    if (!store) {
      store = createAttachmentStore(workspace);
      this.fallbackStores.set(workspace, store);
    }
    return store;
  }

  async compact(context: CompactRunContext): Promise<CompactRunResult> {
    const history = context.minion.history.map(copyMessage);
    const savedCompact = context.minion.compact;
    const currentCompact = restoreCompact(history, savedCompact);
    const model = context.minion.model;
    const ctxWin = this.adapter.contextWindowTokens?.(model);
    const foldThreshold = ctxWin ? Math.max(16_000, Math.floor(ctxWin * 2.2)) : WIRE_FOLD_THRESHOLD_CHARS;
    const start = currentCompact?.end ?? 0;
    const prefix = currentCompact ? compactPrefix(history, currentCompact) : [];
    const currentWire = [...prefix, ...compactWireHistory(history.slice(start), foldThreshold)];
    const before = messageTokens(currentWire);
    const window = ctxWin ?? Math.max(before, 32_000);
    const force = context.force ?? true;
    const plan = planCompact(history, currentCompact, window, { force });
    if (!plan || plan.end <= start) {
      return { compact: currentCompact ?? null, applied: false, before, after: before, reason: 'nothing_to_compact' };
    }
    const usage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    const accumulateUsage = (delta?: Usage): void => addRunnerUsage(usage, delta);
    const emit = (event: RuntimeEvent): void => context.emit({
      minionId: context.minion.id, model, ...event,
    });
    const started = performance.now();
    const candidate = await summarize(plan, this.adapter, model, 1, context.signal, emit, accumulateUsage);
    if (context.signal.aborted) {
      return { compact: currentCompact ?? null, usage, applied: false, before, after: before, reason: 'aborted' };
    }
    if (!candidate || !candidate.summary.trim()) {
      emit({
        type: 'context.compact', model, durationMs: performance.now() - started,
        data: { before, after: before, end: plan.end, applied: false, reason: 'manual' },
      });
      return { compact: currentCompact ?? null, usage, applied: false, before, after: before, reason: 'summary_failed' };
    }
    const candidatePrefix = compactPrefix(history, candidate);
    const retained = messageTokens(compactWireHistory(history.slice(plan.end), foldThreshold));
    const after = retained + messageTokens(candidatePrefix);
    const applied = force ? plan.end > start : after < before;
    emit({
      type: 'context.compact', model, durationMs: performance.now() - started,
      data: { before, after, end: plan.end, applied, reason: 'manual' },
    });
    if (!applied) {
      return { compact: currentCompact ?? null, usage, applied: false, before, after, reason: 'not_smaller' };
    }
    return { compact: candidate, usage, applied: true, before, after, reason: 'manual' };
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
    const result = (error?: string, yieldReason?: string, errorKind?: RunnerErrorKind): RunnerResult => {
      if (context.signal.aborted) stripDanglingToolCalls(history);
      return {
        history,
        compact: compactResult(),
        text,
        usage,
        ...(error === undefined ? {} : { error }),
        ...(error !== undefined && errorKind !== undefined ? { errorKind } : {}),
        ...(yieldReason === undefined ? {} : { yieldReason }),
      };
    };
    if (context.signal.aborted) return result();
    const senderLabel = (from: string): string => {
      if (from === 'user' || from === 'system') return from;
      return context.formatActor?.(from) ?? from;
    };
    const appendMessages = (incoming: typeof context.messages): void => {
      for (const message of incoming) {
        history.push({
          role: 'user',
          source: { id: message.id, from: message.from },
          content: `[From: ${senderLabel(message.from)}]\n${message.content}${formatMessageAttachments(message.attachments)}`,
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

    const accumulateUsage = (delta?: Usage): void => addRunnerUsage(usage, delta);
    const seen = new Map<string, { content: string; index: number }>();
    // Budget-sensitive output projection stays off persisted history so cached prefixes never shift mid-wake.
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
    let compactBlocked = false;
    let autoCompactions = 0;
    const MAX_AUTO_COMPACTIONS = 3;
    let overflowError: string | undefined;
    let refreshStatus = false;
    let shouldDrainIncoming = false;
    for (let step = 0; this.maxSteps === 0 || step < this.maxSteps; ) {
      if (context.signal.aborted) return result();
      const yieldReason = context.yieldRequested?.();
      if (yieldReason) {
        emit({ type: 'runner.yield', data: { reason: yieldReason, steps: step } });
        return result(undefined, yieldReason);
      }
      if (shouldDrainIncoming) {
        shouldDrainIncoming = false;
        const incoming = context.drainMessages?.() ?? [];
        if (incoming.length) {
          appendMessages(incoming);
          stalled = 0;
          consecutiveErrorSteps = 0;
          consecutiveTruncations = 0;
          toolErrorStreak.clear();
        }
      }
      const model = context.minion.model;
      // Keep messages[0] acceptanceGate pinned to this wake's initial snapshot so mid-wake gate updates never bust
      // the system prefix KV cache; any mid-wake gate change is emitted append-only in buildStepContext below.
      const capabilities = context.capabilities;
      const scopeKey = context.minion.brief ?? capabilities.map(c => c.name).join(',');
      const cacheKey = shortCacheKey(`${context.workspace}\0${model}\0${scopeKey}`);
      const hasDelivery = Boolean(context.minion.contacts?.includes('user'))
        || capabilities.some(c => c.name === 'org.complete');
      const system = buildSystemPrompt({ ...context, capabilities, acceptanceGate: pinnedGate });
      let gateUpdate: string | undefined;
      if (hasDelivery) {
        const currentGateLine = formatAcceptanceGate(context.acceptanceGate) ?? '';
        if (refreshStatus || currentGateLine !== lastGateLine) {
          lastGateLine = currentGateLine;
          gateUpdate = currentGateLine || 'Acceptance gate cleared.';
        }
      }
      const refreshAfterCompact = refreshStatus;
      refreshStatus = false;
      const overviewPending = !overviewSent && Boolean(context.workspaceOverview);
      const workspaceOverview = overviewPending ? context.workspaceOverview : undefined;
      const isCoordinator = capabilities.some(c =>
        c.name === 'spawn' || c.name === 'spawn_team' || c.name === 'org.spawn' || c.name === 'org.spawn_team'
        || c.name === 'configure' || c.name === 'org.configure',
      );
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
      const ctxWin = this.adapter.contextWindowTokens?.(model);
      const foldThreshold = ctxWin ? Math.max(16_000, Math.floor(ctxWin * 2.2)) : WIRE_FOLD_THRESHOLD_CHARS;
      const wireHistory = projectHistory(forceAggressiveFold, foldThreshold);
      const wireMessages = attachStepContext(wireHistory, stepContext);
      const messages: ChatMessage[] = [{ role: 'system', content: system }, ...wireMessages];
      const manualCompact = context.compactRequested?.() === true;
      const byCount = maxRequests > 0 && requests >= maxRequests;
      const canSummarize = manualCompact
        || (enabled && !compactBlocked && autoCompactions < MAX_AUTO_COMPACTIONS && context.yieldRequested?.() !== 'maxTokens');
      if (canSummarize && (manualCompact || ctxWin || byCount || forceAggressiveFold)) {
        const fixed = messageTokens([{ role: 'system', content: system }]) + textTokens(JSON.stringify(capabilities));
        const before = fixed + messageTokens(wireMessages);
        const window = ctxWin ?? Math.max(before, 32_000);
        const { trigger, summary } = compactLimits(window, this.adapter.outputReserveTokens?.(model), thresholdPercent);
        const plan = (manualCompact || forceAggressiveFold || byCount || before >= trigger)
          && planCompact(history, compact, window, manualCompact ? { force: true } : undefined);
        const tail = plan ? compactWireHistory(history.slice(plan.end), foldThreshold) : [];
        const retained = fixed + messageTokens(tail);
        if (plan && (manualCompact || forceAggressiveFold || byCount || retained + summary < trigger)) {
          if (!manualCompact) {
            compactBlocked = true;
            autoCompactions++;
          }
          const started = performance.now();
          const candidate = await summarize(plan, this.adapter, model, step + 1, context.signal, emit, accumulateUsage);
          if (context.signal.aborted) return result();
          let after = before;
          let applied = false;
          if (candidate) {
            const candidatePrefix = compactPrefix(history, candidate);
            after = retained + messageTokens(candidatePrefix);
            const advanced = plan.end > (compact?.end ?? 0);
            if (after < before || ((byCount || manualCompact) && advanced && candidate.summary.trim().length > 0)) {
              applied = true;
              compact = candidate;
              requests = 0;
              prefix = candidatePrefix;
              forceAggressiveFold = false;
              refreshStatus = true;
              overflowError = undefined;
              lastTeamKey = lastWaitersKey = '';
              lastCapacity = undefined;
              context.checkpoint?.(history, text, compact);
            }
          }
          const compactReason = manualCompact ? 'manual' : forceAggressiveFold ? 'overflow' : byCount ? 'requests' : 'threshold';
          emit({ type: 'context.compact', model, durationMs: performance.now() - started,
            data: { before, after, end: plan.end, applied, reason: compactReason } });
          // Compaction does not consume the member's business maxSteps quota; recheck cancellation, budget, mail and live configuration.
          shouldDrainIncoming = true;
          continue;
        }
      }
      if (overviewPending) overviewSent = true;
      if (overflowError) return result(overflowError, undefined, 'task_blocked');
      const currentStep = step;
      step++;
      shouldDrainIncoming = true;
      const modelStarted = performance.now();
      const requestId = `${context.minion.id}:s${currentStep + 1}:${Math.round(modelStarted)}`;
      const { onDelta, onQueued, onAcquired, flush: flushDelta } = createModelStream(emit, model, { step: currentStep + 1, requestId });
      let response;
      try {
        const wireForComplete = messages.some(m => m.contentParts?.some(p => p.type === 'image_ref'))
          ? await hydrateWireMessages(messages, this.resolverFor(context.workspace), context.signal)
          : messages;
        response = await this.adapter.complete({
          model,
          messages: wireForComplete, capabilities, signal: context.signal, cacheKey,
          onQueued,
          onAcquired,
          onRetry: info => emit({ type: 'model.retry', model, data: { ...info } }),
          onDelta,
        });
      } catch (error) {
        flushDelta();
        const classified = classifyModelError(error);
        if (classified.usage) accumulateUsage(classified.usage);
        emit({
          type: 'model.error',
          model,
          durationMs: performance.now() - modelStarted,
          ...(classified.usage ? { usage: classified.usage } : {}),
          data: {
            requestId,
            error: classified.message,
            kind: classified.kind,
            aborted: context.signal.aborted,
            ...(classified.status === undefined ? {} : { status: classified.status }),
            ...(classified.requestBytes === undefined ? {} : { requestBytes: classified.requestBytes }),
            ...(classified.attempts === undefined ? {} : { attempts: classified.attempts }),
          },
        });
        if (context.signal.aborted) return result();
        const hasMoreSteps = this.maxSteps === 0 || step < this.maxSteps;
        if (classified.kind === 'context_length' && !forceAggressiveFold && hasMoreSteps) {
          // Retrying an identical oversized request only consumes another step.
          const smaller = projectHistory(true, foldThreshold);
          const chars = (items: ChatMessage[]) => items.reduce((sum, item) => sum + messageWireChars(item), 0);
          const images = (items: ChatMessage[]) => items.reduce((sum, item) => sum + (item.contentParts?.filter(p => p.type !== 'text').length ?? 0), 0);
          if (chars(smaller) >= chars(wireHistory) && images(smaller) >= images(wireHistory)) overflowError = classified.message;
          forceAggressiveFold = true;
          consecutiveErrorSteps++;
          continue;
        }
        if (classified.kind === 'length' && consecutiveTruncations === 0 && hasMoreSteps) {
          consecutiveTruncations++;
          consecutiveErrorSteps++;
          history.push({
            role: 'user',
            content: '[Runtime: your previous response hit the model output token limit (finish_reason=length) and was discarded because truncated tool calls cannot execute safely. Retry in smaller chunks: use targeted edit or ranged writes, avoid echoing large text, and emit fewer tool calls per reply.]',
          });
          context.checkpoint?.(history, text, compactResult());
          continue;
        }
        return result(classified.message, undefined, classified.runnerErrorKind);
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
          step,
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
      // Observation only: expose prose from every accepted response, without sending mail or completing the run.
      if (assistant.content?.trim()) {
        emit({ type: 'model.message', data: { requestId, content: assistant.content } });
      }
      if (!calls.length) {
        emit({ type: 'runner.yield', data: { reason: context.signal.aborted ? 'aborted' : 'model_done', steps: step } });
        return result();
      }
      const { progressed, stepExecuted, stepSucceeded } = await executeToolBatch(
        calls, context, emit, { history, seen, previews, toolErrorStreak }, this.maxReadConcurrency,
      );
      if (context.signal.aborted) return result();
      context.checkpoint?.(history, text, compactResult());
      stalled = stepExecuted > 0 && !progressed ? stalled + 1 : 0;
      if (this.maxStalledSteps > 0 && stalled >= this.maxStalledSteps) {
        emit({ type: 'runner.yield', data: { reason: 'stalled', steps: step } });
        history.push({ role: 'user', content: `[Runtime: ${stalled} consecutive steps only repeated earlier calls with unchanged results, so this wake paused. A new message will wake you; then change approach or report what blocks you.]` });
        return result(undefined, 'stalled');
      }
      consecutiveErrorSteps = stepExecuted > 0 && !stepSucceeded ? consecutiveErrorSteps + 1 : 0;
      if (this.maxConsecutiveErrorSteps > 0 && consecutiveErrorSteps >= this.maxConsecutiveErrorSteps) {
        emit({ type: 'runner.yield', data: { reason: 'error_loop', steps: step } });
        history.push({ role: 'user', content: `[Runtime: ${consecutiveErrorSteps} consecutive steps failed every tool call, so this wake paused. A new message will wake you; change approach or report what blocks you.]` });
        return result(undefined, 'error_loop');
      }
    }
    emit({ type: 'runner.yield', data: { reason: 'max_steps', steps: this.maxSteps } });
    history.push({ role: 'user', content: `[Runtime: this wake reached its ${this.maxSteps}-step limit. Pause here; continue only on a new wake message.]` });
    return result(undefined, 'max_steps');
  }
}
