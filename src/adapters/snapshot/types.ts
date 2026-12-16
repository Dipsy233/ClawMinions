import type { SnapshotAdapter } from '../../core/types/index.js';

export interface Entry {
  path: string;
  kind: 'file' | 'symlink' | 'directory';
  mode: number;
  backup?: string;
  blob?: string;
  target?: string;
  hash?: string;
}
export interface Manifest {
  version: 1;
  id: string;
  label?: string;
  kind: 'git-shadow' | 'backup';
  tree?: string;
  entries: Entry[];
}

export interface SnapshotAdapterOptions {
  /** Max snapshot directories kept in .clawminions/snapshots before oldest are pruned. Default 20; 0 disables auto-GC. */
  maxSnapshots?: number;
  /** Additional path segment names excluded from capture, diff, and restore. */
  exclude?: string[];
}

