import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runtime } from '../../src/core/runtime/index.js';
import { rosterText } from '../../src/core/runtime/notices.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { createWorkspaceCapabilities, WorkspaceTracker } from '../../src/capabilities/workspace/index.js';
import { fixtureRunner } from '../helpers/fixture-runner.js';
import { ModelRequestError } from '../../src/adapters/llm/index.js';
import type { ModelAdapter, RuntimeEvent } from '../../src/core/types/index.js';

test('L2 global_config (auth/quota) circuit-breaks when no alternative alias exists and notifies the manager per member when an alternative exists', async () => {
  const orgCaps = createOrgCapabilities();
  const grants = orgCaps.map(c => ({ name: c.name, delegable: true }));

  // Case 1: Single configured model -> auth failure stops runtime directly without waking stepped-back manager
  const eventsSingle: RuntimeEvent[] = [];
  let rootWakesSingle = 0;
  const authAdapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      if (sys.includes('Current actor: lead')) {
        rootWakesSingle++;
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 'sp',
              name: 'hire',
              arguments: JSON.stringify({
                stepBack: true,
                members: [
                  { name: 'w1', model: 'only-model', instructions: 'work 1', capabilities: ['send'] },
                  { name: 'w2', model: 'only-model', instructions: 'work 2', capabilities: ['send'] },
                ],
              }),
            }],
          },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      throw new ModelRequestError('Model HTTP 401 Unauthorized: invalid_api_key', 401, false, 1, undefined, undefined, undefined, undefined, 'auth');
    },
  };
  const rtSingle = new Runtime({
    workspace: process.cwd(),
    capabilities: orgCaps,
    runner: fixtureRunner(authAdapter),
    validModels: ['only-model'],
    telemetry: { emit: e => eventsSingle.push(e) },
  });
  await rtSingle.start({ name: 'lead', model: 'only-model', instructions: 'go', capabilities: grants });
  const singleRes = await rtSingle.run();
  assert.equal(singleRes.status, 'stopped');
  assert.match(singleRes.reason ?? '', /model configuration error \(only-model\)/);
  assert.equal(rootWakesSingle, 1, 'stepped-back lead must NOT be woken on unrecoverable single-model auth failure');
  const stopEv = eventsSingle.find(e => e.type === 'runtime.stop');
  assert.equal(stopEv?.data?.errorKind, 'global_config');
  const failure = eventsSingle.find(e => e.type === 'mailbox.send' && (e.data?.metadata as Record<string, unknown>)?.failureNotice);
  assert.ok(failure, 'global stop must retain a manager notice for recovery');

  // Case 2: Same model but distinct members must remain independently recoverable.
  const leadAlerts: string[] = [];
  const multiAdapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      if (sys.includes('Current actor: lead')) {
        const systemMsgs = req.messages.filter(m => m.role === 'user' && (m.content ?? '').includes('[From: system]'));
        if (!systemMsgs.length) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [{
                id: 'sp',
                name: 'hire',
                arguments: JSON.stringify({
                  stepBack: true,
                  members: [
                    { name: 'w1', model: 'bad-model', instructions: 'work 1', capabilities: ['send'] },
                    { name: 'w2', model: 'bad-model', instructions: 'work 2', capabilities: ['send'] },
                  ],
                }),
              }],
            },
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          };
        }
        leadAlerts.push(...systemMsgs.map(m => m.content ?? ''));
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'done', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'handled' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }],
          },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      throw new ModelRequestError('Model HTTP 402 Payment Required: insufficient_quota', 402, false, 1, undefined, undefined, undefined, undefined, 'quota');
    },
  };
  const rtMulti = new Runtime({
    workspace: process.cwd(),
    capabilities: orgCaps,
    runner: fixtureRunner(multiAdapter),
    validModels: ['bad-model', 'backup-model'],
    limits: { maxDeadlockWakeups: 0 },
  });
  await rtMulti.start({ name: 'lead', model: 'backup-model', instructions: 'go', capabilities: grants });
  const multiRes = await rtMulti.run();
  assert.equal(multiRes.status, 'stopped', 'sending without recovering failed children cannot settle the team');
  assert.match(multiRes.reason ?? '', /stalled/);
  assert.deepEqual(leadAlerts.map(text => text.match(/Member (w\d)/)?.[1]).sort(), ['w1', 'w2']);
  assert.match(leadAlerts[0]!, /backup-model/);
  assert.doesNotMatch(leadAlerts.join(''), /retire it|Switch its model/);
  assert.doesNotMatch(leadAlerts[0]!, /minion-\d+/);
});

