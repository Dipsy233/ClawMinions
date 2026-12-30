/** Model-facing file error guidance shared by workspace tools and attachment reads. */
export const WAIT_HINT =
  'If another minion is expected to create it, use wait if granted or sleep until a message arrives instead of polling.';

/** ENOENT/EISDIR become actionable guidance; a wake spent re-reading a missing file or directory only burns model requests. */
export function notFound(error: unknown, input: string): never {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') throw new Error(`Not found: ${input}. ${WAIT_HINT}`);
  if (code === 'EISDIR') throw new Error(`Cannot read directory "${input}"; pass a file path or use ls.`);
  throw error;
}
