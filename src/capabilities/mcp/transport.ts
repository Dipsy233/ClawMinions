import { execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { JsonObject } from '../../core/types/index.js';
import { killProcessTree } from '../../shared/process-tree.js';
import { isResponse, readHttpResponse, StdioFramer } from './framing.js';
import type { McpClient, McpServerConfig } from './types.js';

function quoteWindowsCmdArg(arg: string): string {
  if (!arg.length) return '""';
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export function resolveStdioSpawnTarget(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): { executable: string; args: string[]; verbatim?: boolean } {
  if (process.platform !== 'win32') return { executable: command, args };
  let resolved = command;
  if (!/[\\/]/.test(command) && !/\.(?:exe|com|cmd|bat)$/i.test(command)) {
    try {
      const matches = execFileSync('where.exe', [command], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
        env,
      }).trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const exeMatch = matches.find(m => /\.(?:exe|com)$/i.test(m));
      const cmdMatch = matches.find(m => /\.(?:cmd|bat)$/i.test(m));
      if (exeMatch) resolved = exeMatch;
      else if (cmdMatch) resolved = cmdMatch;
    } catch { /* fallback to supplied command */ }
  }
  if (/\.(?:cmd|bat)$/i.test(resolved)) {
    const comspec = env.ComSpec || process.env.ComSpec || 'cmd.exe';
    const commandLine = [quoteWindowsCmdArg(resolved), ...args.map(quoteWindowsCmdArg)].join(' ');
    return {
      executable: comspec,
      args: ['/d', '/s', '/c', `"${commandLine}"`],
      verbatim: true,
    };
  }
  return { executable: resolved, args };
}

export class StdioMcpClient implements McpClient {
  private readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  private nextId = 1;
  private readonly framer = new StdioFramer();
  private readonly exited: Promise<void>;
  private stderrTail = '';
  private closed = false;
  private closing?: Promise<void>;
  private readonly timeoutMs: number;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; cleanup: () => void }>();

  constructor(private readonly name: string, config: McpServerConfig, defaultCwd?: string) {
    this.timeoutMs = config.timeoutMs ?? 30_000;
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...(config.env ?? {}) };
    const target = resolveStdioSpawnTarget(config.command!, config.args ?? [], mergedEnv);
    this.child = spawn(target.executable, target.args, {
      cwd: config.cwd ?? defaultCwd,
      env: mergedEnv,
      windowsHide: true,
      detached: process.platform !== 'win32',
      ...(target.verbatim ? { windowsVerbatimArguments: true } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => { this.stderrTail = (this.stderrTail + chunk).slice(-2000); });
    const onError = (error: Error) => this.failTransport(`process error: ${error.message}`);
    this.child.on('error', onError);
    this.child.stdin.on('error', onError);
    this.child.stdout.on('error', onError);
    this.child.stderr.on('error', onError);
    this.exited = new Promise<void>(resolve => {
      this.child.once('close', code => {
        this.closed = true;
        const suffix = this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : '';
        this.failAll(new Error(`MCP server "${this.name}" exited (${String(code)})${suffix}`));
        resolve();
      });
    });
  }

  private failTransport(reason: string): void {
    if (this.closed) return;
    this.failAll(new Error(`MCP server "${this.name}": ${reason}`));
    void this.close().catch(() => {});
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    try {
      this.framer.push(chunk, line => this.handleLine(line));
    } catch (error) {
      this.failTransport(String(error));
    }
  }

  private handleLine(raw: string): void {
    let msg: unknown;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!isResponse(msg)) return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    entry.cleanup();
    if (msg.error) {
      entry.reject(new Error(`MCP "${this.name}" error (${String(msg.error.code ?? 'unknown')}): ${msg.error.message ?? JSON.stringify(msg.error)}`));
    } else {
      entry.resolve(msg.result);
    }
  }

  private failAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(error);
    }
  }

  async notify(method: string, params?: JsonObject, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error(`MCP server "${this.name}" is closed`);
    const payload = JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
    this.child.stdin.write(`${payload}\n`, 'utf8');
  }

  request(method: string, params?: JsonObject, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    if (this.closed) return Promise.reject(new Error(`MCP server "${this.name}" is closed`));
    const id = this.nextId++;
    const timeoutMs = this.timeoutMs;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        if (!this.pending.delete(id)) return;
        cleanup();
        void this.notify('notifications/cancelled', { requestId: id, reason: 'aborted' }).catch(() => {});
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanup();
        void this.notify('notifications/cancelled', { requestId: id, reason: 'timeout' }).catch(() => {});
        reject(new Error(`MCP "${this.name}" ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      const cleanup = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve, reject, timer, cleanup });
      this.child.stdin.write(`${payload}\n`, 'utf8');
    });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    if (this.closed) return Promise.resolve();
    this.closed = true;
    this.failAll(new Error(`MCP server "${this.name}" closed`));
    return this.closing = this.terminate();
  }

  private async terminate(): Promise<void> {
    // Keep stdin open until taskkill has enumerated children of Windows shims.
    try {
      await killProcessTree(this.child);
    } finally {
      this.child.stdin.destroy();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.exited,
        new Promise<void>(resolve => { timer = setTimeout(resolve, 1_000); }),
      ]);
      clearTimeout(timer);
      this.child.stdout.destroy();
      this.child.stderr.destroy();
      this.child.unref();
    }
  }
}

export class HttpMcpClient implements McpClient {
  private nextId = 1;
  private sessionId?: string;
  private readonly lifetime = new AbortController();
  private readonly url: URL;
  private readonly baseHeaders: Record<string, string>;
  private readonly timeoutMs: number;

  constructor(private readonly name: string, config: McpServerConfig) {
    this.url = new URL(config.url!);
    if (!['http:', 'https:'].includes(this.url.protocol)) {
      throw new Error(`MCP server "${name}" url must use HTTP(S)`);
    }
    this.baseHeaders = { ...(config.headers ?? {}) };
    this.timeoutMs = config.timeoutMs ?? 30_000;
  }

  private buildHeaders(): Headers {
    const headers = new Headers(this.baseHeaders);
    headers.set('content-type', 'application/json');
    headers.set('accept', 'application/json, text/event-stream');
    if (this.sessionId) headers.set('mcp-session-id', this.sessionId);
    return headers;
  }

  private async post(method: string, params?: JsonObject, callerSignal?: AbortSignal, id?: number): Promise<Response> {
    const signals = [this.lifetime.signal, AbortSignal.timeout(this.timeoutMs)];
    if (callerSignal) signals.push(callerSignal);
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    const res = await fetch(this.url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal,
    });
    signal.throwIfAborted();
    if (!res.ok) {
      const reader = res.body?.getReader();
      let detail = '';
      if (reader) {
        try {
          const { value } = await reader.read();
          detail = new TextDecoder().decode(value?.subarray(0, 2048)).slice(0, 500);
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
      throw new Error(`MCP "${this.name}" ${method} HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    return res;
  }

  async notify(method: string, params?: JsonObject, signal?: AbortSignal): Promise<void> {
    const res = await this.post(method, params, signal);
    await res.body?.cancel().catch(() => {});
  }

  async request(method: string, params?: JsonObject, callerSignal?: AbortSignal): Promise<unknown> {
    const id = this.nextId++;
    const res = await this.post(method, params, callerSignal, id);
    const msg = await readHttpResponse(res, id);
    if (!msg) throw new Error(`MCP "${this.name}" returned no JSON-RPC response for ${method}`);
    if (msg.error) {
      throw new Error(`MCP "${this.name}" error (${String(msg.error.code ?? 'unknown')}): ${msg.error.message ?? JSON.stringify(msg.error)}`);
    }
    return msg.result;
  }

  async close(): Promise<void> {
    if (this.lifetime.signal.aborted) return;
    const headers = this.sessionId ? this.buildHeaders() : undefined;
    this.lifetime.abort(new Error(`MCP server "${this.name}" closed`));
    this.sessionId = undefined;
    if (!headers) return;
    try {
      const res = await fetch(this.url, {
        method: 'DELETE', headers, redirect: 'error',
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, 1_000)),
      });
      // Servers may decline session termination (405); no response payload is needed.
      await res.body?.cancel();
    } catch { /* best effort during reload or shutdown */ }
  }
}