test('L1 transient_infra reports each failed member and rosterText / members hide raw errors from unrelated peers', async () => {
  const orgCaps = createOrgCapabilities();
  const grants = orgCaps.map(c => ({ name: c.name, delegable: true }));
  const managerNotices: string[] = [];
  let peerMembersView: unknown;

  const rt = new Runtime({
    workspace: process.cwd(),
    capabilities: orgCaps,
    validModels: ['m'],
    limits: { maxDeadlockWakeups: 0 },
    runner: {
      async run(ctx) {
        if (ctx.minion.name === 'lead') {
          const sysAlerts = ctx.messages.filter(m => m.from === 'system');
          if (!sysAlerts.length) {
            await rt.spawnTeam(ctx.minion.id, [
              { name: 'w1', model: 'm', instructions: 'a', capabilities: [] },
              { name: 'w2', model: 'm', instructions: 'b', capabilities: [] },
              { name: 'observer', model: 'm', instructions: 'c', capabilities: [{ name: 'members', delegable: false }, { name: 'sleep', delegable: false }], start: 'standby' },
            ], { stepBack: true });
            return {};
          }
          managerNotices.push(...sysAlerts.map(m => m.content));
          await ctx.invoke('send', { to: 'observer', content: 'check roster' });
          await ctx.invoke('send', { to: 'user', content: 'done' });
          await ctx.invoke('sleep', {});
          return {};
        }
        if (ctx.minion.name === 'w1' || ctx.minion.name === 'w2') {
          return {
            error: 'Model HTTP 503 Service Unavailable\n<html>secret upstream gateway dump</html>',
            errorKind: 'transient_infra',
          };
        }
        if (ctx.minion.name === 'observer') {
          peerMembersView = await ctx.invoke('members', {});
          await ctx.invoke('sleep', {});
          return {};
        }
        return {};
      },
    },
  });

  await rt.start({ name: 'lead', model: 'm', instructions: 'go', capabilities: grants });
  const res = await rt.run();
  assert.equal(res.status, 'stopped');
  assert.match(res.reason ?? '', /stalled/);
  assert.deepEqual(managerNotices.map(text => text.match(/Member (w\d)/)?.[1]).sort(), ['w1', 'w2']);
  assert.doesNotMatch(managerNotices.join(''), /secret upstream gateway dump|minion-\d+/, 'raw body and IDs must be stripped');

  // Unrelated peer calling `members` sees `needsAttention: true` rather than raw `lastError`
  const list = peerMembersView as Array<Record<string, unknown>>;
  const w1Entry = list.find(m => m.name === 'w1');
  assert.ok(w1Entry);
  assert.equal(w1Entry.lastError, undefined, 'unrelated peer must not see raw lastError');
  assert.equal(w1Entry.needsAttention, true);
  assert.equal(w1Entry.manager, 'lead');
  assert.ok(Array.isArray(w1Entry.contacts) && (w1Entry.contacts as string[]).includes('lead'));

  // rosterText never leaks raw lastError either
  const fakeActors = new Map([
    ['minion-0', { minion: { id: 'minion-0', name: 'lead', model: 'm', instructions: '', capabilities: [], status: 'idle', history: [] }, revision: 0 }],
    ['minion-1', { minion: { id: 'minion-1', name: 'w1', model: 'm', instructions: '', capabilities: [], status: 'failed', history: [], lastError: 'RAW_HTTP_503_STACK' }, revision: 0, suspended: true }],
  ]);
  const roster = rosterText({ actors: fakeActors, root: 'minion-0', pending: () => 0 });
  assert.match(roster, /- w1 \(failed\); paused \(needs attention\)/);
  assert.doesNotMatch(roster, /RAW_HTTP_503_STACK|minion-1/);
});

