import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, opendir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Capability, CapabilityContext, JsonObject } from '../../core/types/index.js';

/** Retains only head + tail, even when a command produces unbounded output. */
export class BoundedText {
  private head = '';
  private tail = '';
  totalChars = 0;
  constructor(readonly limit: number) {}
  add(text: string): void {
    this.totalChars += text.length;
    const half = Math.ceil(this.limit / 2);
    const need = half - this.head.length;
    if (need > 0) { this.head += text.slice(0, need); text = text.slice(need); }
    const tailSize = Math.floor(this.limit / 2);
    this.tail = tailSize > 0 ? (this.tail + text).slice(-tailSize) : '';
  }
  get truncated(): boolean { return this.totalChars > this.limit; }
  text(guidance = 'Narrow the requested range, filter output, or redirect to a file and read selected lines.'): string {
    if (!this.truncated) return this.head + this.tail;
    return `${this.head}\n\n[... ${this.totalChars - this.limit} characters omitted ...]\n${this.tail}\n[Output truncated. ${guidance}]`;
  }
}

function textArg(args: JsonObject, key: string): string {
  if (typeof args[key] !== 'string') throw new Error(`${key} must be a string`);
  return args[key] as string;
}
function integer(value: unknown, fallback: number, key: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(`${key} must be a positive integer`);
  return value;
}
function checkAbort(signal: AbortSignal): void { signal.throwIfAborted(); }
const WAIT_HINT = 'If another minion is expected to create it, end this turn (reply without tool calls) and wait for its message instead of polling.';
/** ENOENT becomes guidance; a wake spent re-reading a missing file only burns model requests. */
function notFound(error: unknown, input: string): never {
  if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') throw new Error(`Not found: ${input}. ${WAIT_HINT}`);
  throw error;
}

/** Ergonomic workspace boundary only; shell is NOT an OS sandbox. */
const RESERVED_DIRS = new Set(['.git', '.claw']);
const isReservedPart = (part: string): boolean => RESERVED_DIRS.has(process.platform === 'win32' ? part.toLowerCase() : part);

async function localPath(workspace: string, input: string): Promise<string> {
  const root = await realpath(workspace);
  const target = path.resolve(root, input);
  const relative = path.relative(root, target);
  if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) throw new Error('Path must be within workspace');
  if (relative.split(path.sep).some(isReservedPart)) throw new Error('Direct .git/.claw paths are not workspace artifacts');
  if (process.platform === 'win32' && relative.includes(':')) throw new Error('Alternate data stream paths are not supported');
  let current = target;
  for (;;) {
    try {
      const actual = await realpath(current);
      const rel = path.relative(root, actual);
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || rel.split(path.sep).some(isReservedPart)) throw new Error('Symlink resolves outside workspace or into .git/.claw');
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
  return target;
}

