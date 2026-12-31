import test from 'node:test';
import assert from 'node:assert/strict';
import { Runtime, USER_CONTACT_ID } from '../../src/core/runtime/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import type { JsonObject, Runner, RuntimeEvent } from '../../src/core/types/index.js';

test('user-as-contact: peer crew shares "user" contact, completes naturally on idle without cancelling peers, and routes explicitly targeted follow-ups back to responder', async () => {
  const events: RuntimeEvent[] = [];
  let savedState: JsonObject | undefined;
  let workerFinished = false;
  let responderGotFollowUp = false;

  const runner: Runner = {
    async run(ctx) {
      if (ctx.minion.name === 'orchestrator') {
        assert.ok(ctx.minion.contacts?.includes(USER_CONTACT_ID), 'root starts connected to "user"');
        await ctx.invoke('org.hire', {
          stepBack: true,
          sharedCapabilities: ['org.send', 'sleep'],
          members: [
            { name: 'worker-a', model: 'm', instructions: 'do work' },
            { name: 'liaison', model: 'm', instructions: 'reply to user', contacts: ['user'], waitFor: ['worker-a'] },
          ],
        });
        return { text: 'launched' };
      }
      if (ctx.minion.name === 'worker-a') {
        workerFinished = true;
        await ctx.invoke('sleep', {});
        return { text: 'work done' };
      }
      if (ctx.minion.name === 'liaison') {
        const lastMsg = ctx.messages.at(-1)!;
        if (lastMsg.from === 'user') {
          responderGotFollowUp = true;
          await ctx.invoke('org.send', { to: 'user', content: `Follow-up received: ${lastMsg.content}` });
          await ctx.invoke('sleep', {});
          return { text: 'followed up' };
        }
        await ctx.invoke('org.send', { to: 'user', content: 'Initial delivery from liaison' });
        await ctx.invoke('sleep', {});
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

  // Hydrate and explicitly target liaison; untargeted follow-ups default to root.
  assert.ok(savedState);
  const hydrated = Runtime.hydrate(savedState, {
    workspace: process.cwd(),
    runner,
    capabilities: caps,
  });
  const second = await hydrated.continueRun('thanks, one more tweak', { targetId: hydrated.get('liaison').id });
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
            ctx.invoke('org.hire', { members: [{ name: 'user', model: 'm', instructions: 'bad', capabilities: ['org.send'] }] }),
            /reserved/,
          );
          await ctx.invoke('org.hire', { members: [{
            name: 'isolated',
            model: 'm',
            instructions: 'try unauthorized user contact',
            capabilities: [
              { name: 'org.send', delegable: true },
              { name: 'org.hire', delegable: true },
              { name: 'sleep', delegable: false },
            ],
          }] });
          await ctx.invoke('org.wait', {});
          return { text: 'waiting' };
        }
        await ctx.invoke('org.send', { to: 'user', content: 'guard verified' });
        await ctx.invoke('sleep', {});
        return { text: 'done' };
      }
      if (ctx.minion.name === 'isolated') {
        try {
          await ctx.invoke('org.send', { to: 'user', content: 'unauthorized' });
        } catch {
          deniedSend = true;
        }
        try {
          await ctx.invoke('org.hire', { members: [{ name: 'sub', model: 'm', instructions: 'x', capabilities: ['org.send'], contacts: ['user'] }] });
        } catch {
          deniedShare = true;
        }
        await ctx.invoke('sleep', {});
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

test('contact replacement keeps the root return path; member group delivery is atomic across user and peers', async () => {
  const capabilities = createOrgCapabilities();
  const events: RuntimeEvent[] = [];
  const rt = new Runtime({ workspace: '.', capabilities, runner: { async run() { return {}; } },
    telemetry: { emit: event => { events.push(event); } } });
  const root = await rt.start({ name: 'lead', model: 'm', instructions: 'lead',
    capabilities: capabilities.map(c => ({ name: c.name, delegable: true })) });
  const member = await rt.spawn(root.id, { name: 'member', model: 'm', instructions: 'work', start: 'standby',
    capabilities: ['send', 'configure'].map(name => ({ name, delegable: false })) });
  const lead = await rt.configure(root.id, root.id, { contacts: [] });
  assert.deepEqual(new Set(lead.contacts), new Set([member.id, 'user']));
  await assert.rejects(rt.configure(member.id, member.id, { contacts: ['user'] }), /cannot delegate/);
  await rt.configure(root.id, member.id, { contacts: ['user'] });
  const delivered = () => events.filter(e => e.type === 'mailbox.send' && e.minionId === member.id).map(e => e.data?.to);
  assert.throws(() => rt.sendMany(member.id, ['user', 'missing'], 'bad'), /Unknown minion/);
  assert.deepEqual(rt.getUserMessages(), []);
  rt.sendMany(member.id, ['user', root.id, 'lead', 'user'], 'shared');
  assert.deepEqual(delivered(), ['user', root.id]);
  await rt.configure(root.id, member.id, { contacts: [] });
  assert.throws(() => rt.sendMany(member.id, ['lead', 'user'], 'bad'), /not connected/);
  assert.deepEqual(delivered(), ['user', root.id]);
  assert.deepEqual(rt.getUserMessages().map(m => [m.from, m.content]), [[member.id, 'shared']]);
});

test('continueRun targets only the selected warm member, including root, in completed/stopped and hydrated runs', async () => {
  for (const phase of ['completed', 'stopped'] as const) {
    for (const hydrate of [false, true]) {
      const caps = createOrgCapabilities();
      const deliveries: Array<{ id: string; content: string }> = [];
      const events: RuntimeEvent[] = [];
      let savedState: JsonObject = {};
      let runtime!: Runtime;
      const runner: Runner = {
        async run(ctx) {
          const message = ctx.messages.at(-1)!;
          if (message.content === 'boot') {
            await ctx.invoke('org.hire', {
              sharedCapabilities: ['org.send', 'sleep'],
              members: ['recipient', 'bystander'].map(name => ({
                name, model: 'm', instructions: 'stand by', start: 'standby',
              })),
            });
            await ctx.invoke('org.send', { to: 'user', content: 'ready' });
            if (phase === 'stopped') {
              ctx.checkpoint?.([{ role: 'user', content: 'boot', source: { id: message.id, from: message.from } }]);
              runtime.stop('test checkpoint');
              return {};
            }
          } else {
            assert.ok(ctx.minion.contacts?.includes(USER_CONTACT_ID), 'runner sees the return contact');
            deliveries.push({ id: ctx.minion.id, content: message.content });
            await ctx.invoke('org.send', { to: 'user', content: `${ctx.minion.name}: ${message.content}` });
          }
          await ctx.invoke('sleep', {});
          return {};
        },
      };
      const options = {
        workspace: process.cwd(), runner, capabilities: caps,
        telemetry: { emit: (event: RuntimeEvent) => events.push(event) },
        persistState: (state: JsonObject) => { savedState = state; },
      };
      runtime = new Runtime(options);
      await runtime.start({
        name: 'orchestrator', instructions: 'root', model: 'm', initialMessage: 'boot',
        capabilities: caps.map(c => ({ name: c.name, delegable: true })),
      });
      assert.equal((await runtime.run()).status, phase);
      const initialCheckpoint = savedState;
      if (hydrate) runtime = Runtime.hydrate(initialCheckpoint, options);
      const rootId = runtime.rootId;
      const recipientId = runtime.list().find(m => m.name === 'recipient')!.id;
      assert.ok(!runtime.list().find(m => m.id === recipientId)!.contacts?.includes(USER_CONTACT_ID));
      events.length = 0;
      // An interrupted, checkpointed root has unfinished work even without queued mail.
      const direct = await runtime.continueRun('direct message', {
        targetId: recipientId, ...(phase === 'stopped' ? { onlyTarget: true } : {}),
      });
      assert.equal(direct.output, 'recipient: direct message');
      assert.deepEqual(deliveries, [{ id: recipientId, content: 'direct message' }]);
      assert.equal(events.filter(e => e.type === 'mailbox.connect' && e.minionId === recipientId).length, 1);
      assert.ok(!runtime.list().find(m => m.name === 'bystander')!.contacts?.includes(USER_CONTACT_ID));
      assert.ok((savedState.minions as Array<{ id: string; contacts?: string[] }>).find(m => m.id === recipientId)!.contacts?.includes(USER_CONTACT_ID));
      if (hydrate) runtime = Runtime.hydrate(savedState, options);
      assert.ok(events.filter(e => e.type === 'runtime.start' || e.type === 'runtime.resume').every(e => e.minionId === recipientId));
      assert.deepEqual(events.filter(e => e.type === 'minion.wake').map(e => e.minionId), [recipientId]);
      assert.equal((await runtime.continueRun('default reply')).output, 'orchestrator: default reply', 'omitting target always selects root');
      assert.equal((await runtime.continueRun('root message', { targetId: rootId })).output, 'orchestrator: root message', 'explicit root must override the last responder');
      assert.deepEqual(deliveries.map(d => d.id), [recipientId, rootId, rootId]);
      if (hydrate) runtime = Runtime.hydrate(initialCheckpoint, options);
      events.length = 0;
      const image = { id: 'pic', kind: 'workspace' as const, uri: 'pic.png', mime: 'image/png', bytes: 42, sha256: 'a'.repeat(64) };
      await runtime.continueRun('', { targetIds: ['recipient', recipientId, rootId], onlyTarget: true, attachments: [image] });
      assert.deepEqual(events.filter(e => e.type === 'runtime.start' || e.type === 'runtime.resume').map(e => e.minionId), [recipientId, recipientId]);
      assert.equal(events.find(e => e.type === 'runtime.resume')?.data?.fromStatus, hydrate ? phase : 'completed');
      const mail = events.filter(e => e.type === 'mailbox.send' && e.minionId === USER_CONTACT_ID);
      assert.deepEqual(mail.map(e => e.data?.to), [recipientId, rootId]);
      for (const e of mail) {
        assert.equal(e.data?.content, '[Attached image]');
        assert.deepEqual(e.data?.attachments, [image]);
      }
      assert.ok(!runtime.get('bystander').contacts?.includes(USER_CONTACT_ID));
    }
  }
});

test('attachment-only mail distinguishes images from text and mixed attachments in both directions', async () => {
  const image = { id: 'pic', kind: 'workspace' as const, uri: 'pic.png', mime: 'image/png', bytes: 42, sha256: 'a'.repeat(64) };
  const text = { ...image, id: 'note', uri: 'note.txt', mime: 'text/plain', sha256: 'b'.repeat(64) };
  const deliveries: string[] = [];
  const runtime = new Runtime({
    workspace: '.', capabilities: createOrgCapabilities(),
    runner: { async run(ctx) {
      deliveries.push(...ctx.messages.map(m => m.content));
      await ctx.invoke('sleep', {});
      return {};
    } },
  });
  const root = await runtime.start({ name: 'root', instructions: 'test', model: 'm', capabilities: [{ name: 'send', delegable: false }, { name: 'sleep', delegable: false }] }, { attachments: [text] });
  runtime.sendFromUser('', root.id, [image]);
  runtime.sendFromUser(' ', root.id, [text]);
  runtime.sendMany(root.id, [root.id, 'user'], '  ', undefined, { attachments: [image, text] });
  runtime.send(root.id, 'user', '', undefined, { attachments: [image] });
  assert.deepEqual(runtime.getUserMessages().map(m => m.content), ['[Attachments]', '[Attached image]']);
  assert.equal((await runtime.run()).status, 'completed');
  assert.equal((await runtime.continueRun('', { attachments: [image, text] })).status, 'completed');
  assert.deepEqual(deliveries, ['[Attachments]', '[Attached image]', '[Attachments]', '[Attachments]', '[Attachments]']);
});

test('continueRun rejects unknown/retired targets before changing the run', async () => {
  const caps = createOrgCapabilities();
  let savedState: JsonObject = {};
  let runtime!: Runtime;
  const runner: Runner = {
    async run(ctx) {
      if (ctx.messages.some(m => m.content === 'boot')) {
        const retired = await runtime.spawn(ctx.minion.id, {
          name: 'retired-member', instructions: 'retire', model: 'm', capabilities: [], start: 'standby',
        });
        await runtime.retire(ctx.minion.id, retired.id);
        ctx.emit({ type: 'model.complete', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } });
      }
      await ctx.invoke('org.send', { to: 'user', content: 'ready' });
      await ctx.invoke('sleep', {});
      return {};
    },
  };
  const options = { workspace: process.cwd(), runner, capabilities: caps, limits: { maxTokens: 20 }, persistState: (state: JsonObject) => { savedState = state; } };
  runtime = new Runtime(options);
  await runtime.start({ name: 'orchestrator', instructions: 'root', model: 'm', initialMessage: 'boot', capabilities: caps.map(c => ({ name: c.name, delegable: true })) });
  assert.equal((await runtime.run()).status, 'completed');
  const checkpoint = structuredClone(savedState);
  const limits = runtime.getLimits();
  await assert.rejects(runtime.continueRun('lost?', { targetId: 'missing', maxTokens: 200 }), /Unknown minion/);
  await assert.rejects(runtime.continueRun('lost?', { targetId: 'minion-1', maxTokens: 200 }), /Minion is retired/);
  await assert.rejects(runtime.continueRun('lost?', { targetIds: ['orchestrator', 'missing'], maxTokens: 200 }), /Unknown minion/);
  await assert.rejects(runtime.continueRun('lost?', { targetIds: ['orchestrator', 'minion-1'], maxTokens: 200 }), /Minion is retired/);
  await assert.rejects(runtime.continueRun('lost?', { targetIds: [] }), /non-empty array/);
  await assert.rejects(runtime.continueRun('lost?', { targetId: 'orchestrator', targetIds: ['orchestrator'] }), /mutually exclusive/);
  assert.deepEqual(runtime.getLimits(), limits);
  assert.deepEqual(savedState, checkpoint);
});

test('running user messages establish a persistent return contact only for recipients without granting tools', async () => {
  const caps = createOrgCapabilities();
  const events: RuntimeEvent[] = [];
  let savedState: JsonObject = {};
  const deliveries: string[] = [];
  let runtime!: Runtime;
  const runner: Runner = {
    async run(ctx) {
      if (ctx.minion.name === 'orchestrator') {
        await ctx.invoke('org.hire', {
          sharedCapabilities: ['org.send', 'sleep'],
          members: ['recipient', 'bystander'].map(name => ({
            name, model: 'm', instructions: 'stand by', start: 'standby',
          })),
        });
        await ctx.invoke('org.hire', { members: [{
          name: 'no-send', model: 'm', instructions: 'stand by', start: 'standby', capabilities: ['sleep'],
        }] });
        const recipient = runtime.list().find(m => m.name === 'recipient')!;
        const noSend = runtime.list().find(m => m.name === 'no-send')!;
        assert.ok(!recipient.contacts?.includes(USER_CONTACT_ID));
        assert.throws(() => runtime.sendFromUser('invalid', [recipient.id, 'missing']), /Unknown minion/);
        assert.throws(() => runtime.sendFromUser('invalid', []), /non-empty array/);
        assert.ok(!runtime.get(recipient.id).contacts?.includes(USER_CONTACT_ID));
        assert.equal(runtime.sendFromUser('first', recipient.id).to, recipient.id);
        const image = { id: 'pic', kind: 'workspace' as const, uri: 'pic.png', mime: 'image/png', bytes: 42, sha256: 'a'.repeat(64) };
        const messages = runtime.sendFromUser('second', [noSend.id, recipient.id, 'recipient', noSend.id], [image]);
        assert.deepEqual(messages.map(m => m.to), [noSend.id, recipient.id]);
        assert.notEqual(messages[0]!.id, messages[1]!.id);
        assert.notEqual(messages[0]!.attachments![0], messages[1]!.attachments![0]);
        image.uri = 'changed.png';
        await ctx.invoke('sleep', {});
        return {};
      }
      assert.ok(ctx.minion.contacts?.includes(USER_CONTACT_ID), 'runner sees contact before processing the message');
      const second = ctx.messages.find(m => m.content === 'second');
      if (second) assert.equal(second.attachments?.[0]?.uri, 'pic.png');
      if (ctx.minion.name === 'no-send') {
        await assert.rejects(ctx.invoke('org.send', { to: 'user', content: 'forbidden' }), /Capability not held/);
        await ctx.invoke('sleep', {});
        return {};
      }
      assert.equal(ctx.minion.name, 'recipient', 'unaddressed bystander must remain asleep');
      for (const message of ctx.messages.filter(m => m.from === USER_CONTACT_ID)) {
        deliveries.push(message.content);
        await ctx.invoke('org.send', { to: 'user', content: `reply: ${message.content}` });
      }
      await ctx.invoke('sleep', {});
      return {};
    },
  };
  const options = {
    workspace: process.cwd(), runner, capabilities: caps,
    telemetry: { emit: (event: RuntimeEvent) => events.push(event) },
    persistState: (state: JsonObject) => { savedState = state; },
  };
  runtime = new Runtime(options);
  await runtime.start({
    name: 'orchestrator', instructions: 'root', model: 'm', initialMessage: 'boot',
    capabilities: caps.map(c => ({ name: c.name, delegable: true })),
  });
  assert.equal((await runtime.run()).status, 'completed');
  assert.deepEqual(deliveries, ['first', 'second']);
  const recipientId = runtime.list().find(m => m.name === 'recipient')!.id;
  assert.equal(events.filter(e => e.type === 'mailbox.connect' && e.minionId === recipientId).length, 1, 'repeated messages connect idempotently');
  for (const content of ['reply: first', 'reply: second']) {
    assert.ok(events.some(e => e.type === 'user.message' && e.data?.content === content));
  }
  assert.ok(!runtime.list().find(m => m.name === 'bystander')!.contacts?.includes(USER_CONTACT_ID));
  runtime = Runtime.hydrate(savedState, options);
  assert.ok(runtime.list().find(m => m.id === recipientId)!.contacts?.includes(USER_CONTACT_ID));
  assert.ok(!runtime.list().find(m => m.name === 'bystander')!.contacts?.includes(USER_CONTACT_ID));
  const connectionCount = events.filter(e => e.type === 'mailbox.connect').length;
  assert.equal((await runtime.continueRun('after reload', { targetId: recipientId })).output, 'reply: after reload');
  assert.equal(events.filter(e => e.type === 'mailbox.connect').length, connectionCount, 'hydration preserves the return path');
});
