import type { WaitMode } from '../types/index.js';

export type WaitGraph = Map<string, { deps: string[]; mode?: WaitMode }>;

/** Propagate reachable exits once per edge. An any-wait needs one exit; all needs every exit. */
export function blockedWaiters(waits: WaitGraph): Set<string> {
  const dependents = new Map<string, string[]>();
  const remaining = new Map<string, number>();
  const ready: string[] = [];
  for (const [id, { deps, mode }] of waits) {
    let needed = mode === 'any' ? 1 : deps.length;
    for (const dep of deps) {
      if (!waits.has(dep)) {
        needed--;
        continue;
      }
      const peers = dependents.get(dep);
      if (peers) peers.push(id);
      else dependents.set(dep, [id]);
    }
    if (needed > 0) remaining.set(id, needed);
    else ready.push(id);
  }
  for (const id of ready) {
    for (const peer of dependents.get(id) ?? []) {
      const needed = remaining.get(peer);
      if (needed === undefined) continue;
      if (needed > 1) remaining.set(peer, needed - 1);
      else {
        remaining.delete(peer);
        ready.push(peer);
      }
    }
  }
  return new Set(remaining.keys());
}

export function assertResolvable(waits: WaitGraph): void {
  const blocked = blockedWaiters(waits);
  if (blocked.size) throw new Error(`Cyclic waitFor relationship involving "${blocked.keys().next().value}"`);
}
