import test from 'node:test';
import assert from 'node:assert/strict';
import { Runtime, USER_CONTACT_ID } from '../src/core/runtime/index.js';
import { createOrgCapabilities } from '../src/capabilities/org/index.js';
import type { JsonObject, Runner, RuntimeEvent } from '../src/core/types/index.js';

test('user-as-contact: peer crew shares "user" contact, completes naturally on idle without cancelling peers, and routes follow-ups back to responder', async () => {
  const events: RuntimeEvent[] = [];
  let savedState: JsonObject | undefined;
  let workerFinished = false;
  let responderGotFollowUp = false;

  const runner: Runner = {
    async run(ctx) {
      if (ctx.minion.name === 'orchestrator') {
        assert.ok(ctx.minion.contacts?.includes(USER_CONTACT_ID), 'root starts connected to "user"');
        await ctx.invoke('org.spawn_team', {
          stepBack: true,
          sharedCapabilities: ['org.send'],
          members: [
            { name: 'worker-a', model: 'm', instructions: 'do work' },
            { name: 'liaison', model: 'm', instructions: 'reply to user', contacts: ['user'], waitFor: ['worker-a'] },
          ],
        });
        return { text: 'launched' };
      }
      if (ctx.minion.name === 'worker-a') {
        workerFinished = true;
        return { text: 'work done' };
      }
      if (ctx.minion.name === 'liaison') {
        const lastMsg = ctx.messages.at(-1)!;
        if (lastMsg.from === 'user') {
          responderGotFollowUp = true;
          await ctx.invoke('org.send', { toId: 'user', content: `Follow-up received: ${lastMsg.content}` });
          return { text: 'followed up' };
        }
        await ctx.invoke('org.send', { toId: 'user', content: 'Initial delivery from liaison' });
        return { text: 'delivered' };
      }
      return { text: 'ok' };
    },
  };

  const caps = createOrgCapabilities();
  assert.ok(!caps.some(c => c.name === 'org.complete' || c.name === 'org.ask_user'), 'legacy complete/ask_user removed from default org tools');

  const rt = new Runtime({
    workspace: process.cwd(),
    runner,
    capabilities: caps,
    telemetry: { emit: e => events.push(e) },
    persistState: s => { savedState = s; },
  });

  await rt.start({
    name: 'orchestrator',
    instructions: 'root',
    model: 'm',
    capabilities: caps.map(c => ({ name: c.name, delegable: true })),
    initialMessage: 'start task',
  });

  const first = await rt.run();
  assert.equal(first.status, 'completed');
  assert.equal(first.output, 'Initial delivery from liaison');
  assert.equal(workerFinished, true);
  assert.ok(events.some(e => e.type === 'user.message' && e.data?.content === 'Initial delivery from liaison'));

  // Hydrate from persisted state and continue: follow-up should route directly to liaison!
  assert.ok(savedState);
  const hydrated = Runtime.hydrate(savedState, {
    workspace: process.cwd(),
    runner,
    capabilities: caps,
  });
  const second = await hydrated.continueRun('thanks, one more tweak');
  assert.equal(second.status, 'completed');
  assert.equal(second.output, 'Follow-up received: thanks, one more tweak');
  assert.equal(responderGotFollowUp, true);
});

test('user-as-contact: rejects naming a minion "user" and blocks unconnected actors from sharing or messaging "user"', async () => {
  const caps = createOrgCapabilities();
  let deniedShare = false;
  let deniedSend = false;
  let rootStep = 0;

  const runner: Runner = {
    async run(ctx) {
      if (ctx.minion.name === 'orchestrator') {
        rootStep++;
        if (rootStep === 1) {
          await assert.rejects(
            ctx.invoke('org.spawn', { name: 'user', model: 'm', instructions: 'bad', capabilities: ['org.send'] }),
            /reserved/,
          );
          await ctx.invoke('org.spawn', {
            name: 'isolated',
            model: 'm',
            instructions: 'try unauthorized user contact',
            capabilities: [
              { name: 'org.send', delegable: true },
              { name: 'org.spawn', delegable: true },
            ],
            stepBack: false,
          });
          await ctx.invoke('org.wait', {});
          return { text: 'waiting' };
        }
        await ctx.invoke('org.send', { toId: 'user', content: 'guard verified' });
        return { text: 'done' };
      }
      if (ctx.minion.name === 'isolated') {
        try {
          await ctx.invoke('org.send', { toId: 'user', content: 'unauthorized' });
        } catch {
          deniedSend = true;
        }
        try {
          await ctx.invoke('org.spawn', { name: 'sub', model: 'm', instructions: 'x', capabilities: ['org.send'], contacts: ['user'] });
        } catch {
          deniedShare = true;
        }
        return { text: 'checked' };
      }
      return {};
    },
  };

  const rt = new Runtime({ workspace: process.cwd(), runner, capabilities: caps });
  await rt.start({
    name: 'orchestrator',
    instructions: 'root',
    model: 'm',
    capabilities: caps.map(c => ({ name: c.name, delegable: true })),
  });
  const res = await rt.run();
  assert.equal(res.status, 'completed');
  assert.equal(res.output, 'guard verified');
  assert.equal(deniedSend, true);
  assert.equal(deniedShare, true);
});
