/**
 * Pure run-topology tree, wait-chain DAG cycle detector, and authority projections.
 * Zero DOM / terminal / runtime dependencies so TUI, Desktop, and Mobile share one truth.
 */
import { isMemberCostKnown, type Member, type RunView } from './view-model.js';

export interface TreeNode {
  m: Member;
  children: TreeNode[];
}

export type TreeFilter = 'all' | 'active' | 'attention' | 'retired';

export function buildForest(v: RunView): TreeNode[] {
  const nodes = new Map<string, TreeNode>();
  for (const id of v.order) {
    const m = v.members[id];
    if (m) nodes.set(id, { m, children: [] });
  }
  const roots: TreeNode[] = [];
  for (const n of nodes.values()) {
    const p = n.m.parentId ? nodes.get(n.m.parentId) : undefined;
    if (p) p.children.push(n);
    else roots.push(n);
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
  hasCycle: boolean;
}

export function traceWaitChain(v: RunView, memberId: string): WaitChainInfo {
  const chain: string[] = [];
  const visited = new Set<string>([memberId]);
  let hasCycle = false;

  const dfs = (curId: string) => {
    const m = v.members[curId];
    if (!m?.waitState?.waitingFor.length) return;
    for (const targetId of m.waitState.waitingFor) {
      if (!chain.includes(targetId)) chain.push(targetId);
      if (visited.has(targetId)) {
        hasCycle = true;
        continue;
      }
      visited.add(targetId);
      dfs(targetId);
    }
  };

  dfs(memberId);
  return { chain, hasCycle };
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
    if (g.name === 'spawn' || g.name === 'spawn_team' || g.name === 'org.spawn' || g.name === 'org.spawn_team') {
      canDelegate = true;
      if (g.delegable) delegableSpawn = true;
    }
    if (g.name === 'org.complete') canDeliver = true;
    if (g.name === 'org.ask_user') canAskUser = true;
  }
  if (m.contacts.includes('user') && m.capabilities.some((g) => !g.deferred && (g.name === 'send' || g.name === 'org.send'))) {
    canDeliver = true;
    canAskUser = true;
  }

  return { canDelegate, delegableSpawn, canDeliver, canAskUser, deferredCount };
}
