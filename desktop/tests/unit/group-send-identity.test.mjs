// Run with: node --test desktop/tests/unit/group-send-identity.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from '../helpers/bundle.mjs';

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const scratch = await mkdtemp(join(tmpdir(), 'claw-group-send-'));
test.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
const entry = join(scratch, 'frontend.mjs');
await build({
  stdin: {
    contents: `export { buildRoomFeed } from '@claw-web/lib/chatModel';
      export { tokenizeMentions, buildMemberIdentities, getViewIdentities } from '@claw-web/lib/mentions';
      export { ChatPane } from './src/features/chat/ChatPane';
      export { createDraftSessions, formatDraftPreview } from './src/features/chat/roomDrafts';
      export { mergeAttachments } from './src/features/chat/useComposerFiles';
      export { stripPreviewFields } from './src/features/chat/ChatComposer';
      export { previewKey, readPreview, rememberPreview } from './src/ui/attachmentPreview';
      export { ensureMember, initialView } from '../src/presentation/view/index';
      export { createElement } from 'react';
      export { renderToStaticMarkup } from 'react-dom/server';`,
    resolveDir: desktopDir, loader: 'tsx',
  },
  tsconfig: join(desktopDir, 'tsconfig.json'),
  bundle: true, platform: 'node', format: 'esm', outfile: entry,
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'silent',
});
const {
  buildRoomFeed, tokenizeMentions, buildMemberIdentities, getViewIdentities,
  ChatPane, createDraftSessions, ensureMember, initialView, createElement, renderToStaticMarkup,
  formatDraftPreview, mergeAttachments, stripPreviewFields, previewKey, readPreview, rememberPreview,
} = await import(pathToFileURL(entry).href);

function makeView() {
  const view = initialView();
  view.runId = 'run-broadcast';
  view.status = 'running';
  Object.assign(ensureMember(view, 'minion-0', 1000), { name: 'orchestrator', status: 'idle' });
  Object.assign(ensureMember(view, 'minion-1', 1000), { name: 'nav', parentId: 'minion-0', status: 'idle' });
  Object.assign(ensureMember(view, 'minion-2', 1000), { name: 'theme', parentId: 'minion-0', status: 'idle' });
  view.items = [
    { seq: 1, at: 10_000, kind: 'user', from: 'user', to: 'minion-1', text: '请同步进度' },
    { seq: 2, at: 10_000, kind: 'user', from: 'user', to: 'minion-2', text: '请同步进度' },
    { seq: 3, at: 12_000, kind: 'msg', from: 'minion-0', to: 'minion-1', text: '请 @nav 和 @theme 检查' },
    { seq: 4, at: 12_000, kind: 'msg', from: 'minion-0', to: 'minion-2', text: '请 @nav 和 @theme 检查' },
  ];
  view.seq = 4;
  return view;
}

test('consecutive multi-recipient user and agent sends merge into one feed entry with ordered recipients', () => {
  const view = makeView();
  const team = buildRoomFeed(view, 'team');
  assert.equal(team.length, 2);
  assert.deepEqual(team[0].mergedTo, ['minion-1', 'minion-2']);
  assert.deepEqual(team[0].mergedSeqs, [1, 2]);
  assert.equal(team[0].item.seq, 1);
  assert.deepEqual(team[1].mergedTo, ['minion-1', 'minion-2']);
  assert.deepEqual(team[1].mergedSeqs, [3, 4]);

  // Group-send is merged in the shared inbox as well, but stays single-recipient inside a member room.
  const dm = buildRoomFeed(view, 'dm');
  assert.equal(dm.length, 1);
  assert.deepEqual(dm[0].mergedTo, ['minion-1', 'minion-2']);
  const member = buildRoomFeed(view, 'member:minion-1');
  assert.equal(member.length, 2);
  assert.equal(member.every(entry => entry.mergedTo === undefined), true);

  // Member filtering narrows each merged entry to the single visible recipient instead of leaking others.
  const filtered = buildRoomFeed(view, 'team', { memberFilter: 'minion-2' });
  assert.equal(filtered.length, 2);
  assert.equal(filtered.every(entry => entry.mergedTo === undefined), true);
  assert.deepEqual(filtered.map(entry => entry.item.seq), [2, 4]);
});

