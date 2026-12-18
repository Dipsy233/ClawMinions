import { clip, type Actor } from './actor.js';

export interface BudgetNoticeOptions {
  used: number;
  warnTokens: number;
  maxTokens: number;
  remaining: number;
  lastRequestTokens: number;
  critical: boolean;
}

export function delivererBudgetNotice(options: BudgetNoticeOptions): string {
  const { used, warnTokens, maxTokens, remaining, lastRequestTokens, critical } = options;
  if (maxTokens <= 0) {
    return `Token budget notice: ${used} tokens used (crossed soft warning threshold ${warnTokens}; no hard token cap). Converge cleanly when ready.`;
  }
  return critical
    ? `Token budget notice: ${used} of ${maxTokens} tokens used (${remaining} left; last step used ${lastRequestTokens}). Your next request is likely the FINAL model call before stop — send your final reply to "user" via send IN THIS SAME REPLY.`
    : `Token budget notice: ${used} of ${maxTokens} tokens used (${remaining} left). At the limit no new model requests start and the run stops. Wrap up now and send your final reply to "user" via send.`;
}

export function workerBudgetNotice(options: {
  used: number;
  warnTokens: number;
  maxTokens: number;
  remaining: number;
  action: string;
}): string {
  const { used, warnTokens, maxTokens, remaining, action } = options;
  return maxTokens > 0
    ? `Token budget notice: ${used} of ${maxTokens} team tokens used (${remaining} left). Converge now and ${action}.`
    : `Token budget notice: ${used} team tokens used (soft warning threshold ${warnTokens}). Converge cleanly and ${action}.`;
}

export function capacityStatusText(options: {
  canSpawn: boolean;
  active: number;
  maxConcurrent: number;
  concurrencyScope?: 'request' | 'wake';
  maxMinions: number;
  maxTurns: number;
  maxTokens: number;
  turns: number;
  actorsCount: number;
  tokenWarned: boolean;
  budgetTokens: number;
}): string | undefined {
  if (!options.canSpawn) return undefined;
  const { active, maxConcurrent, concurrencyScope, maxMinions, maxTurns, turns, actorsCount } = options;
  const limits: string[] = [];
  if (concurrencyScope !== 'request') {
    limits.push(`${active}/${maxConcurrent} concurrent slots in use (including you)`);
  }
  if (maxMinions > 0) {
    const remaining = Math.max(0, maxMinions - actorsCount);
    const threshold = Math.max(3, Math.ceil(maxMinions * 0.25));
    if (remaining <= threshold) {
      limits.push(`remaining member creations: ${remaining}`);
    }
  }
  if (maxTurns > 0) {
    const remaining = Math.max(0, maxTurns - turns);
    const threshold = Math.max(3, Math.ceil(maxTurns * 0.25));
    if (remaining <= threshold) {
      limits.push(`remaining wakes: ${remaining}`);
    }
  }
  if (!limits.length) return undefined;
  return `Team capacity: ${limits.join('; ')}.`;
}

export function runnerBudgetStatus(options: {
  tokenWarned: boolean;
  used: number;
  warnTokens: number;
  maxTokens: number;
  stepEst: number;
  canReplyUser: boolean;
}): string | undefined {
  const { tokenWarned, used, warnTokens, maxTokens, stepEst, canReplyUser } = options;
  if (!tokenWarned) return undefined;
  if (maxTokens <= 0) {
    return `Budget notice: ${used} tokens used (crossed soft warning threshold ${warnTokens}; no hard token cap).`;
  }
  const remaining = Math.max(0, maxTokens - used);
  const isFinalCall = stepEst > 0 && remaining <= Math.ceil(stepEst * 1.5);
  if (isFinalCall) {
    const urgent = canReplyUser
      ? 'if ready to reply to the user, send your final reply to "user" via send now; for a subtask, return your summary to waiters'
      : 'return your final summary immediately without tool calls';
    return `Budget critical (${used}/${maxTokens} tokens used, ${remaining} left; this may be the last request): ${urgent}.`;
  }
  const action = canReplyUser
    ? 'converge now and send your final reply to "user" via send when ready'
    : 'converge now and return your final summary';
  return `Budget critical: ${used}/${maxTokens} tokens used (${remaining} left) — ${action}.`;
}

export function rosterText(options: {
  actors: Map<string, Actor>;
  root: string;
  pending(minionId: string): number;
}): string {
  const members = [...options.actors.values()].filter(actor => actor.minion.id !== options.root && actor.minion.status !== 'retired');
  if (!members.length) return '';
  const formatRef = (id: string): string => clip(options.actors.get(id)?.minion.name ?? id, 30);
  const lines = members.slice(0, 20).map(({ minion, suspended, waitingFor, lastYieldReason }) => {
    const pendingCount = options.pending(minion.id);
    const waitingInfo = waitingFor?.size ? `waiting on [${[...waitingFor].map(formatRef).join(', ')}]` : '';
    const yieldInfo = lastYieldReason ? `paused (${lastYieldReason})` : '';
    const replyInfo = minion.note ? `last reply: ${clip(minion.note, 160)}` : 'no reply yet';
    // Never leak another member's raw upstream/HTTP error across unrelated notices.
    const detail = suspended ? 'paused (needs attention)' : waitingInfo || (yieldInfo ? `${yieldInfo}; ${replyInfo}` : replyInfo);
    return `- ${clip(minion.name, 40)} (${minion.status}${pendingCount ? `, ${pendingCount} queued` : ''}); ${detail}`;
  });
  if (members.length > 20) lines.push(`- ... ${members.length - 20} more (members)`);
  return `\nMembers:\n${lines.join('\n')}`;
}
