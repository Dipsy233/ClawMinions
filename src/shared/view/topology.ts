/**
 * Pure run-topology tree, wait-chain DAG cycle detector, and authority projections.
 * Zero DOM / terminal / runtime dependencies so TUI, Desktop, and Mobile share one truth.
 */
import { isMemberCostKnown, type Member, type RunView } from './view-model.js';

export interface TreeNode<T = Member> {
  m: T;
  children: TreeNode<T>[];
}

export type TreeFilter = 'all' | 'active' | 'attention' | 'retired';

type TreeMember = { id: string; parentId?: string | null };

export function buildForest(v: RunView): TreeNode[];
export function buildForest<T extends TreeMember>(members: readonly T[]): TreeNode<T>[];
export function buildForest(source: RunView | readonly TreeMember[]): TreeNode<TreeMember>[] {
  const members = 'order' in source ? source.order.map(id => source.members[id]) : source;
  const nodes = new Map<string, TreeNode<TreeMember>>();
  for (const m of members) if (m) nodes.set(m.id, { m, children: [] });
  const roots: TreeNode<TreeMember>[] = [];
  const visited = new Set<TreeNode<TreeMember>>();
  const parentOf = (node: TreeNode<TreeMember>) => node.m.parentId ? nodes.get(node.m.parentId) : undefined;
  for (const node of nodes.values()) {
    const parent = parentOf(node);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  // Preserve every member even for cyclic or partial histories.
  for (const start of nodes.values()) {
    if (visited.has(start)) continue;
    const path = new Set<TreeNode<TreeMember>>();
    let node: TreeNode<TreeMember> | undefined = start;
    while (node && !visited.has(node)) {
      path.add(node);
      visited.add(node);
      node = parentOf(node);
    }
    if (node && path.has(node)) {
      const parent = parentOf(node)!;
      parent.children.splice(parent.children.indexOf(node), 1);
      roots.push(node);
    }
  }
  return roots;
}

export function subtreeTokens(n: TreeNode): number {
  return n.m.usage.total + n.children.reduce((s, c) => s + subtreeTokens(c), 0);
}

export function subtreeCost(n: TreeNode): number {
  return n.m.cost + n.children.reduce((s, c) => s + subtreeCost(c), 0);
}

export function subtreeCostKnown(v: RunView, n: TreeNode): boolean {
  return isMemberCostKnown(v, n.m) && n.children.every((c) => subtreeCostKnown(v, c));
}

export interface WaitChainInfo {
  chain: string[];
  /** A closed wait cycle remains after all possible exits have propagated. */
  hasCycle: boolean;
}

export function traceWaitChain(v: RunView, memberId: string): WaitChainInfo {
  // Keep the DFS order for display, but detect only closed waits. An any-wait
  // with a reachable exit can release the whole cycle, unlike an all-wait.
  const discovered = new Set<string>();
  const stack = [...(v.members[memberId]?.waitState?.waitingFor ?? [])].reverse();
  const dependents = new Map<string, string[]>();
  const needed = new Map<string, number>();
  const ready: string[] = [];
  while (stack.length) {
    const id = stack.pop()!;
    if (discovered.has(id)) continue;
    discovered.add(id);
    const wait = v.members[id]?.waitState;
    if (!wait?.waitingFor.length) {
      ready.push(id);
      continue;
    }
    needed.set(id, wait.mode === 'any' ? 1 : wait.waitingFor.length);
    for (let i = wait.waitingFor.length - 1; i >= 0; i--) {
      const target = wait.waitingFor[i]!;
      stack.push(target);
      const list = dependents.get(target);
      if (list) list.push(id);
      else dependents.set(target, [id]);
    }
  }
  for (const id of ready) {
    for (const waiter of dependents.get(id) ?? []) {
      const count = needed.get(waiter);
      if (!count) continue;
      if (count > 1) needed.set(waiter, count - 1);
      else {
        needed.delete(waiter);
        ready.push(waiter);
      }
    }
  }
  return { chain: [...discovered], hasCycle: needed.size > 0 };
}

export function memberAuthorityFlags(m: Member): {
  canDelegate: boolean;
  delegableSpawn: boolean;
  canDeliver: boolean;
  canAskUser: boolean;
  deferredCount: number;
} {
  let canDelegate = false;
  let delegableSpawn = false;
  let canDeliver = false;
  let canAskUser = false;
  let deferredCount = 0;

  for (const g of m.capabilities) {
    if (g.deferred) {
      deferredCount++;
      continue;
    }
    if (g.name === 'ask_user' || g.name === 'org.ask_user') canAskUser = true;
    if (g.name === 'spawn' || g.name === 'spawn_team' || g.name === 'org.spawn' || g.name === 'org.spawn_team') {
      canDelegate = true;
      if (g.delegable) delegableSpawn = true;
    }
  }
  if (m.contacts.includes('user') && m.capabilities.some((g) => !g.deferred && (g.name === 'send' || g.name === 'org.send'))) {
    canDeliver = true;
  }

  return { canDelegate, delegableSpawn, canDeliver, canAskUser, deferredCount };
}
