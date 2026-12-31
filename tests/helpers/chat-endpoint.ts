import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

interface ChatRequest {
  model: string;
  messages: { role: string; content?: string; tool_call_id?: string }[];
  tools: { function: { name: string; description: string; parameters: { properties: Record<string, unknown> } } }[];
}

export function tool(id: string, name: string, args: object = {}) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

export function reply(res: ServerResponse, ...calls: ReturnType<typeof tool>[]) {
  res.end(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: null, tool_calls: calls }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
  }));
}

/** The only stand-in is an OpenAI-compatible HTTP endpoint; use a real, isolated workspace. */
export async function chatEndpoint(t: TestContext, respond: (res: ServerResponse, round: number) => void) {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-chat-'));
  const requests: ChatRequest[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    res.setHeader('content-type', 'application/json');
    respond(res, requests.length);
  });
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(workspace, { recursive: true, force: true, maxRetries: 3 });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  const configPath = join(workspace, 'fixture-config.json');
  await writeFile(configPath, JSON.stringify({
    defaultModel: 'arbitrary-alias',
    models: { 'arbitrary-alias': { model: 'provider-fixture', baseUrl, stream: false } },
    snapshot: 'noop', maxRetries: 0, maxSteps: 8, requestTimeoutMs: 10000,
  }));
  return { workspace, configPath, requests, baseUrl };
}
