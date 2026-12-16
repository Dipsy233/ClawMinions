import { isMemberCostKnown, type Member, type RunView } from '../../shared/view/view-model.js';
import type { GlyphSet } from '../skin/types.js';

export interface TreeNode {
  m: Member;
  children: TreeNode[];
}

export type TreeFilter = 'all' | 'active' | 'attention' | 'retired';

export interface FlatTreeRow {
  node: TreeNode;
  depth: number;
  prefix: string;
}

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
  return isMemberCostKnown(v, n.m) && n.children.every(c => subtreeCostKnown(v, c));
}

function matchesFilter(n: TreeNode, filter: TreeFilter, askingId?: string): boolean {
  if (filter === 'all') return true;
  const selfMatch = (() => {
    const st = n.m.status;
    if (filter === 'active') return st === 'running' || st === 'queued' || st === 'waiting' || st === 'retry';
    if (filter === 'attention') return st === 'failed' || st === 'retry' || n.m.id === askingId || n.m.denials > 0 || n.m.conflicts > 0;
    if (filter === 'retired') return st === 'retired';
    return true;
  })();
  return selfMatch || n.children.some(c => matchesFilter(c, filter, askingId));
}

export function flattenForest(
  roots: TreeNode[],
  collapsed: ReadonlySet<string>,
  glyphs: GlyphSet,
  filter: TreeFilter = 'all',
  askingId?: string,
): FlatTreeRow[] {
  const out: FlatTreeRow[] = [];
  const walk = (n: TreeNode, depth: number, prefix: string, last: boolean) => {
    const visibleKids = n.children.filter(c => matchesFilter(c, filter, askingId));
    out.push({
      node: n,
      depth,
      prefix: depth ? prefix + (last ? glyphs.elbow : glyphs.tee) : '',
    });
    if (collapsed.has(n.m.id)) return;
    const next = depth ? prefix + (last ? glyphs.blank : glyphs.pipe) : '';
    visibleKids.forEach((c, i) => walk(c, depth + 1, next, i === visibleKids.length - 1));
  };
  const visibleRoots = roots.filter(r => matchesFilter(r, filter, askingId));
  visibleRoots.forEach((r, i) => walk(r, 0, '', i === visibleRoots.length - 1));
  return out;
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
  if (m.contacts.includes('user') && m.capabilities.some(g => !g.deferred && (g.name === 'send' || g.name === 'org.send'))) {
    canDeliver = true;
    canAskUser = true;
  }

  return { canDelegate, delegableSpawn, canDeliver, canAskUser, deferredCount };
}
