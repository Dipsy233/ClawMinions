import type { AcceptanceGate, ChatMessage, RunnerContext } from '../../core/types/index.js';
import { asciiCompare } from './wire.js';

export function isCoordinationView(minion: RunnerContext['minion']): boolean {
  return !minion.parentId && minion.metadata?.toolView === 'coordination';
}

export function formatAcceptanceGate(gate?: Readonly<AcceptanceGate>): string | undefined {
  if (!gate) return undefined;
  const parts: string[] = [];
  if (gate.requiredFiles?.length) parts.push(`requiredFiles=[${gate.requiredFiles.join(', ')}]`);
  if (gate.protectedPaths?.length) parts.push(`protectedPaths=[${gate.protectedPaths.join(', ')}]`);
  if (gate.forbiddenPatterns?.length) parts.push(`forbiddenPatterns=[${gate.forbiddenPatterns.join(', ')}]`);
  if (gate.command) parts.push(`command="${gate.command}"`);
  return parts.length ? `Acceptance gate (run and verify before finishing): ${parts.join('; ')}.` : undefined;
}

/**
 * Assemble a capability-gated, domain-agnostic system prompt for any minion at any depth.
 * Keeps messages[0] completely stable across steps (no per-step status churn) so provider KV prefix caches stay warm
 * across the entire conversation history; volatile step status is attached at the wire tail via buildStepContext().
 */