test('only adjacent same-content distinct-recipient broadcasts inside the batch window merge', () => {
  const view = makeView();
  view.items = [
    { seq: 10, at: 20_000, kind: 'user', from: 'user', to: 'minion-1', text: 'A' },
    { seq: 11, at: 20_000, kind: 'user', from: 'user', to: 'minion-2', text: 'B' },
    { seq: 12, at: 20_100, kind: 'user', from: 'user', to: 'minion-1', text: 'B' },
    { seq: 13, at: 30_000, kind: 'user', from: 'user', to: 'minion-2', text: 'B' },
    { seq: 14, at: 30_100, kind: 'user', from: 'user', to: 'minion-2', text: 'B' },
  ];
  view.seq = 14;
  const feed = buildRoomFeed(view, 'team');
  assert.equal(feed.length, 4);
  assert.equal(feed[0].mergedTo, undefined);
  assert.deepEqual(feed[1].mergedTo, ['minion-2', 'minion-1']);
  assert.equal(feed[2].mergedTo, undefined);
  assert.equal(feed[3].mergedTo, undefined);
});

test('mention tokenizer upgrades known @aliases only and ignores emails, unknown handles and code', () => {
  const identities = [
    { id: 'user', label: '你', aliases: ['user', 'you', '你'], face: '', cls: 'ayou', color: 'var(--y)', isUser: true },
    { id: 'minion-0', label: '领队', aliases: ['root', 'orchestrator', '领队', 'minion-0'], face: '◕ᴗ◕', cls: 'aroot', color: 'var(--y)', isRoot: true },
    { id: 'minion-1', label: 'nav', aliases: ['nav', 'minion-1'], face: 'ᵔᴥᵔ', cls: 'a0', color: 'var(--p)' },
    { id: 'minion-2', label: 'theme', aliases: ['theme', 'minion-2'], face: '•ᴗ•', cls: 'a1', color: 'var(--b2)' },
  ];
  const parts = tokenizeMentions('请 @nav、@Theme 和 @领队 看下，抄送 @nobody 与 a@nav.com，别匹配 @navigation', identities);
  const mentions = parts.filter(part => part.type === 'mention').map(part => `${part.text}=>${part.identity.id}`);
  assert.deepEqual(mentions, ['@nav=>minion-1', '@Theme=>minion-2', '@领队=>minion-0']);
  assert.equal(parts.map(part => part.text ?? '').join(''), '请 @nav、@Theme 和 @领队 看下，抄送 @nobody 与 a@nav.com，别匹配 @navigation');

  // Full-width @ is accepted too.
  const wide = tokenizeMentions('＠theme 请处理', identities);
  assert.equal(wide.some(part => part.type === 'mention' && part.identity.id === 'minion-2'), true);
});

test('view identity directory resolves named members, root labels and the user with stable references', () => {
  const view = makeView();
  const identities = getViewIdentities(view);
  assert.equal(identities[0].id, 'user');
  const nav = identities.find(identity => identity.id === 'minion-1');
  const theme = identities.find(identity => identity.id === 'minion-2');
  const root = identities.find(identity => identity.id === 'minion-0');
  assert.equal(nav.label, 'nav');
  assert.equal(nav.aliases.includes('nav'), true);
  assert.equal(theme.cls !== nav.cls, true);
  assert.equal(root.isRoot, true);
  assert.equal(root.aliases.some(alias => alias.toLowerCase() === 'root'), true);
  assert.equal(getViewIdentities(view), identities);
  assert.equal(buildMemberIdentities(view).length, 4);
});

