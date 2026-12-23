import { execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { JsonObject } from '../../core/types/index.js';
import type { JsonRpcResponse, McpClient, McpServerConfig } from './types.js';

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
  private buffer = Buffer.alloc(0);
  private stderrTail = '';
  private closed = false;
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
      ...(target.verbatim ? { windowsVerbatimArguments: true } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => { this.stderrTail = (this.stderrTail + chunk).slice(-2000); });
    this.child.on('error', (err) => this.failAll(new Error(`MCP server "${this.name}" process error: ${err.message}`)));
    this.child.on('close', (code) => {
      this.closed = true;
      const suffix = this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : '';
      this.failAll(new Error(`MCP server "${this.name}" exited (${String(code)})${suffix}`));
    });
    this.child.stdin.on('error', () => { /* handled via close */ });
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      // Support both Content-Length framed JSON-RPC and standard MCP newline-delimited JSON-RPC.
      const headerMatch = this.buffer.subarray(0, Math.min(this.buffer.length, 128)).toString('latin1').match(/^Content-Length:\s*(\d+)\r?\n\r?\n/i);
      if (headerMatch) {
        const headerBytes = Buffer.byteLength(headerMatch[0]!, 'latin1');
        const bodyBytes = Number(headerMatch[1]);
        if (this.buffer.length < headerBytes + bodyBytes) return;
        const raw = this.buffer.subarray(headerBytes, headerBytes + bodyBytes).toString('utf8');
        this.buffer = this.buffer.subarray(headerBytes + bodyBytes);
        this.handleLine(raw);
        continue;
      }
      const nl = this.buffer.indexOf(0x0a);
      if (nl < 0) return;
      const raw = this.buffer.subarray(0, nl).toString('utf8').trim();
      this.buffer = this.buffer.subarray(nl + 1);
      if (raw) this.handleLine(raw);
    }
  }

  private handleLine(raw: string): void {
    let msg: JsonRpcResponse;
    try { msg = JSON.parse(raw) as JsonRpcResponse; } catch { return; }
    if (typeof msg.id !== 'number') return;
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

  async notify(method: string, params?: JsonObject): Promise<void> {
    if (this.closed) throw new Error(`MCP server "${this.name}" is closed`);
    const payload = JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
    this.child.stdin.write(`${payload}\n`, 'utf8');
  }

  request(method: string, params?: JsonObject, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    if (this.closed) return Promise.reject(new Error(`MCP server "${this.name}" is closed`));
    const id = this.nextId++;
    const timeoutMs = this.timeoutMs;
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
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
      this.child.stdin.write(`${payload}\n`, 'utf8');
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error(`MCP server "${this.name}" closed`));
    try { this.child.stdin.destroy(); } catch { /* ignore */ }
    if (this.child.exitCode === null) {
      await new Promise<void>(resolve => {
        const forceKill = (): void => {
          if (process.platform === 'win32' && this.child.pid) {
            const killer = spawn('taskkill', ['/PID', String(this.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            killer.on('error', () => { try { this.child.kill('SIGKILL'); } catch { /* ignore */ } });
          } else {
            try { this.child.kill('SIGKILL'); } catch { /* ignore */ }
          }
        };
        const killer = setTimeout(() => {
          forceKill();
          resolve();
        }, 300);
        killer.unref();
        this.child.once('close', () => { clearTimeout(killer); resolve(); });
        if (process.platform === 'win32' && this.child.pid) {
          forceKill();
        } else {
          try { this.child.kill(); } catch { clearTimeout(killer); resolve(); }
        }
      });
    }
    try { this.child.stdout.destroy(); this.child.stderr.destroy(); this.child.unref(); } catch { /* ignore */ }
  }
}

export class HttpMcpClient implements McpClient {
  private nextId = 1;
  private sessionId?: string;
  private closed = false;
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
    if (this.closed) throw new Error(`MCP server "${this.name}" is closed`);
    const headers = new Headers(this.baseHeaders);
    headers.set('content-type', 'application/json');
    headers.set('accept', 'application/json, text/event-stream');
    if (this.sessionId) headers.set('mcp-session-id', this.sessionId);
    return headers;
  }

  async notify(method: string, params?: JsonObject): Promise<void> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    const res = await fetch(this.url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }),
      signal,
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    await res.body?.cancel().catch(() => {});
  }

  async request(method: string, params?: JsonObject, callerSignal?: AbortSignal): Promise<unknown> {
    callerSignal?.throwIfAborted();
    const id = this.nextId++;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    const res = await fetch(this.url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
      signal,
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`MCP "${this.name}" HTTP ${res.status}: ${text.slice(0, 500)}`);
    }
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    let msg: JsonRpcResponse | undefined;
    if (contentType.includes('text/event-stream') || text.trimStart().startsWith('data:')) {
      for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        const parsed = JSON.parse(data) as JsonRpcResponse;
        if (parsed.id === id || parsed.error) { msg = parsed; break; }
      }
    } else {
      msg = JSON.parse(text) as JsonRpcResponse;
    }
    if (!msg) throw new Error(`MCP "${this.name}" returned no JSON-RPC response for ${method}`);
    if (msg.error) {
      throw new Error(`MCP "${this.name}" error (${String(msg.error.code ?? 'unknown')}): ${msg.error.message ?? JSON.stringify(msg.error)}`);
    }
    return msg.result;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    const headers = this.sessionId ? this.buildHeaders() : undefined;
    this.closed = true;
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

