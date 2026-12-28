import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { Runtime } from '../src/core/runtime/index.js';
import { createWorkspaceCapabilities } from '../src/capabilities/workspace/index.js';
import { createOrgCapabilities } from '../src/capabilities/org/index.js';
import { createSnapshotAdapter } from '../src/adapters/snapshot/index.js';
import { FileTelemetry } from '../src/adapters/telemetry/index.js';
import type { CapabilityGrant, Runner, RunnerContext } from '../src/core/types/index.js';

// These policies are deterministic fixtures, NOT production role/workflow logic.
// They prove mechanisms offline; they say nothing about live-model task quality.
const modes = ['single', 'dynamic', 'recursive'] as const;
const base = resolve(process.argv[2] ?? `.clawminions/experiments/${new Date().toISOString().replace(/[:.]/g, '-')}`);
await mkdir(base, { recursive: true });
const results = [];
for (const mode of modes) {
  const workspace = join(base, mode);
  await mkdir(workspace, { recursive: true });
  const telemetry = new FileTelemetry(join(workspace, '.clawminions', 'runs', 'demo'));
  const capabilities = [...createWorkspaceCapabilities(), ...createOrgCapabilities(createSnapshotAdapter(workspace, 'noop'))];
  let started = false;
  const received = new Set<string>();
  const invoke = (ctx: RunnerContext, name: string, args: Record<string, unknown>) => ctx.invoke(name, args);
  const grants = (names: string[], delegable = false): CapabilityGrant[] => names.map((name) => ({ name, delegable }));
  const runner: Runner = {
    async run(ctx) {
      if (ctx.minion.model === 'fixture-leaf') {
        const filename = `${ctx.minion.name}.txt`;
        await invoke(ctx, 'write', { path: filename, content: `${mode}: artifact from ${ctx.minion.id}\n` });
        await invoke(ctx, 'send', { to: ctx.minion.parentId, content: `ready: ${filename}` });
        await invoke(ctx, 'sleep', {});
        return { sleepRequested: true };
      }
      if (ctx.minion.model === 'fixture-branch') {
        if (ctx.messages.some((message) => message.content.startsWith('ready:'))) {
          await invoke(ctx, 'send', { to: ctx.minion.parentId, content: 'ready: delta.txt (created by delegated child)' });
        } else {
          await invoke(ctx, 'hire', { members: [{
            name: 'delta', instructions: 'Create delta.txt and report its path.', model: 'fixture-leaf',
            capabilities: grants(['write', 'send', 'sleep']), initialMessage: 'Produce the artifact.',
          }] });
        }
        await invoke(ctx, 'sleep', {});
        return { sleepRequested: true };
      }
      if (!started) {
        started = true;
        if (mode === 'single') {
          await invoke(ctx, 'write', { path: 'result.txt', content: 'Single-minion artifact.\n' });
          await invoke(ctx, 'send', { to: 'user', content: 'Created result.txt without creating a team.' });
        } else if (mode === 'dynamic') {
          await invoke(ctx, 'hire', {
            sharedCapabilities: ['write', 'send', 'sleep'],
            members: ['alpha', 'omega'].map(name => ({
              name, instructions: `Write ${name}.txt and report its path.`, model: 'fixture-leaf',
              initialMessage: 'Produce your artifact independently.',
            })),
          });
        } else {
          await invoke(ctx, 'hire', { members: [{
            name: 'gamma', instructions: 'Independently recruit a collaborator and report its artifact.', model: 'fixture-branch',
            capabilities: ['hire', ...grants(['send', 'write', 'sleep'], true)], initialMessage: 'Recruit and produce a referenced artifact.',
          }] });
        }
      } else {
        for (const message of ctx.messages) if (message.content.startsWith('ready:')) received.add(message.from);
        if (received.size >= (mode === 'dynamic' ? 2 : 1)) await invoke(ctx, 'send', { to: 'user', content: `${mode} collaboration finished; inspect workspace artifacts and .clawminions/runs/demo ledger.` });
      }
      await invoke(ctx, 'sleep', {});
      return { sleepRequested: true };
    },
  };
  const runtime = new Runtime({ workspace, runner, capabilities, telemetry, persistState: (state) => telemetry.persistState(state), limits: { maxTurns: 20, maxConcurrent: 4, maxDeadlockWakeups: 0 } });
  await runtime.start({ name: 'initial', instructions: 'Offline scripted acceptance policy.', model: 'fixture-root', capabilities: capabilities.map(({ name }) => ({ name, delegable: true })), initialMessage: `Run ${mode} fixture.` });
  const result = await runtime.run();
  const summary = await telemetry.finish();
  if (result.status !== 'completed') throw new Error(`${mode} fixture failed: ${JSON.stringify(result)}`);
  results.push({ fixture: mode, kind: 'deterministic-offline-not-live-model', result, organization: runtime.list().map(({ history: _, ...member }) => member), summary });
  console.log(`${mode}: ${result.status}, ${result.turns} turns, ${runtime.list().length} minions, ${summary.elapsedMs} ms`);
}
await writeFile(join(base, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
console.log(`Offline results: ${base}`);
