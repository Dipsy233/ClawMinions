import { attachmentHandle } from '../../shared/attachment.js';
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
  acceptsDraft, addRunnerUsage, classifyModelError, executeToolBatch, modelTools, stripDanglingToolCalls, type ToolBatchState,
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

function canRead(capabilities: RunnerContext['capabilities']): boolean {
  return capabilities.some(c => c.name === 'read');
}

export function formatMessageAttachments(attachments?: readonly AttachmentRef[], suggestRead = true): string {
  if (!attachments?.length) return '';
  const lines = attachments.map(att => {
    const dims = att.width !== undefined && att.height !== undefined ? `, ${att.width}x${att.height}` : '';
    const sizeKiB = Math.max(1, Math.ceil(att.bytes / 1024));
    const name = att.name && att.name !== att.uri && att.name !== att.id ? ` ${JSON.stringify(att.name)}` : '';
    const caption = att.caption ? ` ${JSON.stringify(att.caption)}` : '';
    return `- ${attachmentHandle(att)}${name} (${att.mime}${dims}, ${sizeKiB} KiB)${caption}`;
  });
  return `\n[Attachments]${suggestRead ? ' read(path)' : ''}\n${lines.join('\n')}`;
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
          text: `[Unavailable image attachment: ${attachmentHandle(part.ref)}]`,
        });
      }
    }
    out.push({ ...message, contentParts: hydratedParts });
  }
  return out;
}

