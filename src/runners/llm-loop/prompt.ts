import type { AcceptanceGate, ChatMessage, RunnerContext } from '../../core/types/index.js';
import { asciiCompare } from './wire.js';

export function formatAcceptanceGate(gate?: Readonly<AcceptanceGate>): string | undefined {
  if (!gate) return undefined;
  const parts: string[] = [];
  if (gate.requiredFiles?.length) parts.push(`requiredFiles=[${gate.requiredFiles.join(', ')}]`);
  if (gate.protectedPaths?.length) parts.push(`protectedPaths=[${gate.protectedPaths.join(', ')}]`);
  if (gate.forbiddenPatterns?.length) parts.push(`forbiddenPatterns=[${gate.forbiddenPatterns.join(', ')}]`);
  if (gate.command) parts.push(`command="${gate.command}"`);
  return parts.length ? `Acceptance gate: ${parts.join('; ')}.` : undefined;
}

/**
 * Assemble a capability-gated, domain-agnostic system prompt for any minion at any depth.
 * Keeps messages[0] completely stable across steps (no per-step status churn) so provider KV prefix caches stay warm
 * across the entire conversation history; volatile step status is attached at the wire tail via buildStepContext().
 */
export function buildSystemPrompt(
  context: Pick<RunnerContext, 'minion' | 'managerName' | 'managerIsContact' | 'workspace' | 'capabilities' | 'availableModels' | 'modelHints' | 'deferredBundles' | 'delegableBundles' | 'availableSkills' | 'acceptanceGate' | 'agentsInstructions'>,
): string {
  const capNames = new Set(context.capabilities.map(c => c.name));
  const has = (name: string): boolean => capNames.has(name);
  const canDelegate = has('hire') || has('configure');
  const builtinSleep = context.capabilities.some(c => c.builtinSleep);
  const builtinSend = context.capabilities.some(c => c.builtinSend);

  const managerHandle = context.managerName?.trim() || context.minion.parentId;
  const actorLine = managerHandle
    ? `Current actor: ${context.minion.name} | Manager: ${managerHandle}${context.managerIsContact === false ? ' (not connected)' : ''}`
    : `Current actor: ${context.minion.name}`;
  const scopeLine = context.minion.writablePaths?.length
    ? `\nAssigned writable scope: ${context.minion.writablePaths.join(', ')}`
    : '';

  const protocol = [has('send')
    ? 'Only send delivers a message. Other text stays in your own history.'
    : 'Your text stays in your own history.'];
  if (has('sleep')) protocol.push('sleep ends your current wake. New mail wakes you again.');
  protocol.push('All members share the workspace. Use relative paths.');
  if (has('hire')) {
    const defaults = [builtinSend && 'send', builtinSleep && 'sleep'].filter(Boolean).join(' and ');
    const builtins = defaults ? `Every member has ${defaults}. ` : '';
    protocol.push(`${builtins}You can grant only capabilities you hold as delegable.`);
  }

  // Order shared sections FIRST (protocol -> workspace -> shared catalogs -> Team brief) and per-member
  // identity/instructions LAST so co-workers sharing a model & capability set hit each other's Step-1 KV prefix cache.
  const sections: string[] = [
    protocol.join('\n'),
    `Workspace: ${context.workspace}`,
  ];

  if (canDelegate) {
    const meta: string[] = [];
    const delegable = context.minion.capabilities
      .filter(g => g.delegable && !(builtinSleep && g.name === 'sleep') && !(builtinSend && g.name === 'send') && g.deferred !== true)
      .map(g => g.name)
      .sort(asciiCompare);
    if (delegable.length) meta.push(`Delegable capabilities: ${delegable.join(', ')}`);
    if (context.delegableBundles?.length) {
      meta.push(`Delegable bundles: ${context.delegableBundles.map(name => 'bundle:' + name).join(', ')}`);
    }
    if (context.availableModels?.length) {
      const aliases = context.availableModels.map(alias => {
        const hint = context.modelHints?.[alias]?.trim();
        return hint ? `${alias} (${hint})` : alias;
      });
      meta.push(`Available model aliases: ${aliases.join(', ')}`);
    }
    if (meta.length) sections.push(meta.join('\n'));
  }

  if (context.deferredBundles?.length) {
    const list = context.deferredBundles.map(b => `${b.bundle} (${b.count} tools)`).join(', ');
    sections.push(`Deferred capability bundles: ${list}`);
  }

  if (context.availableSkills?.length && has('skill')) {
    const list = context.availableSkills.map(s => `${s.name} (${s.description})`).join('; ');
    sections.push(`Available skills: ${list}`);
  }

  const gate = formatAcceptanceGate(context.acceptanceGate);
  if (gate) sections.push(gate);

  if (context.agentsInstructions?.trim()) {
    sections.push(`Instructions (AGENTS.md):\n${context.agentsInstructions.trim()}`);
  }

  if (context.minion.brief?.trim()) {
    sections.push(`Team brief (shared mission & contracts):\n${context.minion.brief.trim()}`);
  }

  sections.push(`${actorLine}${scopeLine}\n\n${context.minion.instructions}`);

  return sections.join('\n\n');
}

