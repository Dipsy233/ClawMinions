import { MAX_DELIVERY_ATTEMPTS, clip, type Actor } from './actor.js';
import type { RuntimeContext } from './context.js';
import type { Message, RunnerErrorKind } from '../types/index.js';

function summarizeFailureReason(error: string): string {
  const firstLine = error.split(/\r?\n/)[0]?.trim() ?? error.trim();
  return clip(firstLine, 160);
}

/** Clear cached L1/L2 deduplication alerts for a model once a wake on that model recovers. */
export function clearFailureAlertsForModel(notifiedFailureKeys: Set<string>, model: string): void {
  const token = `|${model}|`;
  for (const key of notifiedFailureKeys) {
    if (key.includes(token)) notifiedFailureKeys.delete(key);
  }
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
      const complete = anchor.toolCalls.every(call => responded.has(call.id));
      if (!complete) {
        history.length = i;
        continue;
      }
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
  const handle = clip(actor.minion.name, 60);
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
  if (id === rt.root) {
    rt.stop(`runner error: ${error}`, errorKind ? { errorKind, model } : undefined);
    return;
  }
  const kept: Message[] = [];
  for (const message of handBack) {
    const attempts = (rt.deliveryAttempts.get(message.id) ?? 0) + 1;
    rt.deliveryAttempts.set(message.id, attempts);
    if (attempts >= MAX_DELIVERY_ATTEMPTS) rt.deadLetter(message, `${attempts} failed wakes: ${clip(error, 200)}`);
    else kept.push(message);
  }
  if (kept.length) rt.mail.requeue(id, kept);
  actor.suspended = true;
  if (rt.phase !== 'running' && rt.phase !== 'waiting') return;

  const alternativeModels = rt.validModels
    ? [...rt.validModels].filter(alias => alias !== model)
    : [];
  const managerId = rt.manager(actor);
  const queued = kept.length ? ` ${kept.length} unprocessed message(s) stay queued for it.` : '';

  // L2: Global configuration fault (auth / quota). If there is no alternative model alias to fail over to,
  // circuit-break the run directly for the user instead of flooding managers with N identical auth/quota mails.
  if (errorKind === 'global_config') {
    if (alternativeModels.length === 0) {
      rt.stop(`model configuration error (${model}): ${clip(error, 300)}`, { errorKind: 'global_config', model });
      return;
    }
    const dedupeKey = `${managerId}|${model}|global_config`;
    if (rt.notifiedFailureKeys.has(dedupeKey)) return;
    rt.notifiedFailureKeys.add(dedupeKey);
    rt.enqueue(
      'system',
      managerId,
      `Member ${handle} paused due to a model configuration/quota issue on "${model}" (${summarizeFailureReason(error)}). Switch its model with configure (available alternatives: ${alternativeModels.join(', ')}) or retire it.`,
    );
    return;
  }

  // L1: Transient upstream/transport error. Deduplicate concurrent alerts for the same (manager, model)
  // and strip raw HTTP/stack dumps so managers do not act as manual retry scripts.
  if (errorKind === 'transient_infra') {
    const dedupeKey = `${managerId}|${model}|transient_infra`;
    if (rt.notifiedFailureKeys.has(dedupeKey)) return;
    rt.notifiedFailureKeys.add(dedupeKey);
    const modelHint = alternativeModels.length
      ? ` You can switch its model with configure (${alternativeModels.join(', ')}), message it to retry, or retire it.`
      : ' Message it to retry when ready, or retire it if no longer needed.';
    rt.enqueue(
      'system',
      managerId,
      `Member ${handle} paused after transient upstream failure on "${model}" (${summarizeFailureReason(error)}). Its history is kept.${queued}${modelHint}`,
    );
    return;
  }

  // L3: Task-level blocker (or unclassified runner/custom error) — send concise, actionable alert to direct manager.
  const touched = rt.formatTouched(id);
  const touchedLine = touched ? `\nFiles touched: ${touched}` : '';
  rt.enqueue(
    'system',
    managerId,
    `Member ${handle} failed: ${clip(error, 600)}${touchedLine}\nIts history is kept.${queued} It sleeps until it receives a new message. Options: message it to retry, change its model with configure first, or retire it (returns its unfinished messages) and reassign the work.`,
  );
}