function privateTextReminder(capabilities: RunnerContext['capabilities']): string {
  const send = capabilities.find(c => c.name === 'send');
  const canSleep = capabilities.some(c => c.name === 'sleep');
  const notice = 'Your last text was not sent.';
  if (!send) return canSleep ? `${notice} Use sleep if done.` : notice;
  const body = acceptsDraft(send) ? 'useDraft=true to forward it unchanged' : 'content';
  return `${notice} Use send with to and ${body}${canSleep ? ', or sleep if done' : ''}.`;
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
  private maxStalledSteps = 3;
  private readonly explicitErrorLimit?: number;
  private get maxConsecutiveErrorSteps(): number {
    return this.explicitErrorLimit ?? Math.max(this.maxStalledSteps + 1, 4);
  }
  /** Apply the new no-progress policy on the next step, including the derived error limit. */
  setMaxStalledSteps(maxStalledSteps = 3): void {
    if (!Number.isSafeInteger(maxStalledSteps) || maxStalledSteps < 0) throw new Error('maxStalledSteps must be a nonnegative integer');
    this.maxStalledSteps = maxStalledSteps;
  }
  private readonly maxReadConcurrency: number;
  private readonly attachments?: AttachmentResolver;
  private readonly fallbackStores = new Map<string, AttachmentResolver>();

  constructor(
    private readonly adapter: ModelAdapter,
    { compact, maxSteps = 0, maxStalledSteps = 3, maxConsecutiveErrorSteps, maxReadConcurrency = 8, attachments }: LlmRunnerOptions = {},
  ) {
    this.compactConfig = { ...DEFAULT_COMPACT, ...compact };
    if (!Number.isSafeInteger(maxSteps) || maxSteps < 0) throw new Error('maxSteps must be a nonnegative integer (0 = unlimited)');
    this.setMaxStalledSteps(maxStalledSteps);
    if (maxConsecutiveErrorSteps !== undefined && (!Number.isSafeInteger(maxConsecutiveErrorSteps) || maxConsecutiveErrorSteps < 0)) throw new Error('maxConsecutiveErrorSteps must be a nonnegative integer');
    if (!Number.isSafeInteger(maxReadConcurrency) || maxReadConcurrency < 1) throw new Error('maxReadConcurrency must be a positive integer');
    this.maxSteps = maxSteps;
    this.explicitErrorLimit = maxConsecutiveErrorSteps;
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
    const suggestRead = canRead(context.capabilities);
    const prefix = currentCompact ? compactPrefix(history, currentCompact, suggestRead) : [];
    const currentWire = [...prefix, ...compactWireHistory(history.slice(start), foldThreshold, { canRead: suggestRead })];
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
    const { candidate, yieldReason } = await summarize(plan, this.adapter, model, 1, context.signal, emit, accumulateUsage, context.yieldRequested);
    if (context.signal.aborted || yieldReason) {
      return { compact: currentCompact ?? null, usage, applied: false, before, after: before, reason: yieldReason ?? 'aborted' };
    }
    if (!candidate || !candidate.summary.trim()) {
      emit({
        type: 'context.compact', model, durationMs: performance.now() - started,
        data: { before, after: before, end: plan.end, applied: false, reason: 'manual' },
      });
      return { compact: currentCompact ?? null, usage, applied: false, before, after: before, reason: 'summary_failed' };
    }
    const candidatePrefix = compactPrefix(history, candidate, suggestRead);
    const retained = messageTokens(compactWireHistory(history.slice(plan.end), foldThreshold, { canRead: suggestRead }));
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
    // The runtime exposes detached views of the full member history. Never re-clone it for each streamed event.
    let minion = context.minion;
    const savedCompact = minion.compact;
    let compact = restoreCompact(history, savedCompact);
    const { enabled, thresholdPercent, maxRequests } = this.compactConfig;
    // One assistant record per accepted ordinary response. Retained tail calls predate the reset.
    let requests = 0;
    if (enabled && maxRequests > 0) {
      for (let i = compact?.requestStart ?? compact?.end ?? 0; i < history.length; i++) {
        if (history[i]!.role === 'assistant') requests++;
      }
    }
    let prefix = compact ? compactPrefix(history, compact, canRead(context.capabilities)) : [];
    const compactResult = () => compact ?? (savedCompact ? null : undefined);
    const usage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let text: string | undefined;
    const emit = (event: RuntimeEvent): void => context.emit({
      minionId: minion.id, model: minion.model, ...event,
    });
    // Partial history is always returned, so completed steps and consumed messages survive a failure.
    const result = (error?: string, yieldReason?: string, errorKind?: RunnerErrorKind, sleepRequested = false): RunnerResult => {
      if (context.signal.aborted) stripDanglingToolCalls(history);
      return {
        history,
        compact: compactResult(),
        text,
        usage,
        ...(error === undefined ? {} : { error }),
        ...(error !== undefined && errorKind !== undefined ? { errorKind } : {}),
        ...(yieldReason === undefined ? {} : { yieldReason }),
        ...(sleepRequested ? { sleepRequested: true } : {}),
      };
    };
    if (context.signal.aborted) return result();
    const senderLabel = (from: string): string => {
      if (from === 'user' || from === 'system') return from;
      return context.formatActor?.(from) ?? from;
    };
    const appendMessages = (incoming: typeof context.messages): void => {
      for (const message of incoming) {
        const attachments = message.attachments?.length ? formatMessageAttachments(message.attachments, canRead(context.capabilities)) : '';
        const placeholder = attachments && ['[Attached image]', '[Attachments]'].includes(message.content);
        history.push({
          role: 'user',
          source: {
            id: message.id, from: message.from,
            ...(message.attachments?.length ? { attachments: structuredClone(message.attachments) } : {}),
          },
          content: `[From: ${senderLabel(message.from)}]${placeholder ? '' : `\n${message.content}`}${attachments}`,
        });
      }
    };
    const wakeStart = history.length;
    const isFreshHistory = wakeStart === 0;
    const initialGate = context.initialAcceptanceGate;
    const pinnedGate = structuredClone(initialGate !== undefined ? initialGate ?? undefined : isFreshHistory ? context.acceptanceGate : undefined);
    const pinnedGateLine = formatAcceptanceGate(pinnedGate);
    let overviewSent = !isFreshHistory || !context.workspaceOverview?.trim();
    appendMessages(context.messages);

    const accumulateUsage = (delta?: Usage): void => addRunnerUsage(usage, delta);
    // Budget-sensitive output projection stays off persisted history so cached prefixes never shift mid-wake.
    const previews = new Map<number, { original?: number; length: number; text: string }>();
    const projectTail = (start: number, aggressive: boolean, threshold: number): ChatMessage[] => {
      const tail = start ? history.slice(start) : history;
      const suggestRead = canRead(context.capabilities);
      const wire = aggressive
        ? compactWireHistory(tail, 0, { keepRecent: 2, aggressive: true, canRead: suggestRead })
        : compactWireHistory(tail, threshold, { canRead: suggestRead });
      const projected = previews.size ? wire.slice() : wire;
      for (const [index, { original, length, text }] of previews) {
        if (index < start || (original !== undefined && (original < start || wire[original - start] !== history[original]))) continue;
        if (wire[index - start] !== history[index]) continue;
        const message = wire[index - start]!;
        projected[index - start] = { ...message, content: text + message.content!.slice(length) };
      }
      return projected;
    };
    const projectHistory = (aggressive: boolean, threshold: number): ChatMessage[] => {
      const tail = projectTail(compact?.end ?? 0, aggressive, threshold);
      return compact ? [...prefix, ...tail] : tail;
    };
    const toolState: ToolBatchState = { history, seen: new Map(), previews, toolErrorStreak: new Map() };
    let lastTeamKey = '';
    let lastCapacity: string | undefined;
    let stalled = 0;
    let recovery: { content: string } | 'used' | undefined;
    let consecutiveErrorSteps = 0;
    let consecutiveTruncations = 0;
    let forceAggressiveFold = false;
    let compactBlocked = false;
    let autoCompactions = 0;
    const MAX_AUTO_COMPACTIONS = 3;
    let overflowError: string | undefined;
    let refreshStatus = false;
    const drainMail = () => {
      const incoming = context.drainMessages?.();
      if (!incoming?.length) return;
      appendMessages(incoming);
      stalled = 0;
      consecutiveErrorSteps = 0;
      consecutiveTruncations = 0;
      toolState.previousBatch = undefined;
      toolState.toolErrorStreak.clear();
    };
    for (let step = 0; this.maxSteps === 0 || step < this.maxSteps; ) {
      if (context.signal.aborted) return result();
      if (context.sleepRequested?.()) return result(undefined, undefined, undefined, true);
      const yieldReason = context.yieldRequested?.();
      if (yieldReason) {
        emit({ type: 'runner.yield', data: { reason: yieldReason, steps: step } });
        return result(undefined, yieldReason);
      }
      // Never interrupt an in-flight request or tool batch. Claim mail only before the next request.
      drainMail();
      minion = context.minion;
      const model = minion.model;
      const capabilities = modelTools(context.capabilities);
      const scopeKey = minion.brief ?? capabilities.map(c => c.name).join(',');
      const cacheKey = shortCacheKey(`${context.workspace}\0${model}\0${scopeKey}`);
      const requestCanSend = capabilities.some(c => c.name === 'send');
      const system = buildSystemPrompt({
        minion, capabilities, acceptanceGate: pinnedGate, workspace: context.workspace,
        managerName: context.managerName, managerIsContact: context.managerIsContact,
        availableModels: context.availableModels, modelHints: context.modelHints,
        deferredBundles: context.deferredBundles, delegableBundles: context.delegableBundles,
        availableSkills: context.availableSkills, agentsInstructions: context.agentsInstructions,
      });
      const isCoordinator = capabilities.some(c =>
        c.name === 'hire' || c.name === 'org.hire'
        || c.name === 'configure' || c.name === 'org.configure',
      );
      const draft = typeof recovery === 'object' ? recovery.content : undefined;
      const reminder = draft !== undefined ? privateTextReminder(capabilities) : undefined;
      // A projected status counts as delivered only after a successful business request.
      const readStatus = (canSend = requestCanSend) => {
        const userIsContact = canSend && (context.userIsContact ?? context.minion.contacts?.includes('user'));
        // The tail is never persisted: every request needs the difference from the pinned system gate.
        const gateLine = userIsContact ? formatAcceptanceGate(context.acceptanceGate) : pinnedGateLine;
        const team = context.teamSummary?.();
        const teamKey = (isCoordinator
          ? team?.replace(/, \d+ queued/g, '')
          : team?.replace(/\((?:running|queued)(?=[,)])/g, '(active')) ?? '';
        const contacts = team && teamKey === lastTeamKey && canSend
          ? context.teamSummary?.(true) : undefined;
        const capacity = context.capacityStatus?.();
        let text = buildStepContext({
          capabilities, userIsContact,
          workspaceOverview: overviewSent ? undefined : context.workspaceOverview,
          gateUpdate: gateLine !== pinnedGateLine ? gateLine ?? 'Acceptance gate cleared.' : undefined,
          teamSummary: () => teamKey !== lastTeamKey ? team : undefined,
          contacts: contacts !== team ? contacts : undefined,
          capacityStatus: () => capacity !== lastCapacity ? capacity : undefined,
          budgetStatus: context.budgetStatus,
        });
        if (reminder) text = text ? `${text}\n${reminder}` : reminder;
        return { text, teamKey, capacity };
      };
      const ctxWin = this.adapter.contextWindowTokens?.(model);
      const foldThreshold = ctxWin ? Math.max(16_000, Math.floor(ctxWin * 2.2)) : WIRE_FOLD_THRESHOLD_CHARS;
      const wireHistory = projectHistory(forceAggressiveFold, foldThreshold);
      let status = readStatus();
      const manualCompact = context.compactRequested?.() === true;
      const byCount = maxRequests > 0 && requests >= maxRequests;
      const canSummarize = manualCompact || (enabled && !compactBlocked && autoCompactions < MAX_AUTO_COMPACTIONS);
      if (canSummarize && (manualCompact || ctxWin || byCount || forceAggressiveFold)) {
        const fixed = messageTokens([{ role: 'system', content: system }]) + textTokens(JSON.stringify(capabilities));
        const before = fixed + messageTokens(attachStepContext(wireHistory, status.text));
        const window = ctxWin ?? Math.max(before, 32_000);
        const { trigger } = compactLimits(window, this.adapter.outputReserveTokens?.(model), thresholdPercent);
        const plan = (manualCompact || forceAggressiveFold || byCount || before >= trigger)
          && planCompact(history, compact, window, manualCompact ? { force: true } : undefined);
        // Compare the same ephemeral status and wire policy, dropping previews of compacted originals.
        const tail = plan ? projectTail(plan.end, forceAggressiveFold, foldThreshold) : [];
        const retained = fixed + messageTokens(attachStepContext(tail, status.text));
        // Price the same pinned text and summary header as the committed projection.
        const fitsThreshold = plan && (manualCompact || forceAggressiveFold || byCount ||
          retained + messageTokens(compactPrefix(history, { end: plan.end, summary: '' }, canRead(capabilities)))
            + plan.summaryTokens < trigger);
        if (fitsThreshold) {
          if (!manualCompact) {
            compactBlocked = true;
            autoCompactions++;
          }
          const compactReason = manualCompact ? 'manual' : forceAggressiveFold ? 'overflow' : byCount ? 'requests' : 'threshold';
          const started = performance.now();
          const { candidate, yieldReason } = await summarize(plan, this.adapter, model, step + 1, context.signal, emit, accumulateUsage, context.yieldRequested);
          if (context.signal.aborted) return result();
          if (yieldReason) {
            emit({ type: 'runner.yield', data: { reason: yieldReason, steps: step } });
            return result(undefined, yieldReason);
          }
          let after = before;
          let applied = false;
          if (candidate) {
            const candidatePrefix = compactPrefix(history, candidate, canRead(capabilities));
            after = retained + messageTokens(candidatePrefix);
            const advanced = plan.end > (compact?.end ?? 0);
            if (after < before || ((byCount || manualCompact) && advanced && candidate.summary.trim().length > 0)) {
              applied = true;
              compact = candidate;
              requests = 0;
              prefix = candidatePrefix;
              refreshStatus = true;
              overflowError = undefined;
              lastTeamKey = '';
              lastCapacity = undefined;
              context.checkpoint?.(history, text, compact);
            }
          }
          emit({ type: 'context.compact', model, durationMs: performance.now() - started,
            data: { before, after, end: plan.end, applied, reason: compactReason } });
          // Compaction does not consume the member's business maxSteps quota; recheck cancellation, budget, mail and live configuration.
          continue;
        }
      }
      if (overflowError) return result(overflowError, undefined, 'task_blocked');
      const currentStep = step;
      step++;
      const modelStarted = performance.now();
      const requestId = `${minion.id}:s${currentStep + 1}:${Math.round(modelStarted)}`;
      const { onDelta, onQueued, onAcquired, onRetry, flush: flushDelta } = createModelStream(emit, model, { step: currentStep + 1, requestId });
      let response;
      let pendingYield: string | undefined;
      const messages: ChatMessage[] = [{ role: 'system', content: system }];
      try {
        // A slot or image resolution can take much longer than a tool batch. Rebuild only the
        // ephemeral tail after each asynchronous boundary; claimed mail itself stays in history.
        const hydrate = wireHistory.some(m => m.contentParts?.some(p => p.type === 'image_ref'));
        const projected = hydrate
          ? await hydrateWireMessages(wireHistory, this.resolverFor(context.workspace), context.signal)
          : wireHistory;
        for (let i = 0; i < projected.length - 1; i++) messages.push(projected[i]!);
        const fixedLength = messages.length;
        const tail = projected.slice(-1);
        const renderTail = () => {
          messages.length = fixedLength;
          for (const message of attachStepContext(tail, status.text)) messages.push(message);
        };
        const checkDispatch = () => {
          context.signal.throwIfAborted();
          pendingYield = context.yieldRequested?.();
          if (pendingYield) throw new Error(pendingYield);
        };
        const updateTail = () => {
          checkDispatch();
          const offset = history.length;
          drainMail();
          for (let i = offset; i < history.length; i++) tail.push(history[i]!);
          // A queued request can only advertise contacts for a tool it still has and actually offers.
          status = readStatus(requestCanSend && context.capabilities.some(c => c.name === 'send'));
          renderTail();
        };
        if (hydrate) updateTail();
        else renderTail();
        // Compaction and queue refreshes do not spend the single recovery request.
        if (draft !== undefined) recovery = 'used';
        response = await this.adapter.complete({
          model,
          messages, capabilities, signal: context.signal, cacheKey,
          replayFrom: 1 + prefix.length + Math.max(0, wakeStart - (compact?.end ?? 0)),
          beforeDispatch: updateTail,
          checkDispatch,
          onQueued,
          onAcquired,
          onRetry,
          onDelta,
        });
      } catch (error) {
        flushDelta();
        if (pendingYield) {
          emit({ type: 'runner.yield', data: { reason: pendingYield, steps: currentStep } });
          return result(undefined, pendingYield);
        }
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
      if (refreshStatus) compactBlocked = false;
      refreshStatus = false;
      overviewSent = true;
      lastTeamKey = status.teamKey;
      lastCapacity = status.capacity;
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
      const { progressed, stepExecuted, stepSucceeded } = await executeToolBatch(
        calls, context, emit, toolState, this.maxReadConcurrency, draft,
      );
      if (context.signal.aborted) return result();
      context.checkpoint?.(history, text, compactResult());
      if (context.sleepRequested?.()) return result(undefined, undefined, undefined, true);
      const postBatchYield = context.yieldRequested?.();
      if (postBatchYield) {
        emit({ type: 'runner.yield', data: { reason: postBatchYield, steps: step } });
        return result(undefined, postBatchYield);
      }
      // Empty batches (including private prose) must not bypass the no-progress limit.
      stalled = progressed ? 0 : stalled + 1;
      if (stepSucceeded) recovery = undefined;
      if (!response.continuation && !calls.length && assistant.content?.trim()) {
        if (recovery === 'used') {
          emit({ type: 'runner.yield', data: { reason: 'stalled', detail: 'unresolved_text', steps: step } });
          return result(undefined, 'stalled');
        }
        recovery = { content: assistant.content };
      }
      if (this.maxStalledSteps > 0 && stalled >= this.maxStalledSteps) {
        emit({ type: 'runner.yield', data: { reason: 'stalled', steps: step } });
        history.push({ role: 'user', content: `[Runtime: ${stalled} consecutive steps made no tool progress (no calls or repeated calls with unchanged results), so this wake paused. A new message will wake you; then change approach or report what blocks you.]` });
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
