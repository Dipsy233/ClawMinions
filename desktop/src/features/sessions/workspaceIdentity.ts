import type { WorkspaceRunGroup } from '../../bridge/types';

export type WorkspaceRef = Pick<WorkspaceRunGroup, 'workspace' | 'workspaceKey'>;

export function workspacePathKey(path: string): string {
  const value = path.trim();
  // Host paths are absolute. Only Windows drive and UNC paths fold case and separators.
  if (/^[a-z]:[\\/]/i.test(value) || value.startsWith('\\\\') || value.startsWith('//')) {
    return value.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
  }
  return value.replace(/\/+$/, '') || (value.startsWith('/') ? '/' : '');
}

export function workspaceId(ref: WorkspaceRef): string {
  return ref.workspaceKey || workspacePathKey(ref.workspace);
}

export function sameWorkspace(a: WorkspaceRef, b: WorkspaceRef): boolean {
  return a.workspaceKey && b.workspaceKey
    ? a.workspaceKey === b.workspaceKey
    : workspacePathKey(a.workspace) === workspacePathKey(b.workspace);
}
