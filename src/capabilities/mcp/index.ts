import { execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { Capability, JsonObject } from '../../core/types/index.js';

function quoteWindowsCmdArg(arg: string): string {
  if (!arg.length) return '""';
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

function resolveStdioSpawnTarget(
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

export interface McpServerConfig {
  /** Executable for stdio JSON-RPC transport (mutually exclusive with url). */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** HTTP(S) endpoint for Streamable HTTP JSON-RPC transport (mutually exclusive with command). */
  url?: string;
  headers?: Record<string, string>;
  /** Per-request timeout in ms. Default 30000. */
  timeoutMs?: number;
  /** Bundle name for deferred capability grouping (defaults to server key). */
  bundle?: string;
  /** Whether initial minion grants start deferred (default true to avoid upfront schema token tax). */
  deferred?: boolean;
  /** Optional summary shown in CLI `/mcp` inspection. */
  description?: string;
  /** Whether this server is enabled (default true). */
  enabled?: boolean;
}

export interface McpServerStatus {
  name: string;
  connected: boolean;
  toolCount: number;
  bundle: string;
  description?: string;
  error?: string;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface McpClient {
  request(method: string, params?: JsonObject, signal?: AbortSignal): Promise<unknown>;
  notify(method: string, params?: JsonObject): Promise<void>;
  close(): Promise<void>;
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function formatMcpResult(raw: unknown): unknown {
  if (!isObject(raw)) return raw;
  const isError = raw.isError === true;
  const content = Array.isArray(raw.content) ? raw.content : undefined;
  if (!content) {
    if (isError) throw new Error(`MCP tool error: ${JSON.stringify(raw)}`);
    return raw;
  }
  const parts: string[] = [];
  for (const item of content) {
    if (!isObject(item)) continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    } else if (item.type === 'resource' && isObject(item.resource)) {
      const uri = typeof item.resource.uri === 'string' ? item.resource.uri : '';
      const text = typeof item.resource.text === 'string' ? item.resource.text : JSON.stringify(item.resource);
      parts.push(uri ? `[Resource ${uri}]\n${text}` : text);
    } else {
      parts.push(JSON.stringify(item));
    }
  }
  const joined = parts.join('\n');
  if (isError) throw new Error(joined || 'MCP tool returned isError:true');
  if (raw.structuredContent !== undefined) return raw.structuredContent;
  return joined || raw;
}

class StdioMcpClient implements McpClient {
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

class HttpMcpClient implements McpClient {
  private nextId = 1;
  private sessionId?: string;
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

  async close(): Promise<void> { /* stateless HTTP */ }
}

/**
 * Connect to configured MCP servers (stdio or Streamable HTTP) using zero third-party dependencies
 * and wrap their discovered tools as ordinary ClawMinions Capabilities (grouped by bundle for lazy activation).
 */
export async function connectMcpCapabilities(
  servers: Record<string, McpServerConfig>,
  options: { workspace?: string; signal?: AbortSignal; tolerant?: boolean } = {},
): Promise<{ capabilities: Capability[]; immediateNames: Set<string>; statuses: McpServerStatus[]; close: () => Promise<void> }> {
  const clients: McpClient[] = [];
  const capabilities: Capability[] = [];
  const immediateNames = new Set<string>();
  const statuses: McpServerStatus[] = [];
  const close = async (): Promise<void> => {
    await Promise.allSettled(clients.map(client => client.close()));
  };
  interface ServerConnectOutcome {
    client?: McpClient;
    capabilities: Capability[];
    immediateNames: string[];
    status: McpServerStatus;
  }
  const connectOne = async ([serverName, config]: [string, McpServerConfig]): Promise<ServerConnectOutcome> => {
    const bundle = config.bundle?.trim() || serverName;
    if (config.enabled === false) {
      return {
        capabilities: [],
        immediateNames: [],
        status: {
          name: serverName,
          connected: false,
          toolCount: 0,
          bundle,
          ...(config.description ? { description: config.description } : {}),
        },
      };
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(serverName)) {
      const msg = `MCP server key "${serverName}" must match /^[a-zA-Z0-9_-]+$/`;
      if (!options.tolerant) throw new Error(msg);
      return { capabilities: [], immediateNames: [], status: { name: serverName, connected: false, toolCount: 0, bundle, error: msg } };
    }
    const hasCommand = typeof config.command === 'string' && Boolean(config.command.trim());
    const hasUrl = typeof config.url === 'string' && Boolean(config.url.trim());
    if (hasCommand === hasUrl) {
      const msg = `MCP server "${serverName}" must specify exactly one of command or url`;
      if (!options.tolerant) throw new Error(msg);
      return { capabilities: [], immediateNames: [], status: { name: serverName, connected: false, toolCount: 0, bundle, error: msg } };
    }
    let client: McpClient | undefined;
    try {
      client = hasCommand
        ? new StdioMcpClient(serverName, config, options.workspace)
        : new HttpMcpClient(serverName, config);
      await client.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'clawminions', version: '0.1.0' },
      }, options.signal);
      await client.notify('notifications/initialized');
      const serverCaps: Capability[] = [];
      const serverImmediate: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const listResult = await client.request('tools/list', cursor ? { cursor } : undefined, options.signal);
        const tools = isObject(listResult) && Array.isArray(listResult.tools) ? listResult.tools : [];
        for (const rawTool of tools) {
          if (!isObject(rawTool) || typeof rawTool.name !== 'string' || !rawTool.name.trim()) continue;
          const remoteName = rawTool.name.trim();
          const safeRemote = remoteName.replace(/[^a-zA-Z0-9_-]/g, '_');
          const capName = `mcp__${serverName}__${safeRemote}`;
          const legacyName = `mcp.${serverName}.${remoteName}`;
          const desc = typeof rawTool.description === 'string' && rawTool.description.trim()
            ? `[MCP ${serverName}] ${rawTool.description.trim()}`
            : `[MCP ${serverName}] ${remoteName}`;
          const parameters: JsonObject = isObject(rawTool.inputSchema)
            ? { type: 'object', ...rawTool.inputSchema }
            : { type: 'object', properties: {} };
          const readOnly = isObject(rawTool.annotations) && rawTool.annotations.readOnlyHint === true;
          if (config.deferred === false) serverImmediate.push(capName);
          const activeClient = client;
          serverCaps.push({
            name: capName,
            aliases: legacyName !== capName ? [legacyName] : undefined,
            description: desc,
            parameters,
            bundle,
            ...(readOnly ? { readOnly: true } : {}),
            async execute(args, ctx) {
              const raw = await activeClient.request('tools/call', { name: remoteName, arguments: args }, ctx.signal);
              return formatMcpResult(raw);
            },
          });
        }
        const next = isObject(listResult) && typeof listResult.nextCursor === 'string' && listResult.nextCursor
          ? listResult.nextCursor
          : undefined;
        if (!next) break;
        cursor = next;
      }
      return {
        client,
        capabilities: serverCaps,
        immediateNames: serverImmediate,
        status: {
          name: serverName,
          connected: true,
          toolCount: serverCaps.length,
          bundle,
          ...(config.description ? { description: config.description } : {}),
        },
      };
    } catch (serverErr) {
      if (client) await client.close().catch(() => {});
      if (!options.tolerant) throw serverErr;
      return {
        capabilities: [],
        immediateNames: [],
        status: {
          name: serverName,
          connected: false,
          toolCount: 0,
          bundle,
          ...(config.description ? { description: config.description } : {}),
          error: serverErr instanceof Error ? serverErr.message : String(serverErr),
        },
      };
    }
  };

  const settled = await Promise.allSettled(Object.entries(servers).map(connectOne));
  let firstError: unknown;
  for (const item of settled) {
    if (item.status === 'fulfilled') {
      if (item.value.client) clients.push(item.value.client);
      capabilities.push(...item.value.capabilities);
      for (const name of item.value.immediateNames) immediateNames.add(name);
      statuses.push(item.value.status);
    } else if (firstError === undefined) {
      firstError = item.reason;
    }
  }
  if (firstError !== undefined) {
    await close();
    throw firstError;
  }
  return { capabilities, immediateNames, statuses, close };
}
