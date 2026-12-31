import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseCliArgs } from '../../src/cli/args.js';
import { main } from '../../src/cli/index.js';
import { initialView } from '../../src/presentation/view/index.js';
import {
  createStyler,
  detectDroppedImagePath,
  formatAttachmentChip,
  hydrateFromState,
  parseAttachments,
  reduce,
  renderInlineItem,
  renderLiveRegion,
  resolveSkin,
  Store,
  stripAnsi,
} from '../../src/tui/index.js';
import { LineEditor } from '../../src/tui/term/keys.js';
import { renderChatPanel } from '../../src/tui/ui/chat-panel.js';
import { runTuiApp } from '../../src/tui/ui/controller.js';
import { runInlineApp } from '../../src/tui/ui/inline.js';
import type { RunSource } from '../../src/tui/source/types.js';
import type { AttachmentRef } from '../../src/core/types/index.js';

// Minimal valid 2x3 PNG (RGBA)
const PNG_2X3 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x03,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x56, 0x28, 0xb5, 0xbf,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54,
  0x78, 0x9c, 0x63, 0x60, 0x18, 0x05, 0xa3, 0x00, 0x01, 0x0e, 0x00, 0x01,
  0x4f, 0x05, 0xb8, 0x66,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

test('parseCliArgs supports repeatable --attach and CLI --attach stages metadata-only envelopes on run and resume', async t => {
  const parsed = parseCliArgs(['--attach', 'a.png', '--attach=b.jpg', 'Inspect UI'], '/ws');
  assert.deepEqual(parsed.attachPaths, ['a.png', 'b.jpg']);
  assert.deepEqual(parsed.positional, ['Inspect UI']);

  const resumeParsed = parseCliArgs(['resume', 'latest', '--attach', 'follow.png', 'Check diff'], '/ws');
  assert.equal(resumeParsed.mode, 'resume');
  assert.deepEqual(resumeParsed.attachPaths, ['follow.png']);
  assert.deepEqual(resumeParsed.positional, ['latest', 'Check diff']);

  const dir = await mkdtemp(join(tmpdir(), 'claw-cli-attach-'));
  const extDir = await mkdtemp(join(tmpdir(), 'claw-cli-attach-ext-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(extDir, { recursive: true, force: true });
  });

  const wsImage = join(dir, 'ui.png');
  const extImage = join(extDir, 'shot.png');
  await writeFile(wsImage, PNG_2X3);
  await writeFile(extImage, PNG_2X3);

  const wireMessages: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    wireMessages.push(body.messages);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: `call-${wireMessages.length}`,
            type: 'function',
            function: {
              name: 'send',
              arguments: JSON.stringify({ to: 'user', content: `Ack round ${wireMessages.length}` }),
            },
          }, {
            id: `sleep-${wireMessages.length}`,
            type: 'function',
            function: {
              name: 'sleep',
              arguments: '{}',
            },
          }],
        },
      }],
      usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    defaultModel: 'fast',
    models: { fast: { model: 'fixture', baseUrl: `http://127.0.0.1:${addr.port}/v1` } },
    snapshot: 'noop',
  }));

  // 1. Headless run with in-workspace + external --attach (and no positional goal text!)
  const code1 = await main(['--config', configPath, '--workspace', dir, '--plain', '--attach', wsImage, `--attach=${extImage}`], { isTTY: false });
  assert.equal(code1, 0);
  assert.equal(wireMessages.length, 1);
  const firstUserContent = String(wireMessages[0]?.find((m: any) => m.role === 'user')?.content ?? '');
  assert.match(firstUserContent, /\[Attachments\]/);
  assert.match(firstUserContent, /att:[a-f0-9]{16} "ui\.png" \(image\/png/);
  assert.match(firstUserContent, /att:[a-f0-9]{16} "shot\.png" \(image\/png/);
  assert.equal(firstUserContent.match(/read\(/g)?.length, 1);
  assert.doesNotMatch(firstUserContent, /attachment:\/\/|\[Attached image\]/);
  assert.doesNotMatch(firstUserContent, /data:image\//, 'initial user message must be lazy metadata, never eager base64');

  const latest = JSON.parse(await readFile(join(dir, '.clawminions', 'latest.json'), 'utf8'));
  const eventsRaw = await readFile(join(latest.directory, 'events.jsonl'), 'utf8');
  assert.doesNotMatch(eventsRaw, /data:image\//);

  // 2. Resume with --attach stages into continueRun
  const code2 = await main(['resume', 'latest', '--config', configPath, '--workspace', dir, '--plain', '--attach', extImage, 'Follow up'], { isTTY: false });
  assert.equal(code2, 0);
  assert.equal(wireMessages.length, 2);
  const secondPrompt = JSON.stringify(wireMessages[1]);
  assert.match(secondPrompt, /Follow up/);
  assert.match(secondPrompt, /att:[0-9a-f]{16}/);
  assert.match(secondPrompt, /\[Attachments\] read/);
});

test('shared view parseAttachments rejects data URLs and projects attachments across lifecycle, org send, and state hydration', () => {
  const cleaned = parseAttachments([
    { id: 'bad-1', kind: 'staged', uri: 'data:image/png;base64,AAAA', mime: 'image/png', bytes: 10 },
    { id: 'data:evil', kind: 'staged', uri: 'attachment://abc.png', mime: 'image/png', bytes: 10 },
    {
      id: 'ui.png',
      kind: 'workspace',
      uri: 'screens/ui.png',
      mime: 'image/png',
      bytes: 2048,
      width: 1280,
      height: 720,
      name: 'ui.png',
      caption: 'data:ignored-caption',
    },
  ]);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0]!.uri, 'screens/ui.png');
  assert.equal(cleaned[0]!.caption, undefined, 'data: prefix in caption must be stripped');

  const userAtt = {
    id: 'shot.png',
    kind: 'staged' as const,
    uri: 'attachment://' + 'a'.repeat(64) + '.png',
    mime: 'image/png',
    bytes: 86016,
    sha256: 'a'.repeat(64),
    width: 1280,
    height: 720,
    name: 'shot.png',
  };
  const peerAtt = {
    id: 'diff.png',
    kind: 'workspace' as const,
    uri: 'artifacts/diff.png',
    mime: 'image/png',
    bytes: 4096,
    width: 640,
    height: 480,
    name: 'diff.png',
  };

  const store = new Store({}, 0);
  store.apply({
    type: 'runtime.start',
    minionId: 'm0',
    data: { goal: 'Check screenshot', attachments: [userAtt] },
  });
  store.apply({
    type: 'minion.spawn',
    minionId: 'm0',
    model: 'fast',
    data: { parentId: null, name: 'orchestrator' },
  });
  store.apply({
    type: 'minion.spawn',
    minionId: 'm1',
    model: 'fast',
    data: { parentId: 'm0', name: 'reviewer' },
  });
  store.apply({
    type: 'mailbox.send',
    minionId: 'm0',
    data: { to: 'm1', content: 'Review this', attachments: [peerAtt] },
  });
  store.apply({
    type: 'mailbox.send',
    minionId: 'user',
    data: { to: 'm1', content: 'Side note', attachments: [userAtt] },
  });
  store.apply({
    type: 'user.resume',
    minionId: 'm0',
    data: { answer: 'One more screen', attachments: [userAtt] },
  });
  store.apply({
    type: 'user.message',
    minionId: 'm1',
    data: { content: 'Looks good', attachments: [peerAtt] },
  });
  store.flush();

  const items = store.getSnapshot().view.items;
  const userItems = items.filter(it => it.kind === 'user');
  assert.equal(userItems.length, 3);
  for (const u of userItems) {
    assert.equal(u.attachments?.length, 1);
    assert.equal(u.attachments?.[0]?.name, 'shot.png');
  }
  const peerMsg = items.find(it => it.kind === 'msg' && it.from === 'm0' && it.to === 'm1');
  assert.equal(peerMsg?.attachments?.[0]?.uri, 'artifacts/diff.png');
  const inboxMessage = items.find(it => (it.kind === 'msg' && it.to === 'user') && it.from === 'm1');
  assert.equal(inboxMessage?.attachments?.[0]?.uri, 'artifacts/diff.png');

  // State hydration restores userMessages[].attachments onto user-directed messages
  const hydrated = initialView();
  hydrateFromState(hydrated, {
    runId: 'run-hydrate-att',
    status: 'completed',
    goal: 'Check UI',
    output: 'Final visual report',
    minions: [
      { id: 'm0', parentId: null, name: 'orchestrator', model: 'fast', status: 'idle', summary: 'Final visual report' },
    ],
    userMessages: [
      { id: 'um-1', from: 'm0', to: 'user', content: 'Final visual report', timestamp: new Date().toISOString(), attachments: [peerAtt] },
    ],
  });
  const hydratedMessage = hydrated.items.find(it => (it.kind === 'msg' && it.to === 'user'));
  assert.equal(hydratedMessage?.attachments?.length, 1);
  assert.equal(hydratedMessage?.attachments?.[0]?.uri, 'artifacts/diff.png');

  // Direct reduce check
  reduce(hydrated, { type: 'user.message', minionId: 'm0', data: { content: 'Ping', attachments: [userAtt] } });
  assert.equal(hydrated.items.at(-1)?.attachments?.[0]?.name, 'shot.png');
});

test('TUI attachments: chip formatting, dropped path detection, rendering, and /attach + /paste interactive commands', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-tui-att-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const imgPath = join(dir, 'mockup.png');
  await writeFile(imgPath, PNG_2X3);

  const sampleAtt: AttachmentRef = {
    id: 'mockup.png',
    kind: 'workspace',
    uri: 'mockup.png',
    mime: 'image/png',
    bytes: 86016,
    sha256: 'b'.repeat(64),
    width: 1280,
    height: 720,
    name: 'mockup.png',
  };

  const sha256 = 'a'.repeat(64);
  const note: AttachmentRef = {
    id: `${sha256}.txt`, kind: 'staged', uri: `attachment://${sha256}.txt`,
    mime: 'text/plain', bytes: 54, sha256, name: 'notes.md',
  };

  assert.equal(formatAttachmentChip(sampleAtt, 0), '[image #1: mockup.png (1280x720, 84 KiB)]');
  assert.equal(formatAttachmentChip(note, 1), '[text #2: notes.md (54 B)]');
  assert.equal(detectDroppedImagePath(`"${imgPath}"`), imgPath);
  assert.equal(detectDroppedImagePath('mockup.png', dir), imgPath);
  assert.equal(detectDroppedImagePath('not-an-image.txt', dir), undefined);
  assert.equal(detectDroppedImagePath('missing.png', dir), undefined);

  // Pure renderers: renderInlineItem, renderLiveRegion, renderChatPanel
  const skin = resolveSkin({ theme: 'orange', language: 'en' }, { WT_SESSION: '1' });
  const st = createStyler(skin);
  const store = new Store({}, 0);
  store.apply({ type: 'runtime.start', minionId: 'm0', data: { goal: 'Inspect mockup', attachments: [sampleAtt] } });
  store.apply({ type: 'minion.spawn', minionId: 'm0', model: 'fast', data: { parentId: null, name: 'orchestrator' } });
  store.apply({ type: 'user.message', minionId: 'm0', data: { content: 'Annotated', attachments: [sampleAtt, note] } });
  store.flush();
  const view = store.getSnapshot().view;

  for (const item of view.items.filter(it => it.kind === 'user' || (it.kind === 'msg' && it.to === 'user'))) {
    const lines = renderInlineItem(item, view, skin, st, 90).map(stripAnsi).join('\n');
    assert.match(lines, /\[image #1: mockup\.png \(1280x720, 84 KiB\)\]/);
    if (item.kind === 'msg') assert.match(lines, /\[text #2: notes\.md \(54 B\)\]/);
  }

  const editor = new LineEditor();
  const live = renderLiveRegion(view, skin, st, 90, {
    editor,
    frame: 0,
    toast: '',
    ctrlCArmed: false,
    canStart: true,
    canReply: false,
    canNote: false,
    canFollowUp: false,
    pendingAttachments: [sampleAtt],
  });
  assert.match(live.lines.map(stripAnsi).join('\n'), /\[image #1: mockup\.png \(1280x720, 84 KiB\)\]/);

  const chatPanelText = renderChatPanel(view, 'root', 0, 'tree', true, skin, st, 0, 96, 24).lines.map(stripAnsi).join('\n');
  assert.match(chatPanelText, /\[image #1: mockup\.png \(1280x720, 84 KiB\)\]/);

  // Interactive runInlineApp: /attach <path>, /attach clear, /paste (injected clipboardReader), and Enter submission
  const stagedInputs: Array<{ path?: string; bytes?: Uint8Array; name?: string }> = [];
  const submittedGoals: Array<{ goal: string; attachments?: AttachmentRef[] }> = [];
  let stageCounter = 0;

  const fakeSource: RunSource = {
    label: 'test-att',
    workspace: dir,
    async start() {},
    stop() {},
    async stageAttachment(input) {
      stagedInputs.push(input);
      if (input.path === note.uri) return note;
      stageCounter++;
      const name = input.name ?? 'mockup.png';
      return {
        id: `${stageCounter}-${name}`,
        kind: 'staged',
        uri: `attachment://${String(stageCounter).padStart(64, '0')}.png`,
        mime: 'image/png',
        bytes: input.bytes?.byteLength ?? PNG_2X3.byteLength,
        sha256: String(stageCounter).padStart(64, '0'),
        width: 2,
        height: 3,
        name,
      };
    },
    async startGoal(goal, attachments) {
      submittedGoals.push({ goal, attachments });
    },
  };

  const fakeIn = new PassThrough() as unknown as NodeJS.ReadStream;
  (fakeIn as unknown as { isTTY: boolean }).isTTY = false;
  let capturedOut = '';
  const fakeOut = new Writable({
    write(chunk, _enc, cb) {
      capturedOut += chunk.toString('utf8');
      cb();
    },
  }) as unknown as NodeJS.WriteStream;
  (fakeOut as unknown as { isTTY: boolean; columns: number; rows: number }).isTTY = true;
  (fakeOut as unknown as { columns: number }).columns = 100;
  (fakeOut as unknown as { rows: number }).rows = 30;

  const idleStore = new Store({}, 0);
  const appPromise = runInlineApp({
    store: idleStore,
    source: fakeSource,
    initialSkin: skin,
    persist: false,
    io: { stdin: fakeIn, stdout: fakeOut },
    clipboardReader: async () => ({ bytes: new Uint8Array(PNG_2X3), name: 'clipboard.png', mime: 'image/png' }),
  });

  const sendLine = async (line: string) => {
    fakeIn.write(line + '\r');
    await new Promise(r => setTimeout(r, 35));
  };

  await new Promise(r => setTimeout(r, 25));
  await sendLine(`/attach "${imgPath}"`);
  assert.equal(stagedInputs.length, 1);
  assert.equal(stagedInputs[0]!.path, imgPath);

  await sendLine('/attach clear');
  await sendLine('/paste');
  assert.equal(stagedInputs.length, 2);
  assert.equal(stagedInputs[1]!.name, 'clipboard.png');

  await sendLine('Review pasted screenshot');
  assert.equal(submittedGoals.length, 1);
  assert.equal(submittedGoals[0]!.goal, 'Review pasted screenshot');
  assert.equal(submittedGoals[0]!.attachments?.length, 1);
  assert.equal(submittedGoals[0]!.attachments?.[0]?.name, 'clipboard.png');

  // A rejected follow-up rolls back only the submitted draft. Enter retries with the same staged image.
  fakeSource.followUp = async (goal, attachments) => {
    submittedGoals.push({ goal, attachments });
    if (submittedGoals.length === 2) throw new Error('Turn budget already exhausted');
  };
  idleStore.apply({ type: 'runtime.stop', data: { reason: 'maxTurns' } });
  await sendLine('/paste');
  await sendLine('Retry with more turns');
  assert.match(stripAnsi(capturedOut), /Turn budget already exhausted/);
  assert.equal(submittedGoals[1]?.attachments?.[0]?.name, 'clipboard.png');
  await sendLine('');
  assert.deepEqual(submittedGoals[2], submittedGoals[1]);
  assert.equal(submittedGoals[2]?.goal, 'Retry with more turns');
  await sendLine('Done');
  assert.deepEqual(submittedGoals[3], { goal: 'Done', attachments: undefined });
  await sendLine(`/attach ${note.uri}`);
  await sendLine('');
  assert.deepEqual(submittedGoals[4], { goal: '[Attachments]', attachments: [note] });

  const newGoals: typeof submittedGoals = [];
  fakeSource.startNewSession = async (goal, attachments) => {
    newGoals.push({ goal: goal ?? '', attachments });
    if (newGoals.length === 1) throw new Error('Cannot open a new session');
  };
  await sendLine('/paste');
  await sendLine('/new fresh');
  await sendLine('');
  assert.equal(newGoals[0]?.goal, 'fresh');
  assert.equal(newGoals[0]?.attachments?.[0]?.name, 'clipboard.png');
  assert.deepEqual(newGoals[1], newGoals[0], 'retry runs /new, not a normal prompt');
  await sendLine('/quit');
  await appPromise;
  assert.match(stripAnsi(capturedOut), /clipboard\.png/);

  // Test the alternate-screen composer as well: reject an answer and retry with the same attachment.
  const answers: typeof submittedGoals = [];
  fakeSource.reply = async (goal, attachments) => {
    answers.push({ goal, attachments });
    if (answers.length === 1) throw new Error('Answer rejected');
  };
  idleStore.apply({ type: 'user.question', minionId: 'member', data: { question: 'Which one?' } });
  idleStore.flush();
  fakeIn.resume(); // Embedded dashboards inherit their parent's flowing input stream.
  const dashboard = runTuiApp({
    store: idleStore, source: fakeSource, initialSkin: skin, embedded: true,
    io: { stdin: fakeIn, stdout: fakeOut },
    clipboardReader: async () => ({ bytes: new Uint8Array(PNG_2X3), name: 'answer.png', mime: 'image/png' }),
  });
  await sendLine('/paste');
  await sendLine('This one');
  await sendLine('');
  await sendLine('/paste');
  await sendLine(`/attach ${note.uri}`);
  await sendLine('');
  fakeIn.write('\x03');
  await dashboard;
  assert.match(stripAnsi(capturedOut), /Answer rejected/);
  assert.equal(answers[0]?.goal, 'This one');
  assert.equal(answers[0]?.attachments?.[0]?.name, 'answer.png');
  assert.deepEqual(answers[1], answers[0]);
  assert.equal(answers[2]?.goal, '[Attachments]');
  assert.deepEqual(answers[2]?.attachments?.map(att => att.mime), ['image/png', 'text/plain']);
});