test('desktop team chat merges group sends and renders recipient / @mention / quote identity chips', () => {
  const view = makeView();
  view.items.push({ seq: 5, at: 14_000, kind: 'msg', from: 'minion-1', to: 'user', text: '@theme 请把 @minion-0 的方案同步给 @你' });
  view.seq = 5;
  const html = renderToStaticMarkup(createElement(ChatPane, {
    view, room: 'team', touchedFiles: [], frame: 0,
    roomDrafts: createDraftSessions()('workspace', view.runId),
    nowMs: Date.now(), workspacePath: 'workspace', profiles: [], recentRuns: [],
    limits: {}, resources: null, pluginCommands: [], tauriAvailable: true,
  }));
  // Two merged broadcasts render once each (user + lead), then one agent reply.
  assert.equal((html.match(/class="chat-msg (?:is-user|is-agent)/g) ?? []).length, 3);
  assert.equal((html.match(/请同步进度/g) ?? []).length, 1);
  assert.equal((html.match(/检查/g) ?? []).length, 1);
  assert.match(html, /chat-msg-recipients/);
  assert.match(html, /chat-msg-recipient/);
  assert.match(html, /class="id-chip[^"]*mention-chip/);
  assert.match(html, /@nav<\/span>/);
  assert.match(html, /@theme<\/span>/);
  // Raw member IDs and role aliases resolve to the display label in the chip.
  assert.equal((html.match(/@领队<\/span>/g) ?? []).length, 2); // Message mention and compact recipient.
  assert.match(html, /@你<\/span>/);
  assert.match(html, /style="--id-color:var\(--b2\)"/);
  // The compact recipient keeps its identity chip and a full accessible destination.
  assert.match(html, /class="id-chip[^"]*composer-recipient-chip/);
  assert.match(html, /aria-label="发给 领队"/);
  assert.doesNotMatch(html, /recipient-count/);
});

function renderChat(view, room, overrides = {}) {
  return renderToStaticMarkup(createElement(ChatPane, {
    view, room, touchedFiles: [], revision: 0, seenSeq: view.seq,
    roomDrafts: createDraftSessions()('workspace', view.runId),
    workspacePath: 'workspace', profiles: [], recentRuns: [],
    limits: {}, resources: null, pluginCommands: [], tauriAvailable: true,
    ...overrides,
  }));
}

test('attachment cards separate quoting text from forwarding metadata, including attachment-only messages', () => {
  const view = makeView();
  const sha256 = 'd'.repeat(64);
  const file = { id: `${sha256}.txt`, kind: 'staged', uri: `attachment://${sha256}.txt`, name: 'notes.md', mime: 'text/plain', bytes: 13, sha256 };
  view.items = [{ seq: 1, at: 10_000, kind: 'msg', from: 'minion-0', to: 'user', text: '', attachments: [file] }];
  view.seq = 1;
  const html = renderChat(view, 'dm');
  assert.match(html, /class="msg-att-card is-file"/);
  assert.match(html, /notes\.md/);
  assert.match(html, /aria-label="引用文字"/);
  assert.match(html, /aria-label="转发附件"/);
  assert.doesNotMatch(html, /class="msg-att-thumb"/);
  assert.equal(formatDraftPreview({ text: '', attachments: [file] }, false), '[附件]');
});

test('attachment batches dedupe exact versions, preserve the existing preview and reject overflow atomically', () => {
  const original = { kind: 'workspace', uri: 'art/pic.png', id: 'pic.png', mime: 'image/png', sha256: 'a'.repeat(64), bytes: 8 };
  const updated = { ...original, sha256: 'b'.repeat(64) };
  const pending = [{ ...original, previewUrl: 'blob:local' }];
  const merged = mergeAttachments(pending, [original, updated, updated]);
  assert.equal(merged[0], pending[0]);
  assert.deepEqual(stripPreviewFields(merged), [original, updated]);
  let error;
  assert.equal(mergeAttachments(pending, Array.from({ length: 12 }, (_, i) => ({ ...original, uri: `${i}.png` })), message => { error = message; }), undefined);
  assert.match(error, /12/);
  assert.equal(pending.length, 1);
});

test('preview cache cannot serve another workspace or version of the same path', async () => {
  const file = { kind: 'workspace', uri: 'art/pic.png', mime: 'image/png', sha256: 'a'.repeat(64) };
  const original = new Blob(['original']);
  const scope = { workspaceKey: 'one', sessionKey: 'run-1' };
  rememberPreview(previewKey(file, scope), original);
  assert.equal(await readPreview(file, { ...scope, sessionKey: 'run-2' }), original);
  // With no native bridge in Node, a genuine cache miss must reject, not return stale bytes.
  await assert.rejects(readPreview(file, { ...scope, workspaceKey: 'two' }));
  await assert.rejects(readPreview({ ...file, sha256: 'b'.repeat(64) }, scope));
  assert.notEqual(previewKey(file, { workspacePath: '/one' }), previewKey(file, { workspacePath: '/two' }));
});

test('live chat omits role and peer-channel decorations but preserves names, text, routes and message meaning', () => {
  const view = makeView();
  Object.assign(view.members['minion-0'], { name: '领队', status: 'running', liveDraft: '正在整理的私有草稿' });
  view.members['minion-1'].name = '内部邮箱';
  view.members['minion-1'].contacts = ['user'];
  const text = '正文仍包含领队、协作、内部邮箱、直连、用户和成员';
  view.items = [
    { seq: 1, at: 10_000, kind: 'msg', from: 'minion-0', to: 'user', text },
    { seq: 2, at: 11_000, kind: 'msg', from: 'minion-1', to: 'user', text: '直连成员发言' },
    { seq: 3, at: 12_000, kind: 'msg', from: 'minion-2', to: 'minion-0', text: '普通队友往来' },
    ...['ask', 'notify', 'warn', 'err', 'private'].map((kind, i) => ({
      seq: i + 4, at: 13_000 + i * 1000, kind, from: 'minion-0', text: `${kind}消息正文`,
    })),
  ];
  view.seq = 8;
  for (const room of ['dm', 'team', 'root']) {
    const html = renderChat(view, room);
    assert.doesNotMatch(html, /chat-role-badge/);
    assert.doesNotMatch(html, /class="chat-msg-badge">协作<\/span>/);
    assert.ok(html.includes(text), `${room} preserves the original message text`);
    assert.match(html, /class="chat-msg-name"[^>]*>领队<\//);
    assert.match(html, /class="chat-msg-time"/);
    assert.match(html, /class="av /);
    if (room !== 'root') assert.match(html, /class="chat-msg-name"[^>]*>内部邮箱<\//);
  }
  const team = renderChat(view, 'team');
  assert.match(team, /chat-msg-arrow/);
  assert.match(team, /chat-msg-recipient/);
  const member = renderChat(view, 'root');
  assert.match(member, /class="chat-msg is-agent peer /);
  for (const label of ['问你', '请示', '交付', '进展']) {
    assert.ok(!member.includes(`class="chat-msg-badge">${label}</span>`), `${label} is not a message classification`);
  }
  for (const text of ['ask消息正文', 'notify消息正文', 'warn消息正文', 'err消息正文', 'private消息正文']) {
    assert.ok(member.includes(text), `${text} remains visible`);
  }
  assert.ok(member.includes('class="chat-msg-badge">私有草稿 · 未发送</span>'));
  assert.ok(member.includes('class="chat-msg-badge">警告</span>'));
  const renderedMessages = member.split(/(?=<div class="chat-msg is-)/);
  for (const text of ['ask消息正文', 'notify消息正文']) {
    const rendered = renderedMessages.find(message => message.includes(text));
    assert.ok(rendered, `${text} has its own message row`);
    assert.doesNotMatch(rendered, /chat-msg-badge/);
  }
  assert.match(member, /class="chat-msg-name"[^>]*>ERROR<\//);
  assert.match(member, /is-streaming-draft/);
  assert.ok(member.includes('正在整理的私有草稿'));
});

test('inbox filtering follows actual user-directed message routes, not historical question or notification labels', () => {
  const view = makeView();
  view.items = [
    { seq: 1, at: 1, kind: 'msg', from: 'minion-1', to: 'user', text: '实际发给用户的消息' },
    { seq: 2, at: 2, kind: 'msg', from: 'minion-1', to: 'minion-2', text: '实际队友消息' },
    { seq: 3, at: 3, kind: 'ask', from: 'minion-1', to: 'user', text: '问题正文仍然保留' },
    { seq: 4, at: 4, kind: 'notify', from: 'minion-1', to: 'user', text: '通知正文仍然保留' },
    { seq: 5, at: 5, kind: 'user', from: 'user', to: 'minion-1', text: '用户发出的原文' },
  ];
  const inbox = buildRoomFeed(view, 'team', { typeFilter: 'inbox' });
  assert.deepEqual(inbox.map(entry => entry.item.seq), [1]);
  assert.equal(inbox[0].item.text, '实际发给用户的消息');
  const all = buildRoomFeed(view, 'team');
  assert.deepEqual(all.map(entry => entry.item.seq), [1, 2, 3, 4, 5]);
});
