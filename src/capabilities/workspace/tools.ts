import { createHash } from 'node:crypto';
import { mkdir, opendir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { AttachmentResolver, Capability, CapabilityContext, JsonObject } from '../../core/types/index.js';
import { compilePathPattern, isPathAllowedByScope } from './path-scope.js';
import { WorkspaceTracker, computeFileDigest, type WorkspaceTrackerPort } from './tracker.js';
import { BoundedText, IGNORED_TREE_DIRS, MAX_SEARCH_CONCURRENCY, MAX_SEARCH_FILE_BYTES, RESERVED_DIRS, checkAbort, countLines, integer, isTempArtifact, notFound, textArg } from './text.js';
import { atomicWriteUtf8, localPath, resolveShell, withFileMutationQueue } from './fs.js';
import { snapshotGitDirtyStats, snapshotWorkspaceStats } from './snapshot.js';
import { isAttachmentUri, readImageAttachment } from './image.js';
import { assertWriteAllowed, prepareTrackedRead } from './read.js';
import { applyTextEdit } from './edit.js';
import { runShell } from './shell.js';

export function createWorkspaceCapabilities(options: {
  maxOutputChars?: number;
  commandTimeoutMs?: number;
  tracker?: WorkspaceTrackerPort;
  attachments?: AttachmentResolver;
} = {}): Capability[] {
  const limit = integer(options.maxOutputChars, 16000, 'maxOutputChars');
  const timeout = integer(options.commandTimeoutMs, 120000, 'commandTimeoutMs');
  const tracker = options.tracker ?? new WorkspaceTracker();
  const attachments = options.attachments;
  const shellLabel = resolveShell().label;
  const make = (
    name: string,
    legacySuffix: string,
    description: string,
    properties: JsonObject,
    required: string[],
    execute: Capability['execute'],
    readOnly?: boolean,
  ): Capability => ({
    name,
    aliases: [`workspace.${legacySuffix}`, `workspace__${legacySuffix}`, `workspace_${legacySuffix}`],
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    ...(readOnly ? { readOnly: true } : {}),
    execute,
  });
  const string = { type: 'string' };
  const actorLabeler = (ctx: CapabilityContext): ((id: string) => string) => (id: string) => {
    try {
      const member = ctx.runtime?.get?.(id);
      return member && member.id === id && member.name ? member.name : id;
    } catch {
      return id;
    }
  };
  const positive = { type: 'integer', minimum: 1 };
  const relPosix = async (workspace: string, file: string): Promise<string> =>
    path.relative(await realpath(workspace), file).split(path.sep).join('/');
  return [
    make('read', 'read', 'Read UTF-8 file lines or load a PNG, JPEG, GIF, or WebP image (workspace path or attachment://<sha256>.<ext>) into model context. Text reads accept optional 1-based startLine/endLine; image reads send the full image. Unchanged repeated reads return a compact notice unless force:true.', {
      path: string,
      startLine: { ...positive, description: '1-based start line (inclusive).' },
      endLine: { ...positive, description: '1-based end line (inclusive).' },
      force: { type: 'boolean', description: 'Return full lines or image even if unchanged since your earlier read.' },
    }, ['path'], async (args, ctx) => {
      const rawPath = textArg(args, 'path');
      const rawStart = integer(args.startLine, 1, 'startLine');
      const rawEnd = integer(args.endLine === 0 ? undefined : args.endLine, Number.MAX_SAFE_INTEGER, 'endLine');
      const hasLineRange = rawStart !== 1 || rawEnd !== Number.MAX_SAFE_INTEGER;
      if (isAttachmentUri(rawPath)) {
        if (hasLineRange) {
          throw new Error(`Line ranges do not apply to image files: ${rawPath}. Read the image without startLine/endLine.`);
        }
        const image = await readImageAttachment(ctx.workspace, rawPath, ctx.signal, attachments);
        if (!image) throw new Error(`Attachment not found: ${rawPath}`);
        const trackKey = image.ref.uri;
        if (args.force !== true && tracker.hasSeenDigest(trackKey, ctx.minionId, image.digest)) {
          tracker.recordRead(trackKey, ctx.minionId, image.digest);
          return {
            path: rawPath,
            content: `[Image unchanged since your earlier read (${image.ref.mime}); pass force:true to reload into context.]`,
            unchanged: true,
          };
        }
        tracker.recordRead(trackKey, ctx.minionId, image.digest);
        return image.result;
      }
      const file = await localPath(ctx.workspace, rawPath);
      const image = await readImageAttachment(ctx.workspace, rawPath, ctx.signal, attachments);
      if (image) {
        if (hasLineRange) {
          throw new Error(`Line ranges do not apply to image files: ${rawPath}. Read the image without startLine/endLine.`);
        }
        if (args.force !== true && tracker.hasSeenDigest(file, ctx.minionId, image.digest)) {
          tracker.recordRead(file, ctx.minionId, image.digest);
          return {
            path: rawPath,
            content: `[Image unchanged since your earlier read (${image.ref.mime}); pass force:true to reload into context.]`,
            unchanged: true,
          };
        }
        tracker.recordRead(file, ctx.minionId, image.digest);
        return image.result;
      }
      const rangeSwapped = rawEnd < rawStart;
      const start = rangeSwapped ? rawEnd : rawStart;
      const end = rangeSwapped ? rawStart : rawEnd;
      const prepared = await prepareTrackedRead(ctx.workspace, { path: rawPath, startLine: start, endLine: end }, ctx.signal);
      const { resolvedPath: resolvedFile, digest: currentDigest } = prepared;
      if (args.force !== true) {
        const cached = tracker.findUnchangedSlice(resolvedFile, ctx.minionId, start, end, currentDigest);
        if (cached) {
          tracker.recordRead(resolvedFile, ctx.minionId, currentDigest);
          return {
            path: rawPath,
            startLine: start,
            endLine: Math.min(end, cached.actualEndLine),
            content: '[Unchanged since your earlier read; pass force:true to re-read full text.]',
            truncated: false,
            unchanged: true,
            ...(rangeSwapped ? { rangeSwapped: true } : {}),
          };
        }
      }
      const slice = await prepared.read(limit);
      const digest = currentDigest;
      tracker.recordRead(slice.resolvedPath, ctx.minionId, digest);
      tracker.recordReadSlice(slice.resolvedPath, ctx.minionId, start, end, slice.endLine, digest, slice.truncated);
      const { resolvedPath: _resolved, ...result } = slice;
      return rangeSwapped ? { ...result, rangeSwapped: true } : result;
    }, true),
    make('write', 'write', 'Write UTF-8 file at a relative workspace path (creates parent dirs, replaces content).', { path: string, content: string }, ['path', 'content'], async (args, ctx) => {
      checkAbort(ctx.signal);
      const rawPath = textArg(args, 'path');
      const file = await localPath(ctx.workspace, rawPath);
      const content = textArg(args, 'content');
      const rel = await relPosix(ctx.workspace, file);
      assertWriteAllowed(ctx, rel);
      return withFileMutationQueue(file, async () => {
        const currentDigest = await computeFileDigest(file, ctx.signal);
        tracker.assertFreshForWrite(file, rawPath, ctx.minionId, info => {
          ctx.emit?.({ type: 'workspace.conflict', minionId: ctx.minionId, data: info });
        }, currentDigest, actorLabeler(ctx));
        await mkdir(path.dirname(file), { recursive: true });
        await atomicWriteUtf8(file, content, ctx.signal);
        const nextDigest = createHash('sha256').update(content, 'utf8').digest('hex');
        tracker.recordWrite(file, rel, ctx.minionId, nextDigest);
        return { written: true, bytes: Buffer.byteLength(content), lines: countLines(content) };
      });
    }),
    make('edit', 'edit', 'Edit a UTF-8 file by line range ({startLine, endLine?, newText} using 1-based line numbers from read), exact text ({oldText, newText, replaceAll?}), or atomic {edits:[...]}.', {
      path: string,
      oldText: string,
      newText: string,
      replaceAll: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match.' },
      startLine: { ...positive, description: '1-based start line (inclusive) for line-range edit without repeating oldText.' },
      endLine: { type: 'integer', minimum: 0, description: '1-based end line (inclusive, defaults to startLine; set startLine-1 to insert before startLine).' },
      edits: {
        type: 'array',
        description: 'Atomic sequence of {oldText, newText, replaceAll?} or {startLine, endLine?, newText} edits.',
        items: {
          type: 'object',
          properties: {
            oldText: string,
            newText: string,
            replaceAll: { type: 'boolean' },
            startLine: positive,
            endLine: { type: 'integer', minimum: 0 },
          },
          required: ['newText'],
          additionalProperties: false,
        },
      },
    }, ['path'], async (args, ctx) => {
      checkAbort(ctx.signal);
      const rawPath = textArg(args, 'path');
      const file = await localPath(ctx.workspace, rawPath);
      type EditOp =
        | { kind: 'text'; oldText: string; newText: string; replaceAll: boolean }
        | { kind: 'lines'; startLine: number; endLine: number; newText: string };
      const parseOp = (entry: JsonObject, prefix: string): EditOp => {
        const newText = textArg(entry, 'newText');
        const rawOld = entry.oldText === null ? undefined : entry.oldText;
        const rawStart = entry.startLine === null || entry.startLine === 0 ? undefined : entry.startLine;
        const rawEnd = entry.endLine === null ? undefined : entry.endLine;
        const hasNonEmptyOld = typeof rawOld === 'string' && rawOld.length > 0;
        const hasLine = rawStart !== undefined;
        // Strict-schema gateways/models may fill unused optional properties with empty/minimum placeholders
        // (e.g. oldText:"", or startLine:1 + endLine:0/1 alongside a real oldText). Ignore those placeholders.
        const isLinePlaceholder = hasNonEmptyOld && rawStart === 1 && (rawEnd === 0 || rawEnd === 1);
        const effectiveLine = hasLine && !isLinePlaceholder;
        const effectiveOld = rawOld !== undefined && !(effectiveLine && rawOld === '');
        if (effectiveOld && effectiveLine) throw new Error(`${prefix}specify either oldText or startLine/endLine, not both`);
        if (effectiveLine) {
          const startLine = integer(rawStart, 1, `${prefix}startLine`);
          const endLine = rawEnd === undefined
            ? startLine
            : (typeof rawEnd === 'number' && Number.isSafeInteger(rawEnd) && rawEnd >= 0
                ? rawEnd
                : (() => { throw new Error(`${prefix}endLine must be a nonnegative integer`); })());
          if (endLine < startLine - 1) throw new Error(`${prefix}endLine must be >= startLine - 1`);
          return { kind: 'lines', startLine, endLine, newText };
        }
        return { kind: 'text', oldText: textArg({ oldText: rawOld }, 'oldText'), newText, replaceAll: entry.replaceAll === true };
      };
      const ops: EditOp[] = [];
      let rawEdits: unknown = args.edits === null ? undefined : args.edits;
      // Coerce models that stringify edits[] or pass a single edit object instead of a 1-element array.
      if (typeof rawEdits === 'string') {
        try {
          const parsed = JSON.parse(rawEdits);
          if (Array.isArray(parsed) || (parsed && typeof parsed === 'object')) rawEdits = parsed;
        } catch { /* let validation report error */ }
      }
      if (rawEdits && typeof rawEdits === 'object' && !Array.isArray(rawEdits)) {
        rawEdits = [rawEdits];
      }
      const hasTopLevelEdit = (typeof args.oldText === 'string' && args.oldText.length > 0)
        || (typeof args.startLine === 'number' && args.startLine >= 1 && typeof args.newText === 'string'
          && !(args.startLine === 1 && args.endLine === 0 && args.newText === ''));
      if (rawEdits !== undefined && !(Array.isArray(rawEdits) && rawEdits.length === 0 && hasTopLevelEdit)) {
        if (!Array.isArray(rawEdits) || rawEdits.length === 0) throw new Error('edits must be a nonempty array');
        for (let idx = 0; idx < rawEdits.length; idx++) {
          const item = rawEdits[idx];
          if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Each edit must be an object');
          ops.push(parseOp(item as JsonObject, rawEdits.length > 1 ? `edits[${idx}]: ` : ''));
        }
      } else {
        ops.push(parseOp(args, ''));
      }
      const rel = await relPosix(ctx.workspace, file);
      assertWriteAllowed(ctx, rel);
      return withFileMutationQueue(file, async () => {
        const currentDigest = await computeFileDigest(file, ctx.signal);
        tracker.assertFreshForWrite(file, rawPath, ctx.minionId, info => {
          ctx.emit?.({ type: 'workspace.conflict', minionId: ctx.minionId, data: info });
        }, currentDigest, actorLabeler(ctx));
        if ((await stat(file).catch(error => notFound(error, rawPath))).size > 16 * 1024 * 1024) {
          throw new Error('File too large for exact edit (16 MiB limit); use a targeted shell script');
        }
        let current = await readFile(file, { encoding: 'utf8', signal: ctx.signal });
        let totalReplacements = 0;
        let indentAdjusted = false;
        const batch = ops.length > 1;
        const applyLineOp = (src: string, startLine: number, endLine: number, newText: string, prefix: string): string => {
          const usesCrlf = src.includes('\r\n');
          const norm = usesCrlf ? src.replace(/\r\n/g, '\n') : src;
          const hadTrailingNl = norm.endsWith('\n');
          const lines = norm === '' ? [] : (hadTrailingNl ? norm.slice(0, -1) : norm).split('\n');
          if (startLine > lines.length + 1) {
            throw new Error(`${prefix}startLine ${startLine} is past end of file (${lines.length} lines)`);
          }
          if (endLine > lines.length) {
            throw new Error(`${prefix}endLine ${endLine} is past end of file (${lines.length} lines)`);
          }
          const normNew = newText.replace(/\r\n/g, '\n');
          const replacementLines = normNew === ''
            ? []
            : (normNew.endsWith('\n') ? normNew.slice(0, -1) : normNew).split('\n');
          lines.splice(startLine - 1, endLine - startLine + 1, ...replacementLines);
          const trailingNl = lines.length > 0 && (hadTrailingNl || normNew.endsWith('\n'));
          const joined = lines.length === 0 ? '' : `${lines.join('\n')}${trailingNl ? '\n' : ''}`;
          return usesCrlf ? joined.replace(/\n/g, '\r\n') : joined;
        };
        // For pure line-range batches, validate non-overlap against original line numbers and apply bottom-to-top
        // so models can quote original read line numbers without manual offset arithmetic.
        const allLineOps = batch && ops.every((op): op is Extract<EditOp, { kind: 'lines' }> => op.kind === 'lines');
        if (allLineOps) {
          const indexed = ops.map((op, idx) => ({ op: op as Extract<EditOp, { kind: 'lines' }>, idx }));
          const asc = [...indexed].sort((a, b) => a.op.startLine - b.op.startLine || a.op.endLine - b.op.endLine);
          for (let k = 1; k < asc.length; k++) {
            const prev = asc[k - 1]!;
            const cur = asc[k]!;
            const prevEnd = Math.max(prev.op.startLine, prev.op.endLine);
            if (prev.op.endLine >= prev.op.startLine && cur.op.startLine <= prevEnd) {
              throw new Error(`edits[${cur.idx}]: line range ${cur.op.startLine}-${cur.op.endLine} overlaps edits[${prev.idx}] (${prev.op.startLine}-${prev.op.endLine})`);
            }
          }
          for (let k = asc.length - 1; k >= 0; k--) {
            const { op, idx } = asc[k]!;
            current = applyLineOp(current, op.startLine, op.endLine, op.newText, `edits[${idx}]: `);
            totalReplacements++;
          }
        } else {
          for (let idx = 0; idx < ops.length; idx++) {
            const op = ops[idx]!;
            const prefix = batch ? `edits[${idx}]: ` : '';
            if (op.kind === 'lines') {
              current = applyLineOp(current, op.startLine, op.endLine, op.newText, prefix);
              totalReplacements++;
              continue;
            }
            const applied = applyTextEdit(current, op.oldText, op.newText, op.replaceAll, prefix);
            current = applied.next;
            totalReplacements += applied.replacements;
            if (applied.indentAdjusted) indentAdjusted = true;
          }
        }
        await atomicWriteUtf8(file, current, ctx.signal);
        const nextDigest = createHash('sha256').update(current, 'utf8').digest('hex');
        tracker.recordWrite(file, rel, ctx.minionId, nextDigest);
        return { edited: true, replacements: totalReplacements, lines: countLines(current), ...(indentAdjusted ? { indentAdjusted: true } : {}) };
      });
    }),
    make('ls', 'list', 'List workspace directory entries (skips .git/.claw/.clawminions and standard build/cache dirs).', { path: string, recursive: { type: 'boolean' } }, [], async (args, ctx) => {
      const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path : '.';
      const root = await localPath(ctx.workspace, rawPath);
      const output = new BoundedText(limit);
      let count = 0;
      const walk = async (directory: string, prefix: string): Promise<void> => {
        for await (const entry of await opendir(directory)) {
          checkAbort(ctx.signal);
          const comparableName = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
          if (RESERVED_DIRS.has(comparableName) || isTempArtifact(entry.name)) continue;
          const name = prefix + entry.name;
          output.add(`${name}${entry.isDirectory() ? '/' : entry.isSymbolicLink() ? ' [symlink]' : ''}\n`);
          count++;
          if (args.recursive === true && entry.isDirectory() && !IGNORED_TREE_DIRS.has(comparableName)) {
            await walk(path.join(directory, entry.name), `${name}/`);
          }
        }
      };
      await walk(root, '').catch(error => notFound(error, rawPath));
      const entries = output.text('List a narrower path or disable recursive traversal.');
      return { entries, count, truncated: output.truncated };
    }, true),
    make('search', 'search', 'Search UTF-8 workspace files (literal or regex; optional path/glob filter). Returns "path:line: text".', {
      pattern: string,
      path: string,
      glob: { type: 'string', description: 'Optional file path glob filter (e.g. "*.ts" or "src/**/*.md").' },
      regex: { type: 'boolean' },
      caseSensitive: { type: 'boolean' },
      maxMatches: positive,
    }, ['pattern'], async (args, ctx) => {
      checkAbort(ctx.signal);
      const pattern = textArg(args, 'pattern');
      if (!pattern) throw new Error('pattern must not be empty');
      const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path : '.';
      let globFilter: string | undefined;
      if (args.glob !== undefined && args.glob !== null) {
        const rawGlob = textArg(args, 'glob').trim().replace(/\\/g, '/');
        if (rawGlob) globFilter = rawGlob.includes('/') ? rawGlob : `**/${rawGlob}`;
      }
      const root = await localPath(ctx.workspace, rawPath);
      const workspaceRoot = await realpath(ctx.workspace);
      const maxMatches = integer(args.maxMatches === 0 ? undefined : args.maxMatches, 100, 'maxMatches');
      const caseSensitive = args.caseSensitive === true;
      let matcher: (line: string) => boolean;
      if (args.regex === true) {
        let re: RegExp;
        try { re = new RegExp(pattern, caseSensitive ? '' : 'i'); }
        catch (error) { throw new Error(`Invalid regex pattern: ${(error as Error).message}`); }
        matcher = (line: string) => re.test(line);
      } else {
        const needle = caseSensitive ? pattern : pattern.toLowerCase();
        matcher = (line: string) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
      }
      const output = new BoundedText(limit);
      let count = 0;
      let limitHit = false;
      const scanFileLines = async (filePath: string, rel: string): Promise<string[]> => {
        checkAbort(ctx.signal);
        const info = await stat(filePath).catch(() => null);
        if (!info || !info.isFile() || info.size > MAX_SEARCH_FILE_BYTES) return [];
        const buf = await readFile(filePath, { signal: ctx.signal }).catch(() => null);
        checkAbort(ctx.signal);
        if (!buf || buf.subarray(0, 4096).includes(0)) return [];
        const body = buf.toString('utf8');
        if (args.regex !== true && !matcher(body)) return [];
        const lines = body.split('\n');
        const hits: string[] = [];
        for (let i = 0; i < lines.length; i++) {
          const text = lines[i]!.replace(/\r$/, '');
          if (!matcher(text)) continue;
          const clipped = text.length > 300 ? `${text.slice(0, 300)}…` : text;
          hits.push(`${rel}:${i + 1}: ${clipped}\n`);
          if (hits.length >= maxMatches - count) break;
        }
        return hits;
      };
      const matchesGlob = globFilter && compilePathPattern(globFilter);
      const pending: Array<{ full: string; rel: string }> = [];
      const flush = async (): Promise<void> => {
        if (!pending.length) return;
        checkAbort(ctx.signal);
        const batch = await Promise.all(pending.map(({ full, rel }) => scanFileLines(full, rel)));
        pending.length = 0;
        // Commit in traversal order regardless of read completion order.
        for (const hits of batch) {
          for (const line of hits) {
            output.add(line);
            if (++count >= maxMatches) { limitHit = true; return; }
          }
        }
      };
      const walk = async (directory: string): Promise<void> => {
        const subdirs: string[] = [];
        for await (const entry of await opendir(directory)) {
          checkAbort(ctx.signal);
          const comparableName = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
          if (RESERVED_DIRS.has(comparableName) || isTempArtifact(entry.name) || entry.isSymbolicLink()) continue;
          const full = path.join(directory, entry.name);
          if (entry.isDirectory()) {
            if (!IGNORED_TREE_DIRS.has(comparableName)) subdirs.push(full);
          } else if (entry.isFile()) {
            const rel = path.relative(workspaceRoot, full).split(path.sep).join('/');
            if (matchesGlob && !matchesGlob(rel)) continue;
            pending.push({ full, rel });
            if (pending.length >= MAX_SEARCH_CONCURRENCY) await flush();
            if (limitHit) return;
          }
        }
        // Check this directory before descending; batch small sibling leaves together.
        if (subdirs.length) await flush();
        for (const sub of subdirs) {
          if (limitHit) return;
          await walk(sub);
        }
      };
      const targetInfo = await stat(root).catch(error => notFound(error, rawPath));
      if (targetInfo.isFile()) {
        const rel = path.relative(workspaceRoot, root).split(path.sep).join('/');
        if (!matchesGlob || matchesGlob(rel)) pending.push({ full: root, rel });
      } else if (targetInfo.isDirectory()) {
        await walk(root);
      }
      await flush();
      checkAbort(ctx.signal);
      return {
        matches: output.text('Narrow path or pattern to see fewer matches.'),
        count,
        truncated: output.truncated || limitHit,
      };
    }, true),
    make('shell', 'shell', `Run shell command in workspace (${shellLabel}).`, { command: string, timeoutMs: positive }, ['command'], async (args, ctx) => {
      const cmd = textArg(args, 'command');
      const effTimeout = integer(args.timeoutMs === 0 ? undefined : args.timeoutMs, timeout, 'timeoutMs');
      // Fast path in Git repos: query `git status --porcelain` and stat only dirty/untracked files instead of walking 5,000+ files twice.
      const beforeGit = await snapshotGitDirtyStats(ctx.workspace, ctx.signal).catch(() => null);
      const beforeSnap = beforeGit ? null : await snapshotWorkspaceStats(ctx.workspace, ctx.signal).catch(() => null);
      const res = await runShell(cmd, ctx, effTimeout, limit);
      if (!res.aborted && !ctx.signal.aborted) {
        const writerScope = ctx.runtime?.get?.(ctx.minionId)?.writablePaths;
        const canAttribute = (rel: string): boolean => !writerScope?.length || isPathAllowedByScope(rel, writerScope);
        if (beforeGit) {
          const afterGit = await snapshotGitDirtyStats(ctx.workspace, ctx.signal).catch(() => null);
          if (afterGit) {
            for (const [rel, cur] of afterGit) {
              if (!canAttribute(rel)) continue;
              const prev = beforeGit.get(rel);
              if (cur === null) {
                if (prev) tracker.recordDelete(prev.full, rel, ctx.minionId);
                else {
                  const full = path.join(await realpath(ctx.workspace), rel);
                  tracker.recordDelete(full, rel, ctx.minionId);
                }
                continue;
              }
              if (!prev || prev.size !== cur.size || prev.mtimeMs !== cur.mtimeMs) {
                const newDigest = await computeFileDigest(cur.full).catch(() => null);
                const knownDigest = tracker.getDiskDigest(cur.full);
                if (knownDigest === undefined || knownDigest !== newDigest) {
                  tracker.recordWrite(cur.full, rel, ctx.minionId, newDigest);
                }
              }
            }
            for (const [rel, prev] of beforeGit) {
              if (!afterGit.has(rel) && prev && canAttribute(rel)) {
                const curInfo = await stat(prev.full).catch(() => null);
                if (!curInfo?.isFile()) {
                  tracker.recordDelete(prev.full, rel, ctx.minionId);
                } else if (curInfo.size !== prev.size || curInfo.mtimeMs !== prev.mtimeMs) {
                  const newDigest = await computeFileDigest(prev.full).catch(() => null);
                  const knownDigest = tracker.getDiskDigest(prev.full);
                  if (knownDigest === undefined || knownDigest !== newDigest) {
                    tracker.recordWrite(prev.full, rel, ctx.minionId, newDigest);
                  }
                }
              }
            }
          }
        } else if (beforeSnap && !beforeSnap.capped) {
          const afterSnap = await snapshotWorkspaceStats(ctx.workspace, ctx.signal).catch(() => null);
          if (afterSnap && !afterSnap.capped) {
            for (const [rel, cur] of afterSnap.files) {
              if (!canAttribute(rel)) continue;
              const prev = beforeSnap.files.get(rel);
              if (!prev || prev.size !== cur.size || prev.mtimeMs !== cur.mtimeMs) {
                const newDigest = await computeFileDigest(cur.full).catch(() => null);
                const knownDigest = tracker.getDiskDigest(cur.full);
                if (knownDigest === undefined || knownDigest !== newDigest) {
                  tracker.recordWrite(cur.full, rel, ctx.minionId, newDigest);
                }
              }
            }
            for (const [rel, prev] of beforeSnap.files) {
              if (!afterSnap.files.has(rel) && canAttribute(rel)) {
                tracker.recordDelete(prev.full, rel, ctx.minionId);
              }
            }
          }
        }
      }
      return res;
    }),
  ];
}