test('private prose stays in the author history, not user mail or members list/detail', async () => {
  const capabilities = createOrgCapabilities();
  const grants = capabilities.map(({ name }) => ({ name, delegable: true }));
  const events: RuntimeEvent[] = [];
  const prose = 'PRIVATE_WORKER_DRAFT';
  let list: unknown;
  let detail: unknown;
  const rt = new Runtime({
    workspace: process.cwd(), capabilities, limits: { maxConcurrent: 1 },
    telemetry: { emit: event => events.push(event) },
    runner: { async run(ctx) {
      if (ctx.minion.name === 'worker') {
        await ctx.invoke('sleep', {});
        return { text: prose, history: [{ role: 'assistant', content: prose }] };
      }
      if (!ctx.messages.some(message => message.metadata?.waitCompletion)) {
        await rt.spawn(ctx.minion.id, {
          name: 'worker', model: 'm', instructions: 'draft', initialMessage: 'write',
          capabilities: grants, contacts: ['user'],
        });
        await ctx.invoke('wait', { members: ['worker'] });
        return {};
      }
      list = await ctx.invoke('members', {});
      detail = await ctx.invoke('members', { member: 'worker' });
      await ctx.invoke('send', { to: 'user', content: 'public answer' });
      await ctx.invoke('sleep', {});
      return {};
    } },
  });
  await rt.start({ name: 'lead', model: 'm', instructions: 'coordinate', capabilities: grants });
  const result = await rt.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'public answer');
  assert.equal(rt.get('worker').history[0]?.content, prose);
  assert.ok(Array.isArray(list) && list.some(entry => entry.name === 'worker'));
  assert.equal((detail as { name: string }).name, 'worker');
  assert.doesNotMatch(JSON.stringify([list, detail]), /PRIVATE_WORKER_DRAFT/);
  const userMail = events.filter(event => event.type === 'mailbox.send' && event.data?.to === 'user');
  assert.deepEqual(userMail.map(event => event.data?.content), ['public answer']);
  assert.deepEqual(events.filter(event => event.type === 'user.message').map(event => event.data?.content), ['public answer']);
});

