import { createReadStream } from 'node:fs';
import path from 'node:path';
import type { CapabilityContext } from '../../core/types/index.js';
import { hasSupportedImageExtension } from '../../platform/index.js';
import { hasBinaryControls } from '../../shared/attachment.js';
import { isPathAllowedByScope, matchesPathPattern } from './path-scope.js';
import { BoundedText, checkAbort, integer, lineChunks, notFound } from './text.js';
import { localPath, resolveLocalPath } from './fs.js';
import { fingerprint, type WorkspaceSliceRef } from './tracker.js';

export function assertWriteAllowed(ctx: CapabilityContext, relPosixPath: string): void {
  const scope = ctx.runtime?.get?.(ctx.minionId)?.writablePaths;
  if (scope?.length && !isPathAllowedByScope(relPosixPath, scope)) {
    ctx.emit?.({
      type: 'workspace.denied',
      minionId: ctx.minionId,
      data: { path: relPosixPath, writablePaths: [...scope] },
    });
    throw new Error(
      `Write scope violation: "${relPosixPath}" is outside your assigned writablePaths [${scope.join(', ')}]. Stay within your scope, coordinate with the peer owning that path, or ask your manager to expand writablePaths.`,
    );
  }
  const gate = ctx.runtime?.getGate?.();
  if (gate?.protectedPaths?.length && gate.protectedPaths.some(pat => matchesPathPattern(relPosixPath, pat))) {
    ctx.emit?.({
      type: 'workspace.denied',
      minionId: ctx.minionId,
      data: { path: relPosixPath, writablePaths: scope ? [...scope] : [], protectedPaths: [...gate.protectedPaths] },
    });
    throw new Error(
      `Protected path violation: "${relPosixPath}" is locked by acceptance gate protectedPaths [${gate.protectedPaths.join(', ')}] and must not be modified.`,
    );
  }
}

/** Use both the requested and resolved names for writes, edits and scoped restores. */
export async function writableFile(ctx: CapabilityContext, rawPath: string) {
  const { root, target, resolved } = await resolveLocalPath(ctx.workspace, rawPath);
  const rel = path.relative(root, resolved).split(path.sep).join('/');
  if (target !== resolved) assertWriteAllowed(ctx, path.relative(root, target).split(path.sep).join('/'));
  assertWriteAllowed(ctx, rel);
  return { file: resolved, target, rel };
}

type SliceOptions = { limit?: number; signal: AbortSignal; strictText?: boolean };

/** Read a bounded, 1-based line-numbered slice of a workspace file (used by read and hire seedFiles). */
export async function readWorkspaceSlice(
  workspace: string,
  ref: WorkspaceSliceRef,
  options: SliceOptions,
): Promise<{ path: string; resolvedPath: string; startLine: number; endLine: number; content: string; truncated: boolean }> {
  checkAbort(options.signal);
  return renderSlice(await localPath(workspace, ref.path), ref, options);
}

function* byteChunks(bytes: Buffer) {
  for (let i = 0; i < bytes.length; i += 65536) yield bytes.subarray(i, i + 65536);
}

// Decode the exact bytes hashed for CAS, or stream large/untracked files without buffering them.
async function* decodeChunks(file: string, ref: WorkspaceSliceRef, { signal, strictText }: SliceOptions, bytes?: Buffer) {
  const invalidText = () => new Error(`Expected UTF-8 text for "${ref.path}"; images, binary files and invalid UTF-8 are not supported.`);
  if (strictText && hasSupportedImageExtension(ref.path)) throw invalidText();
  const decoder = new TextDecoder('utf-8', { fatal: strictText, ignoreBOM: true });
  const decode = (part?: Buffer) => {
    let text: string;
    try { text = decoder.decode(part, { stream: part !== undefined }); }
    catch { throw invalidText(); }
    if (strictText && hasBinaryControls(text)) throw invalidText();
    return text;
  };
  const stream = bytes ? byteChunks(bytes) : createReadStream(file, { signal });
  for await (const part of stream) {
    checkAbort(signal);
    yield decode(part);
  }
  yield decode();
}

/** Resolve and fingerprint once. Callers can skip decoding altogether on an unchanged slice. */
export async function prepareTrackedRead(workspace: string, ref: WorkspaceSliceRef, signal: AbortSignal) {
  checkAbort(signal);
  const { resolved } = await resolveLocalPath(workspace, ref.path);
  return prepareResolvedRead(resolved, ref, signal);
}

export async function prepareResolvedRead(resolvedPath: string, ref: WorkspaceSliceRef, signal: AbortSignal) {
  const { digest, bytes } = await fingerprint(resolvedPath, signal, ref.path);
  checkAbort(signal);
  return {
    resolvedPath, digest,
    read: (limit: number, { strictText = false } = {}) => renderSlice(resolvedPath, ref, { limit, signal, strictText }, bytes),
  };
}

export async function renderSlice(file: string, ref: WorkspaceSliceRef, options: SliceOptions, bytes?: Buffer) {
  checkAbort(options.signal);
  const start = integer(ref.startLine, 1, 'startLine');
  const end = integer(ref.endLine, Number.MAX_SAFE_INTEGER, 'endLine');
  if (end < start) throw new Error(`endLine (${end}) must be >= startLine (${start})`);
  const limit = integer(options.limit, 16000, 'limit');
  const output = new BoundedText(limit);
  let line = 1;
  let atLineStart = true;
  let lastEmitted = 0;
  try {
    for await (const chunk of lineChunks(decodeChunks(file, ref, options, bytes))) {
      // For strict text validate the entire file, even when only the first lines are requested.
      if (line > end) continue;
      const parts = chunk.split('\n');
      for (let i = 0; i < parts.length; i++) {
        const hasNewline = i < parts.length - 1;
        const segment = hasNewline ? parts[i]!.replace(/\r$/, '') : parts[i]!;
        if (!segment.length && !hasNewline) continue;
        if (line >= start && line <= end) {
          if (atLineStart) output.add(`${line}| `);
          lastEmitted = line;
          if (segment.length > 0) output.add(segment);
          if (hasNewline) output.add('\n');
        }
        atLineStart = hasNewline;
        if (hasNewline) line++;
      }
      if (line > end && !options.strictText) break;
    }
  } catch (error) { notFound(error, ref.path); }
  const seenLines = atLineStart ? line - 1 : line;
  return {
    path: ref.path,
    resolvedPath: file,
    startLine: start,
    endLine: lastEmitted || Math.min(seenLines, end),
    content: output.text(lastEmitted === start
      ? `Line ${start} exceeds the ${limit}-character output limit. Reading this line alone cannot show it in full.`
      : 'Use startLine/endLine for a narrower range.'),
    truncated: output.truncated,
  };
}
