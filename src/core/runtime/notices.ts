import { clip, type Actor } from './actor.js';

export function budgetNotice({ used, warnTokens, maxTokens }: { used: number; warnTokens: number; maxTokens: number }): string {
  return maxTokens > 0
    ? `Token budget notice: ${used} of ${maxTokens} team tokens used (${maxTokens - used} left). At the limit no new model requests start.`
    : `Token budget notice: ${used} team tokens used (soft warning threshold ${warnTokens}; no hard token cap).`;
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
}): string | undefined {
  const { tokenWarned, used, warnTokens, maxTokens, stepEst } = options;
  if (!tokenWarned) return undefined;
  if (maxTokens <= 0) {
    return `Budget notice: ${used} tokens used (crossed soft warning threshold ${warnTokens}; no hard token cap).`;
  }
  const remaining = Math.max(0, maxTokens - used);
  const isFinalCall = stepEst > 0 && remaining <= Math.ceil(stepEst * 1.5);
  return `Budget critical: ${used}/${maxTokens} tokens used (${remaining} left).${isFinalCall ? ' This may be the last request.' : ''}`;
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
    // Describe scheduling state only; neither private prose nor upstream errors belong in the roster.
    const detail = suspended ? 'paused (needs attention)' : waitingInfo || yieldInfo;
    return `- ${clip(minion.name, 40)} (${minion.status}${pendingCount ? `, ${pendingCount} queued` : ''})${detail ? `; ${detail}` : ''}`;
  });
  if (members.length > 20) lines.push(`- ... ${members.length - 20} more (members)`);
  return `\nMembers:\n${lines.join('\n')}`;
}