test('Handle-First Agent Facade enforces live name uniqueness, strips minion-N/message-N from AI wire prompts, and supports member/members tool aliases', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-handles-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'shared.txt'), 'v1\n', 'utf8');

  const tracker = new WorkspaceTracker();
  const capabilities = [
    ...createWorkspaceCapabilities({ tracker }),
    ...createOrgCapabilities(undefined, { tracker }),
  ];
  const grants = capabilities.map(c => ({ name: c.name, delegable: true }));

  const capturedPrompts = new Map<string, { system: string; userMessages: string[] }>();
  let casConflictError = '';

  const adapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      const actor = sys.match(/Current actor: ([^\s|]+)/)?.[1] ?? 'unknown';
      const userMsgs = req.messages.filter(m => m.role === 'user').map(m => m.content ?? '');
      capturedPrompts.set(actor, { system: sys, userMessages: userMsgs });

      if (actor === 'lead') {
        if (!req.messages.some(m => m.role === 'tool')) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [{
                id: 'team',
                name: 'hire',
                arguments: JSON.stringify({
                  members: [
                    { name: 'alice', model: 'm', instructions: 'read & write', capabilities: ['read', 'write', 'send', 'sleep'] },
                    { name: 'bob', model: 'm', instructions: 'read & collide', capabilities: ['read', 'write', 'send'], start: 'standby' },
                  ],
                }),
              }],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        const toolResults = req.messages.filter(m => m.role === 'tool').map(m => m.content ?? '');
        if (toolResults.length === 1) {
          // Use new ergonomic `member` / `members` aliases on configure & wait
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                { id: 'cfg', name: 'configure', arguments: JSON.stringify({ member: 'bob', patch: { instructions: 'updated bob' } }) },
                { id: 'wt', name: 'wait', arguments: JSON.stringify({ members: ['alice'] }) },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'done', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'facade-ok' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }

      if (actor === 'alice') {
        if (!req.messages.some(m => m.role === 'tool')) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                { id: 'r1', name: 'read', arguments: JSON.stringify({ path: 'shared.txt' }) },
                { id: 'w1', name: 'write', arguments: JSON.stringify({ path: 'shared.txt', content: 'v2-by-alice\n' }) },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          message: { role: 'assistant', content: 'alice updated shared.txt', toolCalls: [{ id: 'sleep-alice', name: 'sleep', arguments: '{}' }] },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }

      return { message: { role: 'assistant', content: 'ok' }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
    },
  };

  const rt = new Runtime({
    workspace: dir,
    capabilities,
    runner: fixtureRunner(adapter),
    touchedFiles: id => tracker.touchedFiles(id),
  });
  await rt.start({ name: 'lead', model: 'm', instructions: 'coord', capabilities: grants });
  const res = await rt.run();
  assert.equal(res.status, 'completed');

  // Verify CAS conflict shows clean handle "alice" rather than internal "minion-1"
  const bob = rt.get('bob');
  const writeTool = capabilities.find(c => c.name === 'write')!;
  try {
    await writeTool.execute(
      { path: 'shared.txt', content: 'stale-bob\n' },
      { minionId: bob.id, workspace: dir, signal: new AbortController().signal, runtime: rt, emit: () => {} },
    );
  } catch (err) {
    casConflictError = err instanceof Error ? err.message : String(err);
  }
  assert.match(casConflictError, /modified by alice since you last read it/);
  assert.doesNotMatch(casConflictError, /minion-\d+/);

  // Verify reserved name "system" and duplicate live names are rejected (including via configure)
  const rtUnique = new Runtime({ workspace: dir, capabilities, runner: { run: async () => ({}) } });
  const root = await rtUnique.start({ name: 'lead', model: 'm', instructions: 'coord', capabilities: grants });
  await assert.rejects(
    rtUnique.spawn(root.id, { name: 'system', model: 'm', instructions: 'x', capabilities: [] }),
    /reserved/,
  );
  await rtUnique.spawn(root.id, { name: 'worker-x', model: 'm', instructions: 'x', capabilities: [] });
  await assert.rejects(
    rtUnique.spawn(root.id, { name: 'worker-x', model: 'm', instructions: 'y', capabilities: [] }),
    /already in use/,
  );
  const w2 = await rtUnique.spawn(root.id, { name: 'worker-y', model: 'm', instructions: 'y', capabilities: [] });
  await assert.rejects(
    rtUnique.configure(root.id, w2.id, { name: 'worker-x' }),
    /already in use/,
  );

  // Verify AI-facing prompts contain zero `minion-N` or `message-N` leaks
  const aliceView = capturedPrompts.get('alice')!;
  assert.match(aliceView.system, /Current actor: alice \| Manager: lead/);
  assert.doesNotMatch(aliceView.system, /minion-\d+/);
  assert.match(aliceView.userMessages[0]!, /^\[From: lead\]\n/);
  assert.doesNotMatch(aliceView.userMessages[0]!, /\[Message message-\d+|minion-\d+/);

  const leadView = capturedPrompts.get('lead')!;
  const combinedLeadWire = [leadView.system, ...leadView.userMessages].join('\n');
  assert.doesNotMatch(combinedLeadWire, /minion-\d+|message-\d+/, 'lead wire prompts must not expose internal minion-N or message-N IDs');
});
