import type { AcceptanceGate, ChatMessage, RunnerContext } from '../../core/types/index.js';
import { asciiCompare } from './wire.js';

export function formatAcceptanceGate(gate?: Readonly<AcceptanceGate>): string | undefined {
  if (!gate) return undefined;
  const parts: string[] = [];
  if (gate.requiredFiles?.length) parts.push(`requiredFiles=[${gate.requiredFiles.join(', ')}]`);
  if (gate.protectedPaths?.length) parts.push(`protectedPaths=[${gate.protectedPaths.join(', ')}]`);
  if (gate.forbiddenPatterns?.length) parts.push(`forbiddenPatterns=[${gate.forbiddenPatterns.join(', ')}]`);
  if (gate.command) parts.push(`command="${gate.command}"`);
  return parts.length ? `Acceptance gate (run and verify before final delivery): ${parts.join('; ')}.` : undefined;
}

/**
 * Assemble a capability-gated, domain-agnostic system prompt for any minion at any depth.
 * Keeps messages[0] completely stable across steps (no per-step status churn) so provider KV prefix caches stay warm
 * across the entire conversation history; volatile step status is attached at the wire tail via buildStepContext().
 */
export function buildSystemPrompt(
  context: Pick<RunnerContext, 'minion' | 'managerName' | 'workspace' | 'capabilities' | 'availableModels' | 'modelHints' | 'deferredBundles' | 'availableSkills' | 'acceptanceGate' | 'agentsInstructions'>,
): string {
  const capNames = new Set(context.capabilities.map(c => c.name));
  const has = (name: string): boolean => capNames.has(name);
  const canDelegate = has('spawn') || has('spawn_team') || has('configure');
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
    'Runtime: Replying without tool calls ends this wake and sleeps at 0 tokens until a message wakes you—never poll. Batch independent tool calls in one reply.',
  ];

  if (canDelegate) {
    const mechanisms: string[] = [];
    if (has('spawn_team')) {
      mechanisms.push('spawn_team creates linked peers. sharedCapabilities grants common tools once; links alone do not grant send. waitFor collects final replies at 0 tokens; manager transfers parentId, configure/retire authority, and failure routing to a peer.');
    }
    if (has('spawn')) mechanisms.push('spawn creates one member.');
    if (has('configure')) mechanisms.push('configure adjusts existing members.');
    if (has('spawn') || has('spawn_team')) mechanisms.push('seedFiles preloads workspace slices into the first message instead of a separate read turn.');
    const userShareHint = hasUserContact ? ' Share "user" via contacts: ["user"] or connect so a member can message the user directly.' : '';
    const stepBackHint = (has('spawn') || has('spawn_team')) ? ' stepBack:true sleeps after launch.' : '';
    protocol.push(`Delegation: ${mechanisms.join(' ')} Grant only needed tools; delegable:true allows onward grants.${userShareHint}${stepBackHint}`);
  }
  if (has('wait')) {
    protocol.push('Use wait (all/any) for dependencies. It also returns unread final replies from idle members.');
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
    protocol.push('User contact: "user" is in your contacts. Use send({ to: "user", content }) to ask questions, share updates, or reply to the user (plain text replies are visible in the transcript but do not count as explicit delivery).');
  }
  if (hasSend) {
    protocol.push('Messaging: Coordinate with connected peers via send. When awaited (waitFor / wait), reply concisely without tool calls so your summary and touchedFiles settle waiters automatically.');
  } else {
    protocol.push('Completion: When your assignment is finished, reply concisely without tool calls so your summary flows downstream.');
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
      .filter(g => g.delegable && g.deferred !== true)
      .map(g => g.name)
      .sort(asciiCompare);
    if (delegable.length) meta.push(`Delegable capabilities: ${delegable.join(', ')}`);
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
    const action = has('activate_tools')
      ? canDelegate ? 'delegate "bundle:<name>" to members who need them (or with deferred:true + activate_tools), or call activate_tools for yourself' : 'call activate_tools to load when needed'
      : 'delegate with "bundle:<name>"';
    sections.push(`Deferred capability bundles (${action}): ${list}`);
  }

  if (context.availableSkills?.length && has('skill')) {
    const list = context.availableSkills.map(s => `${s.name} (${s.description})`).join('; ');
    const action = canDelegate
      ? 'call skill(name) to read full instructions, or delegate skill to specialists'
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
  context: Pick<RunnerContext, 'capabilities' | 'teamSummary' | 'awaitedBy' | 'capacityStatus' | 'budgetStatus' | 'workspaceOverview'> & { gateUpdate?: string },
  options: { step: number; maxSteps: number },
): string | undefined {
  const capNames = new Set(context.capabilities.map(c => c.name));
  const hasSend = capNames.has('send') || capNames.has('org.send');
  const dynamic: string[] = [];
  if (context.workspaceOverview?.trim()) dynamic.push(context.workspaceOverview.trim());
  if (context.gateUpdate) dynamic.push(context.gateUpdate);
  const team = context.teamSummary?.();
  if (team) dynamic.push(`Live teammates: ${team}`);
  const waiters = context.awaitedBy?.();
  if (waiters?.length) {
    dynamic.push(`Awaited by: ${waiters.join(', ')} (reply without tool calls when done—your summary and touchedFiles settle their wait automatically; do not call send just to report completion).`);
  }
  const capacity = context.capacityStatus?.();
  if (capacity) dynamic.push(capacity);
  const budget = context.budgetStatus?.();
  if (budget) dynamic.push(budget);
  if (options.maxSteps > 1 && options.step === options.maxSteps - 1) {
    dynamic.push(
      `Final step (${options.step + 1}/${options.maxSteps}) of this wake (step limit reached—summarize immediately): ${hasSend ? 'reply via send(yield:true) or without tool calls' : 'summarize and reply without tool calls to finish cleanly'}.`,
    );
  } else if (options.maxSteps > 2 && options.step === options.maxSteps - 2) {
    dynamic.push(
      `Step limit low (${options.step + 1}/${options.maxSteps}, 2 steps remaining in this wake): wrap up and summarize now${hasSend ? ' (send your reply via send(yield:true) or reply without tool calls)' : ' (reply concisely without tool calls)'}.`,
    );
  }
  return dynamic.length ? dynamic.join('\n') : undefined;
}

/** Attach ephemeral step status to the tail message on the wire so all preceding messages keep an identical KV prefix. */
export function attachStepContext(messages: ChatMessage[], stepContext?: string): ChatMessage[] {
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

