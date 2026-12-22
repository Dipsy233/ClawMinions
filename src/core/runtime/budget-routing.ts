import { ACTIVE_WAIT_STATUSES } from './actor.js';
import type { RuntimeContext } from './context.js';
import { budgetNotice } from './notices.js';
import type { Usage } from '../types/index.js';

/** Emit budget.tokens, mark exhaustion, and route soft warning notices once warnTokens is crossed. */
export function evaluateTokenBudget(rt: RuntimeContext, usage: Usage): void {
  const used = rt.budgetTokens();
  const { maxTokens, warnTokens } = rt.limits;
  const newlyExhausted = maxTokens > 0 && !rt.tokensExhausted && used >= maxTokens;
  if (newlyExhausted) rt.tokensExhausted = true;
  rt.emit({
    type: 'budget.tokens',
    data: {
      used,
      warnTokens,
      maxTokens,
      rawTotalTokens: usage.totalTokens,
      exhausted: rt.tokensExhausted,
    },
  });
  if (warnTokens > 0 && !rt.tokenWarned && used >= warnTokens) {
    rt.tokenWarned = true;
    rt.emit({ type: 'budget.warning', data: { used, warnTokens, maxTokens } });
    if (rt.phase !== 'running' || rt.tokensExhausted) return;
    const notice = budgetNotice({ used, warnTokens, maxTokens });
    // This is scheduling information, not work: never wake idle or retry paused members.
    for (const actor of rt.actors.values()) {
      if (actor.suspended || !ACTIVE_WAIT_STATUSES.has(actor.minion.status)) continue;
      if (actor.wakeYield === 'stepped_back' || actor.sleepRequested) continue;
      rt.enqueue('system', actor.minion.id, notice, { transientNotice: true });
    }
  }
}
