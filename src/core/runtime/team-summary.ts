import { USER_CONTACT_ID, clip, isOrgCap, type Actor } from './actor.js';

export interface TeamSummaryView {
  actor: Actor;
  actors: Map<string, Actor>;
  root: string;
  connected(leftId: string, rightId: string): boolean;
  resolveName(name: string): string;
  filesOf(minionId: string): string[];
}

const handle = ({ minion }: Actor) => minion.name.length > 30 ? minion.id : minion.name;

/** Compact live roster injected into per-step status (coordinators see team; workers see connected neighbors). */
export function buildTeamSummary(view: TeamSummaryView, contactsOnly = false): string | undefined {
  const { actor, actors, root, connected, resolveName, filesOf } = view;
  const id = actor.minion.id;
  const caps = actor.minion.capabilities.map(g => resolveName(g.name));
  if (!caps.some(name => isOrgCap(name))) return undefined;
  const canSend = caps.includes('send');
  const canCoordinate = caps.some(name =>
    name === 'hire' || name === 'configure' || name === 'retire' || name === 'wait',
  );
  const allPeers = [...actors.values()].filter(other => other.minion.id !== id && other.minion.status !== 'retired');
  if (contactsOnly) {
    if (!canSend) return undefined;
    const contacts = allPeers.filter(other => connected(id, other.minion.id));
    if (!contacts.length || (contacts.length === 1 && contacts[0]!.minion.id === actor.minion.parentId)) return undefined;
    return contacts.map(handle).join(', ');
  }
  const peers = canCoordinate
    ? allPeers
    : allPeers.filter(other => connected(id, other.minion.id) || other.waitingFor?.has(id));
  if (!peers.length) return undefined;
  // Keep local dependencies visible even when a later team joins a large run.
  const ordered = peers.length <= 12 ? peers : [
    ...peers.filter(p => p.waitingFor?.has(id)),
    ...peers.filter(p => !p.waitingFor?.has(id) && connected(id, p.minion.id)),
    ...peers.filter(p => !p.waitingFor?.has(id) && !connected(id, p.minion.id)),
  ];
  const items = ordered.slice(0, 12).map(other => {
    const { minion } = other;
    const parts: string[] = [minion.status];
    if (other.waitingFor?.size) {
      const waitNames = [...other.waitingFor]
        .slice(0, 3)
        .map(wid => clip(actors.get(wid)?.minion.name ?? wid, 20));
      parts.push(`waiting:${waitNames.join('+')}${other.waitingFor.size > 3 ? `+${other.waitingFor.size - 3}` : ''}`);
    }
    if (minion.id !== root && connected(minion.id, USER_CONTACT_ID)) {
      parts.push('user-contact');
    }
    if (connected(id, minion.id)) {
      parts.push(minion.capabilities.some(g => resolveName(g.name) === 'send') ? 'contact' : 'contact:no-send');
    } else if (canSend) parts.push('not connected');
    if (minion.writablePaths?.length) {
      parts.push(`scope: ${minion.writablePaths.slice(0, 2).join(', ')}${minion.writablePaths.length > 2 ? ` +${minion.writablePaths.length - 2}` : ''}`);
    }
    if (canCoordinate) {
      const files = filesOf(minion.id);
      if (files.length) parts.push(`files: ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` +${files.length - 3}` : ''}`);
    }
    return `${handle(other)} (${parts.join(', ')})`;
  });
  if (ordered.length > 12) {
    const overflow = ordered.slice(12);
    const extra = canSend ? overflow.filter(p => connected(id, p.minion.id)) : [];
    if (extra.length) items.push(`other contacts: ${extra.map(handle).join(', ')}`);
    if (overflow.length > extra.length) items.push(`+${overflow.length - extra.length} more`);
  }
  return items.join(', ');
}

export function formatAwaitedBy(actors: Map<string, Actor>, actorId: string): string[] | undefined {
  const waiters = [...actors.values()]
    .filter(other => other.minion.id !== actorId && other.minion.status !== 'retired' && other.waitingFor?.has(actorId))
    .map(handle);
  return waiters.length ? waiters : undefined;
}