export function buildSystemPrompt(
  context: Pick<RunnerContext, 'minion' | 'managerName' | 'workspace' | 'capabilities' | 'availableModels' | 'modelHints' | 'deferredBundles' | 'delegableBundles' | 'availableSkills' | 'acceptanceGate' | 'agentsInstructions'>,
): string {
  const capNames = new Set(context.capabilities.map(c => c.name));
  const leader = isCoordinationView(context.minion);
  const has = (name: string): boolean => capNames.has(name);
  const canDelegate = has('spawn') || has('spawn_team') || has('configure');
  const builtinSleep = context.capabilities.some(c => c.builtinSleep);
  const builtinSend = context.capabilities.some(c => c.builtinSend);
  const grants = new Set(context.minion.capabilities.filter(g => g.delegable).map(g => g.name));
  const canGrant = (name: string) => canDelegate && grants.has(name);
  const hasSend = has('send');
  const hasUserContact = Boolean(context.minion.contacts?.includes('user'));
  const hasWorkspace = has('read') || has('write') || has('edit') || has('ls') || has('search') || has('shell')
    || [...capNames].some(name => name.startsWith('workspace.'));

  const managerHandle = context.managerName?.trim() || context.minion.parentId;
  const actorLine = managerHandle
    ? `Current actor: ${context.minion.name} | Manager: ${managerHandle}`
    : `Current actor: ${context.minion.name}`;
  const scopeLine = context.minion.writablePaths?.length
    ? `\nAssigned writable scope: ${context.minion.writablePaths.join(', ')}`
    : '';

  const protocol: string[] = [
    'Ordinary assistant text is private to your history. Batch independent tool calls. Never poll.',
  ];

  if (canDelegate) {
    const mechanisms: string[] = [];
    if (has('spawn_team')) {
      const linkHint = builtinSend ? '' : '; links alone do not grant send';
      mechanisms.push(`spawn_team creates linked peers. sharedCapabilities grants common tools once${linkHint}. waitFor waits for normal sleep completion events at 0 tokens; manager transfers parentId, configure/retire authority, and failure routing to a peer.`);
    }
    if (has('spawn')) mechanisms.push('spawn creates one member.');
    if (has('configure')) mechanisms.push('configure adjusts existing members.');
    if (has('spawn') || has('spawn_team')) mechanisms.push('seedFiles preloads workspace slices into the first message instead of a separate read turn.');
    if (builtinSleep && builtinSend) mechanisms.push('Every member already has sleep and send. Omit them from grants.');
    else if (builtinSleep || builtinSend) mechanisms.push(`Every member already has ${builtinSleep ? 'sleep' : 'send'}. Omit it from grants.`);
    const shareVia = [has('spawn') || has('spawn_team') ? 'contacts: ["user"]' : '', has('connect') ? 'connect' : ''].filter(Boolean);
    const userShareHint = hasUserContact && canGrant('send') && shareVia.length
      ? ` You can share "user" via ${shareVia.join(' or ')}${builtinSend ? '' : ', with send for direct messaging'}.` : '';
    const stepBackHint = (has('spawn') || has('spawn_team')) ? ' stepBack:true steps out after launch without signaling normal wake completion.' : '';
    protocol.push(`Delegation: ${mechanisms.join(' ')} Only grants you hold with delegable:true can be passed on.${userShareHint}${stepBackHint}`);
  }
  if (has('wait')) {
    protocol.push('Use wait (all/any) to wait for peers’ explicit normal sleep completion events; ordinary messages and assistant text do not settle a wait.');
  }
  if (hasSend) {
    protocol.push('Only send delivers a message. Choose the recipient explicitly. Send as needed and always honor agreed replies.');
    if (context.minion.parentId) protocol.push('Raise blockers or failures that need attention. Skip routine reports to your manager unless requested.');
    protocol.push('A plain send leaves this wake open for more work.');
  }
  if (has('sleep')) {
    protocol.push(hasSend
      ? 'When done, prefer a final send({ to, content, sleep:true }) to end this wake after successful delivery, or call sleep() if no message is due.'
      : 'Use sleep() to end this wake until new mail arrives.');
  }

  if (hasWorkspace) {
    const shellHint = has('shell')
      ? ' Use shell for execution and verification; its working directory is the workspace. Filter verbose output at the source.'
      : '';
    protocol.push(
      `Workspace: Use relative paths inside the shared workspace (never "../"), and reference file paths/line ranges when messaging peers instead of pasting large contents.${shellHint}`,
    );
  }

  if (hasUserContact && hasSend) {
    protocol.push('User contact: send({ to: "user", content }) delivers directly to the user.');
  }

  if (has('snapshot')) {
    protocol.push('Snapshots: snapshot captures workspace state.');
  }
  if (has('restore')) {
    protocol.push('restore rolls back workspace files and resets target history with a concise lesson (external/network side effects are not undone).');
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
      .filter(g => g.delegable && !(builtinSleep && g.name === 'sleep') && !(builtinSend && g.name === 'send') && (leader || g.deferred !== true))
      .map(g => g.name)
      .sort(asciiCompare);
    if (delegable.length) meta.push(`Delegable capabilities: ${delegable.join(', ')}`);
    if (leader && context.delegableBundles?.length) {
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
    const actions: string[] = [];
    if (has('activate_tools')) actions.push('call activate_tools to load when needed');
    if (context.deferredBundles.some(b => b.tools.every(canGrant))) {
      actions.push('delegate "bundle:<name>" only if all tools in the bundle are delegable');
    }
    sections.push(`Deferred capability bundles${actions.length ? ` (${actions.join('; ')})` : ''}: ${list}`);
  }

  if (context.availableSkills?.length && (has('skill') || (leader && canGrant('skill')))) {
    const list = context.availableSkills.map(s => `${s.name} (${s.description})`).join('; ');
    const action = !has('skill') ? 'delegate skill to members'
      : canGrant('skill') ? 'call skill(name) to read full instructions, or delegate skill to members'
        : 'call skill(name) to read full instructions when relevant';
    sections.push(`Available skills (${action}): ${list}`);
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
  context: Pick<RunnerContext, 'capabilities' | 'teamSummary' | 'capacityStatus' | 'budgetStatus' | 'workspaceOverview'> & { gateUpdate?: string },
): string | undefined {
  const dynamic: string[] = [];
  if (context.workspaceOverview?.trim()) dynamic.push(context.workspaceOverview.trim());
  if (context.gateUpdate) dynamic.push(context.gateUpdate);
  const team = context.teamSummary?.();
  if (team) dynamic.push(`Live teammates: ${team}`);
  const capacity = context.capacityStatus?.();
  if (capacity) dynamic.push(capacity);
  const budget = context.budgetStatus?.();
  if (budget) dynamic.push(budget);
  return dynamic.length ? dynamic.join('\n') : undefined;
}

/** Attach ephemeral step status to the tail message on the wire so all preceding messages keep an identical KV prefix. */
export function attachStepContext(messages: ChatMessage[], stepContext?: string): ChatMessage[] {
  // An assistant tail would be interpreted as prefill by some providers. Keep this boundary wire-only.
  if (messages.at(-1)?.role === 'assistant') {
    return [...messages, { role: 'user', content: `[Runtime status]\n${stepContext ?? 'Current wake is still active.'}` }];
  }
  if (!stepContext || messages.length === 0) return messages;
  const last = messages[messages.length - 1]!;
  if (last.role !== 'user' && last.role !== 'tool') return messages;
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