/** Build ephemeral per-step status lines attached only at the wire tail (never mutating system or persisted history). */
export function buildStepContext(
  context: Pick<RunnerContext, 'capabilities' | 'userIsContact' | 'teamSummary' | 'capacityStatus' | 'budgetStatus' | 'workspaceOverview'> & { gateUpdate?: string; contacts?: string },
): string | undefined {
  const dynamic: string[] = [];
  if (context.workspaceOverview?.trim()) dynamic.push(context.workspaceOverview.trim());
  if (context.gateUpdate) dynamic.push(context.gateUpdate);
  const team = context.teamSummary?.();
  if (team) dynamic.push(`Live teammates: ${team}`);
  if (context.capabilities.some(c => c.name === 'send')) {
    const contacts = [context.userIsContact && 'user', !team && context.contacts].filter(Boolean);
    if (contacts.length) dynamic.push(`Contacts: ${contacts.join(', ')}`);
  }
  const capacity = context.capacityStatus?.();
  if (capacity) dynamic.push(capacity);
  const budget = context.budgetStatus?.();
  if (budget) dynamic.push(budget);
  return dynamic.length ? dynamic.join('\n') : undefined;
}

/** Attach ephemeral step status to the tail message on the wire so all preceding messages keep an identical KV prefix. */
export function attachStepContext(messages: ChatMessage[], stepContext?: string): ChatMessage[] {
  // An assistant tail would be interpreted as prefill by some providers. Keep this boundary wire-only.
  const last = messages.at(-1);
  if (!last || (last.role !== 'user' && last.role !== 'tool')) {
    if (!stepContext && last?.role !== 'assistant') return messages;
    return [...messages, { role: 'user', content: `[Runtime status]\n${stepContext ?? 'Current wake is still active.'}` }];
  }
  if (!stepContext) return messages;
  const baseLength = last.bodyLength ?? (last.content ?? '').length;
  const prefix = (last.content ?? '').slice(0, baseLength);
  const suffix = `${prefix ? '\n\n' : ''}[Runtime status]\n${stepContext}`;
  let contentParts: ChatMessage['contentParts'];
  if (last.contentParts?.length) {
    const baseParts = last.contentParts.slice();
    const tailPart = baseParts[baseParts.length - 1];
    if (tailPart?.type === 'text' && /^(?:\n\n)?\[Runtime status\]\n/.test(tailPart.text)) {
      baseParts.pop();
    }
    const hasLeadingText = baseParts.some(p => p.type === 'text' && p.text.length > 0) || Boolean(prefix);
    contentParts = [...baseParts, { type: 'text' as const, text: `${hasLeadingText ? '\n\n' : ''}[Runtime status]\n${stepContext}` }];
  }
  return [...messages.slice(0, -1), { ...last, bodyLength: baseLength, content: prefix + suffix, ...(contentParts ? { contentParts } : {}) }];
}

