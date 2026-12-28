import type { JsonObject } from '../../core/types/index.js';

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

export interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface McpClient {
  request(method: string, params?: JsonObject, signal?: AbortSignal): Promise<unknown>;
  notify(method: string, params?: JsonObject, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