export function createWorkspaceCapabilities(options: { maxOutputChars?: number; commandTimeoutMs?: number } = {}): Capability[] {
  const limit = integer(options.maxOutputChars, 16000, 'maxOutputChars');
  const timeout = integer(options.commandTimeoutMs, 120000, 'commandTimeoutMs');
  const make = (name: string, description: string, properties: JsonObject, required: string[], execute: Capability['execute']): Capability => ({
    name: `workspace.${name}`, description, parameters: { type: 'object', properties, required, additionalProperties: false }, execute,
  });
  const string = { type: 'string' };
  const positive = { type: 'integer', minimum: 1 };
  return [
    make('read', 'Read UTF-8 file lines (1-based inclusive). Large output retains head and tail; narrow ranges when truncated.', { path: string, startLine: positive, endLine: positive }, ['path'], async (args, ctx) => {
      checkAbort(ctx.signal);
      const file = await localPath(ctx.workspace, textArg(args, 'path'));
      const start = integer(args.startLine, 1, 'startLine');
      const end = integer(args.endLine, Number.MAX_SAFE_INTEGER, 'endLine');
      if (end < start) throw new Error('endLine must be >= startLine');
      const output = new BoundedText(limit);
      let line = 1;
      const stream = createReadStream(file, { encoding: 'utf8', signal: ctx.signal });
      try {
        for await (const chunk of stream) {
          const parts = String(chunk).split('\n');
          for (let i = 0; i < parts.length; i++) {
            if (line >= start && line <= end) output.add(parts[i]! + (i < parts.length - 1 ? '\n' : ''));
            if (i < parts.length - 1) line++;
          }
          if (line > end) break;
        }
      } catch (error) { notFound(error, textArg(args, 'path')); }
      return { path: textArg(args, 'path'), startLine: start, endLine: Math.min(line, end), content: output.text('Use startLine/endLine for a narrower range.'), truncated: output.truncated };
    }),
    make('write', 'Write UTF-8 file, creating parent directories. This replaces existing content.', { path: string, content: string }, ['path', 'content'], async (args, ctx) => {
      checkAbort(ctx.signal);
      const file = await localPath(ctx.workspace, textArg(args, 'path'));
      const content = textArg(args, 'content');
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content, { encoding: 'utf8', signal: ctx.signal });
      return { written: true, bytes: Buffer.byteLength(content) };
    }),
    make('edit', 'Replace exact local text. Default requires exactly one occurrence; replaceAll explicitly replaces every occurrence. Refuses files larger than 16 MiB; use a targeted shell script for those.', { path: string, oldText: string, newText: string, replaceAll: { type: 'boolean' } }, ['path', 'oldText', 'newText'], async (args, ctx) => {
      checkAbort(ctx.signal);
      const file = await localPath(ctx.workspace, textArg(args, 'path'));
      if ((await stat(file).catch(error => notFound(error, textArg(args, 'path')))).size > 16 * 1024 * 1024) throw new Error('File too large for exact edit (16 MiB limit); use a targeted shell script');
      const content = await readFile(file, { encoding: 'utf8', signal: ctx.signal });
      const old = textArg(args, 'oldText');
      const replacement = textArg(args, 'newText');
      if (!old) throw new Error('oldText must not be empty');
      const first = content.indexOf(old);
      if (first < 0) throw new Error('oldText not found; read the local range first');
      if (args.replaceAll !== true && content.indexOf(old, first + old.length) >= 0) throw new Error('oldText is ambiguous; include more context or set replaceAll');
      const next = args.replaceAll === true ? content.split(old).join(replacement) : content.slice(0, first) + replacement + content.slice(first + old.length);
      await writeFile(file, next, { encoding: 'utf8', signal: ctx.signal });
      return { edited: true, replacements: args.replaceAll === true ? content.split(old).length - 1 : 1 };
    }),
    make('list', 'List directory entries (no symlink traversal). Recursive traversal excludes .git, .claw, node_modules, dist/build/coverage. Narrow path if truncated.', { path: string, recursive: { type: 'boolean' } }, [], async (args, ctx) => {
      const root = await localPath(ctx.workspace, typeof args.path === 'string' ? args.path : '.');
      const output = new BoundedText(limit);
      let count = 0;
      const walk = async (directory: string, prefix: string): Promise<void> => {
        for await (const entry of await opendir(directory)) {
          checkAbort(ctx.signal);
          const comparableName = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
          if (RESERVED_DIRS.has(comparableName)) continue;
          const name = prefix + entry.name;
          output.add(`${name}${entry.isDirectory() ? '/' : entry.isSymbolicLink() ? ' [symlink]' : ''}\n`);
          count++;
          if (args.recursive === true && entry.isDirectory() && !['node_modules', 'dist', 'build', 'coverage'].includes(comparableName)) await walk(path.join(directory, entry.name), `${name}/`);
        }
      };
      await walk(root, '').catch(error => notFound(error, typeof args.path === 'string' ? args.path : '.'));
      const content = output.text('List a narrower path or disable recursive traversal.');
      return { entries: content, content, count, truncated: output.truncated };
    }),
    make('shell', 'Execute a shell command in workspace. NOT an OS sandbox: commands have host user access. Bounded stdout/stderr, timeout and abort. Prefer targeted commands.', { command: string, timeoutMs: positive }, ['command'], async (args, ctx) => runShell(textArg(args, 'command'), ctx, integer(args.timeoutMs, timeout, 'timeoutMs'), limit)),
  ];
}

async function runShell(command: string, ctx: CapabilityContext, timeoutMs: number, limit: number): Promise<unknown> {
  checkAbort(ctx.signal);
  return new Promise((resolve, reject) => {
    const child = spawn(command, { cwd: ctx.workspace, shell: true, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = new BoundedText(limit);
    const stderr = new BoundedText(limit);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let stopping = false;
    let fallback: NodeJS.Timeout | undefined;
    const kill = (): void => {
      if (settled || stopping) return;
      stopping = true;
      if (process.platform === 'win32' && child.pid) {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => child.kill('SIGKILL'));
      } else if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
      fallback = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(null); }, 2000);
      fallback.unref();
    };
    const abort = (): void => { aborted = true; kill(); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const cleanup = (): void => { clearTimeout(timer); if (fallback) clearTimeout(fallback); ctx.signal.removeEventListener('abort', abort); };
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true; cleanup();
      resolve({ exitCode: code, timedOut, aborted, stdout: stdout.text(), stderr: stderr.text(), truncated: stdout.truncated || stderr.truncated });
    };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => stdout.add(chunk));
    child.stderr.on('data', (chunk: string) => stderr.add(chunk));
    child.on('error', (error) => { if (!settled) { settled = true; cleanup(); reject(error); } });
    child.on('close', finish);
    ctx.signal.addEventListener('abort', abort, { once: true });
    if (ctx.signal.aborted) abort();
  });
}
