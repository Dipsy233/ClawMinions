import { realpath } from 'node:fs/promises';
import path from 'node:path';

/** Ergonomic workspace boundary only; shell is NOT an OS sandbox. */
export const RESERVED_DIRS = new Set(['.git', '.claw', '.clawminions']);

export const isReservedPart = (part: string): boolean =>
  RESERVED_DIRS.has(process.platform === 'win32' ? part.toLowerCase() : part);

export async function localPath(workspace: string, input: string): Promise<string> {
  return (await resolveLocalPath(workspace, input)).target;
}

/** Preserve the requested spelling for display/scope while sharing a file identity across internal links. */
export async function resolveLocalPath(workspace: string, input: string) {
  const root = await realpath(workspace);
  const target = path.resolve(root, input);
  const relative = path.relative(root, target);
  if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error(
      `Path "${input}" is outside workspace; use a relative path inside the workspace (e.g. "file.md", not "/file.md")`,
    );
  }
  if (relative.split(path.sep).some(isReservedPart)) {
    throw new Error('Direct .git/.claw/.clawminions paths are not workspace artifacts');
  }
  if (process.platform === 'win32' && relative.includes(':')) {
    throw new Error('Alternate data stream paths are not supported');
  }
  let current = target;
  for (;;) {
    try {
      const actual = await realpath(current);
      const rel = path.relative(root, actual);
      if (
        rel === '..'
        || rel.startsWith(`..${path.sep}`)
        || path.isAbsolute(rel)
        || rel.split(path.sep).some(isReservedPart)
      ) {
        throw new Error('Symlink resolves outside workspace or into .git/.claw/.clawminions');
      }
      // For a new file, resolve the deepest existing parent, then append the missing segments.
      const resolved = current === target ? actual : path.join(actual, path.relative(current, target));
      return { root, target, resolved };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}
