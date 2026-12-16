import { randomUUID } from 'node:crypto';
import type { SnapshotAdapter } from '../../core/types/index.js';
import { LocalSnapshot } from './local.js';
import type { SnapshotAdapterOptions } from './types.js';

export type { SnapshotAdapterOptions } from './types.js';

class NoopSnapshot implements SnapshotAdapter {
  private readonly ids = new Set<string>();
  async capture(_label?: string, signal?: AbortSignal): Promise<string> { signal?.throwIfAborted(); const id = `noop-${randomUUID()}`; this.ids.add(id); return id; }
  async restore(id: string, signal?: AbortSignal, _paths?: string[]): Promise<void> { signal?.throwIfAborted(); if (!this.ids.has(id)) throw new Error('Unknown noop snapshot'); }
  async diff(id: string, signal?: AbortSignal): Promise<string> { signal?.throwIfAborted(); if (!this.ids.has(id)) throw new Error('Unknown noop snapshot'); return 'Noop snapshot: workspace changes are not captured or restored.'; }
}

/** Git shadow trees (zero duplicate file copies in Git roots) + local backup fallback for non-Git directories. */
export function createSnapshotAdapter(workspace: string, mode: 'noop' | 'git-shadow', options?: SnapshotAdapterOptions): SnapshotAdapter {
  if (mode === 'noop') return new NoopSnapshot();
  if (mode !== 'git-shadow') throw new Error(`Unknown snapshot mode: ${String(mode)}`);
  return new LocalSnapshot(workspace, options);
}
