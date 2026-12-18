import { USER_CONTACT_ID, clip, isOrgCap, type Actor } from './actor.js';

export interface TeamSummaryView {
  actor: Actor;
  actors: Map<string, Actor>;
  root: string;
  pending(minionId: string): number;
  connected(leftId: string, rightId: string): boolean;
  resolveName(name: string): string;
  filesOf(minionId: string): string[];
}

/** Compact live roster injected into per-step status (coordinators see team; workers see connected neighbors). */
export function buildTeamSummary(view: TeamSummaryView): string | undefined {
  const { actor, actors, root, connected, resolveName, filesOf } = view;
  const id = actor.minion.id;
  const caps = actor.minion.capabilities.map(g => resolveName(g.name));
  if (!caps.some(name => isOrgCap(name))) return undefined;
  const canCoordinate = caps.some(name =>
    name === 'spawn' || name === 'spawn_team' || name === 'configure' || name === 'retire' || name === 'wait',
  );
  const allPeers = [...actors.values()].filter(other => other.minion.id !== id && other.minion.status !== 'retired');
  const peers = canCoordinate
    ? allPeers
    : allPeers.filter(other => connected(id, other.minion.id) || other.waitingFor?.has(id));
  if (!peers.length) return undefined;
  // Keep local dependencies visible even when a later team joins a large run.
  const visible = peers.length <= 12 ? peers : [
    ...peers.filter(p => p.waitingFor?.has(id)),
    ...peers.filter(p => !p.waitingFor?.has(id) && connected(id, p.minion.id)),
    ...peers.filter(p => !p.waitingFor?.has(id) && !connected(id, p.minion.id)),
  ].slice(0, 12);
  const items = visible.map(other => {
    const { minion } = other;
    const parts: string[] = [minion.status];
    if (other.waitingFor?.size) {
      const waitNames = [...other.waitingFor]
        .slice(0, 3)
        .map(wid => clip(actors.get(wid)?.minion.name ?? wid, 20));
      parts.push(`waiting:${waitNames.join('+')}${other.waitingFor.size > 3 ? `+${other.waitingFor.size - 3}` : ''}`);
    }
    if (minion.id !== root && (connected(minion.id, USER_CONTACT_ID) || minion.capabilities.some(g => g.name === 'org.complete'))) {
      parts.push('user-contact');
    }
    if (connected(id, minion.id)) {
      parts.push(minion.capabilities.some(g => resolveName(g.name) === 'send') ? 'contact' : 'contact:no-send');
    }
    if (minion.writablePaths?.length) {
      parts.push(`scope: ${minion.writablePaths.slice(0, 2).join(', ')}${minion.writablePaths.length > 2 ? ` +${minion.writablePaths.length - 2}` : ''}`);
    }
    if (canCoordinate) {
      const files = filesOf(minion.id);
      if (files.length) parts.push(`files: ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` +${files.length - 3}` : ''}`);
    }
    return `${clip(minion.name, 30)} (${parts.join(', ')})`;
  });
  if (peers.length > 12) items.push(`+${peers.length - 12} more`);
  return items.join(', ');
}

export function formatAwaitedBy(actors: Map<string, Actor>, actorId: string): string[] | undefined {
  const waiters = [...actors.values()]
    .filter(other => other.minion.id !== actorId && other.minion.status !== 'retired' && other.waitingFor?.has(actorId))
    .map(({ minion }) => clip(minion.name, 30));
  return waiters.length ? waiters : undefined;
}
