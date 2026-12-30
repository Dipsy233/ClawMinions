import type { RunView } from '../../presentation/view/index.js';
import type { TreeNode, TreeFilter } from '../../presentation/view/index.js';
import type { GlyphSet } from '../skin/types.js';

export {
  buildForest, subtreeTokens, subtreeCost, subtreeCostKnown, traceWaitChain, memberAuthorityFlags,
  type TreeNode, type TreeFilter, type WaitChainInfo,
} from '../../presentation/view/index.js';

export interface FlatTreeRow {
  node: TreeNode;
  depth: number;
  prefix: string;
}

function matchesFilter(n: TreeNode, filter: TreeFilter, askers: readonly string[]): boolean {
  if (filter === 'all') return true;
  const selfMatch = (() => {
    const st = n.m.status;
    if (filter === 'active') return st === 'running' || st === 'queued' || st === 'waiting' || st === 'retry';
    if (filter === 'attention') return st === 'failed' || st === 'retry' || askers.includes(n.m.id) || n.m.denials > 0 || n.m.conflicts > 0;
    if (filter === 'retired') return st === 'retired';
    return true;
  })();
  return selfMatch || n.children.some(c => matchesFilter(c, filter, askers));
}

export function flattenForest(
  roots: TreeNode[],
  collapsed: ReadonlySet<string>,
  glyphs: GlyphSet,
  filter: TreeFilter = 'all',
  asking: string | readonly string[] = [],
): FlatTreeRow[] {
  const askers = typeof asking === 'string' ? [asking] : asking;
  const out: FlatTreeRow[] = [];
  const walk = (n: TreeNode, depth: number, prefix: string, last: boolean) => {
    const visibleKids = n.children.filter(c => matchesFilter(c, filter, askers));
    out.push({
      node: n,
      depth,
      prefix: depth ? prefix + (last ? glyphs.elbow : glyphs.tee) : '',
    });
    if (collapsed.has(n.m.id)) return;
    const next = depth ? prefix + (last ? glyphs.blank : glyphs.pipe) : '';
    visibleKids.forEach((c, i) => walk(c, depth + 1, next, i === visibleKids.length - 1));
  };
  const visibleRoots = roots.filter(r => matchesFilter(r, filter, askers));
  visibleRoots.forEach((r, i) => walk(r, 0, '', i === visibleRoots.length - 1));
  return out;
}
