import { MAX_DELIVERY_ATTEMPTS, clip, type Actor } from './actor.js';
import type { RuntimeContext } from './context.js';
import { dependsOn } from './wait.js';
import type { Message, RunnerErrorKind } from '../types/index.js';

function summarizeFailureReason(error: string): string {
  const firstLine = error.split(/\r?\n/)[0]?.trim() ?? error.trim();
  return clip(firstLine, 160);
}

/** Remove runner-injected [Runtime: ...] tails and dangling unmatched assistant toolCalls before an in-place retry. */
export function sanitizeHistoryForRetry(actor: Actor): void {
  const history = actor.minion.history;
  while (history.length > 0) {
    const last = history[history.length - 1]!;
    if (last.role === 'user' && !last.source && typeof last.content === 'string' && last.content.startsWith('[Runtime:')) {
      history.pop();
      continue;
    }
    let i = history.length - 1;
    const responded = new Set<string>();
    while (i >= 0 && history[i]!.role === 'tool') {
      if (history[i]!.toolCallId) responded.add(history[i]!.toolCallId!);
      i--;
    }
    const anchor = i >= 0 ? history[i]! : undefined;
    if (anchor?.role === 'assistant' && anchor.toolCalls?.length) {
      // A partially executed batch can already have performed side effects (e.g. send).
      // Keep the matched calls and their results so a retry sees what actually happened.
      const answered = anchor.toolCalls.filter(call => responded.has(call.id));
      if (!answered.length) {
        history.length = i;
        continue;
      }
      anchor.toolCalls = answered;
    }
    break;
  }
}

/** Failed wake: keep messages (bounded), suspend the minion, and route by L1/L2/L3 error class. */
export function routeMinionFailure(
  rt: RuntimeContext,
  actor: Actor,
  error: string,
  handBack: Message[],
  errorKind?: RunnerErrorKind,
): void {
  const id = actor.minion.id;
  const handle = actor.minion.name.length > 60 ? id : actor.minion.name;
  const model = actor.minion.model;
  actor.minion.lastError = clip(error, 1000);
  rt.emit({
    type: 'minion.error',
    minionId: id,
    model,
    data: {
      error,
      handedBack: handBack.length,
      ...(errorKind ? { errorKind } : {}),
    },
  });
  const kept: Message[] = [];
  for (const message of handBack) {
    const attempts = (rt.deliveryAttempts.get(message.id) ?? 0) + 1;
    if (attempts >= MAX_DELIVERY_ATTEMPTS) {
      rt.deadLetter(message, `${attempts} failed wakes: ${clip(error, 200)}`);
    } else {
      rt.deliveryAttempts.set(message.id, attempts);
      kept.push(message);
    }
  }
  if (kept.length) rt.mail.requeue(id, kept);
  actor.suspended = true;
  if (id === rt.root) {
    rt.stop(`runner error: ${error}`, errorKind ? { errorKind, model } : undefined);
    return;
  }
  if (rt.phase !== 'running' && rt.phase !== 'waiting') return;

  const alternativeModels = rt.validModels
    ? [...rt.validModels].filter(alias => alias !== model)
    : [];
  const managerId = rt.manager(actor.minion);
  const manager = rt.actors.get(managerId)!;
  const alternatives = alternativeModels.length && manager.minion.capabilities.some(g => rt.registry.resolveName(g.name) === 'configure')
    ? ` Alternative models: ${alternativeModels.join(', ')}.` : '';
  const notifyManager = (content: string): void => {
    const targets = manager.waitingFor?.size && dependsOn(rt, manager, id)
      ? `\nSuspended wait: ${[...manager.waitingFor].map(peer => rt.actors.get(peer)?.minion.name).join(', ')}. Completion progress is preserved.` : '';
    rt.enqueue('system', managerId, content + targets, {
      failureNotice: true, failedMemberId: id, failedWakeId: actor.wakeSequence, ...(targets ? { waitFailure: true } : {}),
    });
  };
  const queued = kept.length ? ` ${kept.length} unprocessed message(s) stay queued for it.` : '';

  // L2: retain the failure notice for recovery even if a single-model configuration must stop.
  if (errorKind === 'global_config') {
    if (alternativeModels.length === 0) {
      notifyManager(`Member ${handle} paused due to a model configuration/quota issue on "${model}" (${summarizeFailureReason(error)}). No alternative model is configured.`);
      rt.stop(`model configuration error (${model}): ${clip(error, 300)}`, { errorKind: 'global_config', model });
      return;
    }
    notifyManager(
      `Member ${handle} paused due to a model configuration/quota issue on "${model}" (${summarizeFailureReason(error)}).${alternatives}`,
    );
    return;
  }

  // L1: keep a concise alert for each failed wake, even when several share a model.
  if (errorKind === 'transient_infra') {
    notifyManager(
      `Member ${handle} paused after transient upstream failure on "${model}" (${summarizeFailureReason(error)}). Its history is kept.${queued}${alternatives}`,
    );
    return;
  }

  // L3: Task-level blocker (or unclassified runner/custom error) — send concise, actionable alert to direct manager.
  const files = rt.filesOf(id);
  const touched = files.slice(0, 16);
  if (files.length > touched.length) touched.push(`+${files.length - touched.length} more`);
  const touchedLine = touched.length ? `\nFiles touched: ${touched.join(', ')}` : '';
  notifyManager(
    `Member ${handle} failed: ${clip(error, 600)}${touchedLine}\nIts history is kept.${queued} It remains suspended until retry or new mail.`,
  );
}
