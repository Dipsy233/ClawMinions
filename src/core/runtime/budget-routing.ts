import { ACTIVE_WAIT_STATUSES, USER_CONTACT_ID } from './actor.js';
import type { RuntimeContext } from './context.js';
import { delivererBudgetNotice, workerBudgetNotice } from './notices.js';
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
    if (rt.phase === 'running') {
      const remaining = maxTokens > 0 ? maxTokens - used : 0;
      const critical = maxTokens > 0 && rt.lastRequestTokens > 0 && remaining <= Math.ceil(rt.lastRequestTokens * 1.5);
      const rootActor = rt.actors.get(rt.root);
      // If root stepped back (idle) after delegating user-contact delivery to active/waiting owner(s),
      // warn those delivery owners directly instead of waking root out of standby.
      const delegatedDeliverers = [...rt.actors.values()].filter(actor =>
        actor.minion.id !== rt.root
        && actor.minion.status !== 'retired'
        && !actor.suspended
        && ACTIVE_WAIT_STATUSES.has(actor.minion.status)
        && (
          (rt.mail.connected(actor.minion.id, USER_CONTACT_ID) && actor.minion.capabilities.some(g => rt.registry.resolveName(g.name) === 'send'))
          || actor.minion.capabilities.some(g => g.name === 'org.complete')
        ),
      );
      const deliveryTargets = (delegatedDeliverers.length > 0 && rootActor?.minion.status === 'idle')
        ? delegatedDeliverers
        : (rootActor && rootActor.minion.status !== 'retired' ? [rootActor] : []);
      const deliveryIds = new Set(deliveryTargets.map(actor => actor.minion.id));
      const notice = delivererBudgetNotice({ used, warnTokens, maxTokens, remaining, lastRequestTokens: rt.lastRequestTokens, critical });
      for (const deliverer of deliveryTargets) {
        // If the deliverer is currently awaiting active peers, queue the notice without waking it prematurely;
        // active workers below are alerted immediately and the deliverer will see this notice the moment they settle.
        const keepWait = Boolean(deliverer.waitingFor && deliverer.waitingFor.size > 0);
        rt.enqueue('system', deliverer.minion.id, notice, keepWait ? { keepWait: true } : undefined);
      }
      // Also alert active non-delivery workers so they stop extra polish loops and report back before the shared budget runs out.
      for (const actor of rt.actors.values()) {
        if (!deliveryIds.has(actor.minion.id) && actor.minion.status === 'running') {
          const isAwaited = [...rt.actors.values()].some(other =>
            other.minion.id !== actor.minion.id && other.minion.status !== 'retired' && other.waitingFor?.has(actor.minion.id),
          );
          const hasSend = actor.minion.capabilities.some(g => rt.registry.resolveName(g.name) === 'send');
          const action = isAwaited || !hasSend
            ? 'reply concisely without tool calls to finish this wake'
            : 'report your result via send with yield:true';
          const workerNotice = workerBudgetNotice({ used, warnTokens, maxTokens, remaining, action });
          rt.enqueue('system', actor.minion.id, workerNotice, { transientNotice: true });
        }
      }
    }
  }
}
