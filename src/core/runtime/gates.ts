import type { AcceptanceGate, JsonObject } from '../types/index.js';
import type { Actor } from './actor.js';

/** Merge owner-scoped acceptance gates in root-first order, deduplicating patterns and joining commands. */
export function mergeAcceptanceGates(gatesByOwner: Map<string, AcceptanceGate>, root: string): AcceptanceGate | undefined {
  if (gatesByOwner.size === 0) return undefined;
  if (gatesByOwner.size === 1) {
    const only = gatesByOwner.values().next().value!;
    return structuredClone(only);
  }
  const requiredFiles: string[] = [];
  const forbiddenPatterns: string[] = [];
  const protectedPaths: string[] = [];
  const protectedDigests: Record<string, string> = {};
  const commands: string[] = [];
  const ordered = gatesByOwner.has(root)
    ? [gatesByOwner.get(root)!, ...[...gatesByOwner.entries()].filter(([k]) => k !== root).map(([, g]) => g)]
    : [...gatesByOwner.values()];
  for (const g of ordered) {
    for (const f of g.requiredFiles ?? []) if (!requiredFiles.includes(f)) requiredFiles.push(f);
    for (const p of g.forbiddenPatterns ?? []) if (!forbiddenPatterns.includes(p)) forbiddenPatterns.push(p);
    for (const p of g.protectedPaths ?? []) if (!protectedPaths.includes(p)) protectedPaths.push(p);
    for (const [rel, hash] of Object.entries(g.protectedDigests ?? {})) {
      if (!(rel in protectedDigests)) protectedDigests[rel] = hash;
    }
    if (g.command && !commands.includes(g.command)) commands.push(g.command);
  }
  return {
    ...(requiredFiles.length ? { requiredFiles } : {}),
    ...(forbiddenPatterns.length ? { forbiddenPatterns } : {}),
    ...(protectedPaths.length ? { protectedPaths } : {}),
    ...(Object.keys(protectedDigests).length ? { protectedDigests } : {}),
    ...(commands.length ? { command: commands.join(' && ') } : {}),
  };
}

/** Compact gate payload for `gate.updated` events. */
export function gateEventData(effective: AcceptanceGate | undefined): JsonObject {
  return effective
    ? {
        ...(effective.requiredFiles?.length ? { requiredFiles: effective.requiredFiles } : {}),
        ...(effective.forbiddenPatterns?.length ? { forbiddenPatterns: effective.forbiddenPatterns } : {}),
        ...(effective.protectedPaths?.length ? { protectedPaths: effective.protectedPaths } : {}),
        ...(effective.command ? { command: effective.command } : {}),
      }
    : { cleared: true };
}

export function canActorOwnGate(actorId: string, actor: Actor, root: string, hasUserContact = false): boolean {
  return actorId === root
    || (hasUserContact && actor.minion.capabilities.some(g => g.delegable && (g.name === 'send' || g.name === 'org.send')))
    || actor.minion.capabilities.some(g => g.name === 'org.complete' && g.delegable);
}
