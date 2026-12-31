import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  inspectImageHeader,
  stageWorkspaceAttachmentPath,
  readWorkspaceAttachmentBytes,
  resolveWorkspaceAttachmentFileInfo,
  sanitizeAttachmentRefs,
  prepareAttachmentRefs,
} from '../../bridge/media/attachments.mjs';
import { createDesktopMediaServer } from '../../bridge/media/desktop-media.mjs';
import { createLanServer } from '../../bridge/lan/index.mjs';
import { createBridgeRpcHandler } from '../../bridge/rpc/rpc-handlers.mjs';
import { createLanRpcDispatcher } from '../../bridge/lan/lan-rpc.mjs';
import { ArtifactRegistry, createLanProjector } from '../../bridge/lan/lan-projector.mjs';

// Minimal valid 2x3 PNG binary
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAADWG8GbAAAADklEQVR42mNk+M9QzwAEAAmGAYCF+yOnAAAAAElFTkSuQmCC',
  'base64',
);

// Minimal valid 1x1 GIF89a binary
const TINY_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);

const storedFile = (root, ref) => join(root, '.clawminions', 'attachments', ref.sha256.slice(0, 2), ref.id);

async function textSnapshot(root, source) {
  const sha256 = createHash('sha256').update(source).digest('hex');
  const id = `${sha256}.txt`;
  const ref = {
    id, kind: 'staged', uri: `attachment://${id}`, sha256, mime: 'text/plain',
    bytes: Buffer.byteLength(source), name: '报告.md', caption: '版本 A',
  };
  await mkdir(join(root, '.clawminions', 'attachments', sha256.slice(0, 2)), { recursive: true });
  await writeFile(storedFile(root, ref), source);
  return ref;
}

test('legacy workspace images require the original digest and freeze on submission; text is staged-only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-att-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'shot.png'), TINY_PNG);
  const legacy = { uri: 'shot.png', sha256: createHash('sha256').update(TINY_PNG).digest('hex'), caption: 'review' };
  assert.throws(() => sanitizeAttachmentRefs([{ uri: legacy.uri }]), { code: 'INVALID_ATTACHMENTS' });
  const [ref] = await prepareAttachmentRefs(root, [legacy]);
  assert.equal(ref.kind, 'staged');
  assert.equal(ref.name, 'shot.png');
  assert.equal(ref.caption, legacy.caption);
  await writeFile(join(root, legacy.uri), Buffer.concat([TINY_PNG, Buffer.from('v2')]));
  await assert.rejects(prepareAttachmentRefs(root, [legacy]), { status: 404 });
  assert.equal(await resolveWorkspaceAttachmentFileInfo(root, legacy.uri, legacy.sha256), undefined);
  assert.deepEqual((await readWorkspaceAttachmentBytes(root, ref.uri)).bytes, TINY_PNG);
  const text = await textSnapshot(root, 'plain text');
  await assert.rejects(stageWorkspaceAttachmentPath(root, text.uri, { maxBytes: text.bytes - 1 }), { status: 413 });
  await writeFile(join(root, 'report.txt'), 'plain text');
  assert.equal(await readWorkspaceAttachmentBytes(root, 'report.txt', text), undefined);
  for (const change of [{ uri: 'report.txt' }, { sha256: legacy.sha256 }, { mime: 'image/png' }, { id: ref.id }]) {
    assert.throws(() => sanitizeAttachmentRefs([{ ...text, ...change }]), { code: 'INVALID_ATTACHMENTS' });
  }
  for (const bytes of [Buffer.from([0xff]), Buffer.from('bad\0utf8')]) {
    const invalidText = await textSnapshot(root, bytes);
    assert.equal(await readWorkspaceAttachmentBytes(root, invalidText.uri), undefined);
  }
  await writeFile(join(root, 'truncated.png'), TINY_PNG.subarray(0, 8));
  await assert.rejects(stageWorkspaceAttachmentPath(root, 'truncated.png'), { code: 'INVALID_IMAGE' });
});

test('inspectImageHeader parses PNG and GIF dimensions and rejects non-image payloads', () => {
  const pngInfo = inspectImageHeader(TINY_PNG);
  assert.deepEqual(pngInfo, {
    mime: 'image/png',
    ext: 'png',
    width: 2,
    height: 3,
  });

  const gifInfo = inspectImageHeader(TINY_GIF);
  assert.deepEqual(gifInfo, {
    mime: 'image/gif',
    ext: 'gif',
    width: 1,
    height: 1,
  });

  assert.equal(inspectImageHeader(Buffer.from('not an image at all')), undefined);
});

test('workspace PNGs survive staging, sanitization and preview even without a matching extension', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-att-format-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));

  for (const name of ['snapshot', 'snapshot.bin', 'snapshot.jpg', 'snapshot.PNG']) {
    await writeFile(join(workspace, name), TINY_PNG);
    const staged = await stageWorkspaceAttachmentPath(workspace, name, { caption: 'preview' });
    const [ref] = sanitizeAttachmentRefs([staged]);
    assert.equal(ref.mime, 'image/png');
    assert.equal(ref.name, name);
    assert.equal(ref.caption, 'preview');
    const reopened = await stageWorkspaceAttachmentPath(workspace, ref.uri);
    assert.equal(reopened.name, 'snapshot'); // First name belongs to the snapshot; captions belong to messages.
    assert.equal(reopened.caption, undefined);
    assert.equal(ref.kind, 'staged');
    assert.equal(ref.uri, `attachment://${ref.sha256}.png`);
    await writeFile(join(workspace, name), TINY_GIF);
    const info = await resolveWorkspaceAttachmentFileInfo(workspace, ref.uri);
    assert.equal(info.mime, ref.mime);
    const loaded = await readWorkspaceAttachmentBytes(workspace, ref.uri);
    assert.equal(loaded.sha256, ref.sha256);
    assert.deepEqual(loaded.bytes, TINY_PNG);
  }
});

test('image staging fallback keeps workspace path, format and size restrictions', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-att-policy-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));

  for (const uri of ['snapshot', 'secret.png']) {
    await writeFile(join(workspace, uri), TINY_PNG);
    assert.throws(() => sanitizeAttachmentRefs([{ kind: 'workspace', uri, mime: 'image/png' }]), { code: 'INVALID_ATTACHMENTS' });
    assert.equal(await readWorkspaceAttachmentBytes(workspace, uri), undefined);
  }
  await assert.rejects(stageWorkspaceAttachmentPath(workspace, 'secret.png'), { code: 'INVALID_ATTACHMENTS' });
  await assert.rejects(stageWorkspaceAttachmentPath(workspace, 'snapshot', { maxBytes: TINY_PNG.length - 1 }), { code: 'IMAGE_TOO_LARGE' });
  await writeFile(join(workspace, 'snapshot'), 'not an image');
  await assert.rejects(stageWorkspaceAttachmentPath(workspace, 'snapshot'), { code: 'INVALID_IMAGE' });
});

test('desktop attachment staging, reading, and RPC handlers stage files without base64 over LAN RPC', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-att-rpc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const wsRoot = join(dir, 'workspace');
  const extDir = join(dir, 'external');
  await mkdir(wsRoot, { recursive: true });
  await mkdir(extDir, { recursive: true });

  const extFile = join(extDir, 'mock-ui.png');
  await writeFile(extFile, TINY_PNG);

  const inWsFile = join(wsRoot, 'design.gif');
  await writeFile(inWsFile, TINY_GIF);

  // Direct helper verification
  const wsRef = await stageWorkspaceAttachmentPath(wsRoot, inWsFile);
  assert.equal(wsRef.kind, 'staged');
  assert.equal(wsRef.uri, `attachment://${wsRef.sha256}.gif`);
  assert.equal(wsRef.name, 'design.gif');
  assert.equal(wsRef.width, 1);
  assert.equal(wsRef.height, 1);

  const extRef = await stageWorkspaceAttachmentPath(wsRoot, extFile);
  assert.equal(extRef.kind, 'staged');
  assert.match(extRef.uri, /^attachment:\/\/[0-9a-f]{64}\.png$/);
  assert.equal(extRef.width, 2);
  assert.equal(extRef.height, 3);

  const readBack = await readWorkspaceAttachmentBytes(wsRoot, extRef.uri);
  assert.ok(readBack);
  assert.equal(readBack.mime, 'image/png');
  assert.deepEqual(readBack.bytes, TINY_PNG);

  // RPC handler verification
  const calls = [];
  const emitted = [];
  const bridge = {
    workspace: wsRoot,
    startGoal: async (goal, opts) => {
      calls.push({ method: 'startGoal', goal, opts });
      return 'run-1';
    },
    continueRun: async (followUp, opts) => {
      calls.push({ method: 'continueRun', followUp, opts });
      return { ok: true };
    },
    sendFromUser: (content, targetId, runId, attachments) => {
      calls.push({ method: 'sendFromUser', content, targetId, runId, attachments });
      return { ok: true };
    },
    replyQuestion: async (answer, runId, attachments) => {
      calls.push({ method: 'replyQuestion', answer, runId, attachments });
      return { ok: true };
    },
  };

  const desktopMedia = createDesktopMediaServer();
  t.after(() => desktopMedia.close());
  const handleRpc = createBridgeRpcHandler({
    desktopMedia,
    bridge,
    claw: {},
    artifacts: { removeRun: () => {} },
    getLan: () => ({ status: () => ({ enabled: false }) }),
    lanStatus: () => ({ enabled: false }),
    sessionId: () => 'run-1',
    getSubscribedRunId: () => 'run-1',
    setSubscribedRunId: () => {},
    setLanSession: () => {},
    emitFrame: (frame) => emitted.push(frame),
    rawStdoutWrite: () => {},
    emitEventsBatched: () => {},
    replayRunEvents: async () => {},
    refreshLanRecentRuns: async () => {},
    broadcastRunsUpdated: async () => {},
    broadcastModelsUpdated: () => {},
    buildSnapshot: async () => ({}),
    loadRawRunSnapshot: async () => ({ events: [] }),
    getProfileDirs: () => ({}),
    readProfileDoc: async () => null,
    isWorker: true,
  });

  const callDesktopRpc = async (method, params) => {
    emitted.length = 0;
    await handleRpc({ id: 'req-1', method, params }, false);
    const resp = emitted.find((f) => f.type === 'response');
    assert.ok(resp, `expected response for ${method}`);
    if (!resp.ok) throw new Error(resp.error);
    return resp.result;
  };

  const stagedViaPath = await callDesktopRpc('attachment.stagePath', { path: extFile, name: '../review.png', caption: 'Version 1' });
  assert.equal(stagedViaPath.uri, extRef.uri);
  assert.equal(stagedViaPath.name, 'review.png');
  assert.equal(stagedViaPath.caption, 'Version 1');
  assert.deepEqual(await callDesktopRpc('attachment.stagePath', { path: stagedViaPath.uri }), extRef);

  const stagedViaBytes = await callDesktopRpc('attachment.stageBytes', {
    base64: TINY_GIF.toString('base64'),
    name: 'pasted.gif',
  });
  assert.equal(stagedViaBytes.kind, 'staged');
  assert.equal(stagedViaBytes.mime, 'image/gif');
  assert.equal(stagedViaBytes.name, 'pasted.gif');

  const previewInfo = await callDesktopRpc('attachment.read', { uri: stagedViaPath.uri });
  assert.equal(previewInfo.mime, 'image/png');
  assert.ok(!JSON.stringify(previewInfo).includes('data:image'));
  const binaryPreview = await fetch(`${previewInfo.origin}/image?uri=${encodeURIComponent(previewInfo.uri)}`, { headers: { Authorization: `Bearer ${previewInfo.token}` } });
  assert.deepEqual(Buffer.from(await binaryPreview.arrayBuffer()), TINY_PNG);

  // Remote LAN RPC must not allow attachment.stagePath or attachment.read over JSON-RPC
  await assert.rejects(
    () => handleRpc({ id: 'rem-1', method: 'attachment.stagePath', params: { path: extFile } }, true),
    /Method not allowed over LAN/,
  );

  const artifacts = new ArtifactRegistry();
  const projector = createLanProjector({ bridge, claw: {}, artifacts, getSessionId: () => 'run-1' });
  const lanDispatch = createLanRpcDispatcher({
    bridge,
    claw: {},
    artifacts,
    projector,
    handleRpc,
    getLan: () => ({}),
    getLanReady: () => ({}),
    refreshLanRecentRuns: async () => {},
    buildLanRunSnapshot: async () => ({}),
    readProfileDoc: async () => null,
  });

  await assert.rejects(
    () => lanDispatch('attachment.stagePath', { path: extFile }),
    /Method not allowed over LAN/,
  );

  // Forwarding attachments in run mutations strips any accidental extra fields
  await callDesktopRpc('startGoal', {
    goal: 'Check UI',
    attachments: [{ ...stagedViaPath, previewUrl: 'data:image/png;base64,SHOULD_BE_DROPPED' }],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.attachments.length, 1);
  assert.equal('previewUrl' in calls[0].opts.attachments[0], false);
  assert.equal(calls[0].opts.attachments[0].uri, stagedViaPath.uri);

  // Knowing the URI alone is not permission to submit it over LAN.
  await assert.rejects(lanDispatch('sendFromUser', { content: 'denied', attachments: [stagedViaPath] }), { status: 404 });
  projector.safeEvent({ type: 'user.message', data: { attachments: [stagedViaPath] } });
  // LAN RPC dispatcher forwards attachments metadata on sendFromUser cleanly
  await lanDispatch('sendFromUser', {
    runId: 'run-1',
    content: 'Look at this',
    attachments: [stagedViaPath],
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].attachments[0].uri, stagedViaPath.uri);

  const text = await textSnapshot(wsRoot, '原始版本\n');
  const ticket = await callDesktopRpc('attachment.read', text);
  const preview = await fetch(`${ticket.origin}/image?uri=${encodeURIComponent(text.uri)}&sha256=${text.sha256}`,
    { headers: { Authorization: `Bearer ${ticket.token}` } });
  assert.equal(preview.headers.get('content-type'), 'text/plain');
  assert.equal(await preview.text(), '原始版本\n');
  projector.safeEvent({ type: 'mailbox.send', data: { attachments: [text] } });
  await lanDispatch('sendFromUser', { runId: 'run-1', content: 'forwarded', attachments: [text] });
  assert.deepEqual(calls[2].attachments, [text]);
  const sensitive = await textSnapshot(wsRoot, 'sk-notforlan123456');
  projector.safeEvent({ type: 'mailbox.send', data: { attachments: [sensitive] } });
  await assert.rejects(lanDispatch('sendFromUser', { runId: 'run-1', attachments: [sensitive] }), { status: 403 });
  await callDesktopRpc('startGoal', { attachments: [text] });
  assert.equal(calls[3].goal, '[Attachments]');
  assert.deepEqual(calls[3].opts.attachments, [text]);
  await writeFile(storedFile(wsRoot, text), 'tampered');
  await assert.rejects(callDesktopRpc('startGoal', { attachments: [text] }), /unavailable|changed/);
  assert.equal(calls.length, 4);

  // sanitizeAttachmentRefs rejects invalid traversal URIs
  assert.throws(
    () => sanitizeAttachmentRefs([{ id: 'bad', kind: 'staged', uri: '../escape.png', mime: 'image/png', bytes: 10 }]),
    /Invalid workspace attachment path/,
  );
});

test('LAN /v1/attachments binary upload & ETag streaming download + event attachment projection + 64 KiB /v1/rpc cap', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-lan-att-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wsRoot = join(dir, 'ws');
  await mkdir(wsRoot, { recursive: true });

  const frames = [
    {
      type: 'ready',
      payload: { projectName: 'AttProj', recentRuns: [] },
    },
  ];
  const dispatched = [];
  const artifacts = new ArtifactRegistry();
  const projector = createLanProjector({
    bridge: { models: {}, workspace: wsRoot }, claw: {}, artifacts, getSessionId: () => 'run-att',
  });
  const lan = createLanServer({
    attachmentAccess: artifacts.attachments,
    redactAttachment: projector.redact,
    getSnapshot: () => frames,
    getSessionId: () => 'run-att',
    workspace: wsRoot,
    dispatch: async (method, params) => {
      dispatched.push({ method, params });
      return { ok: true, runId: 'run-att' };
    },
  });

  const status = await lan.start({ host: '127.0.0.1' });
  t.after(() => lan.stop());
  const base = `http://127.0.0.1:${status.port}`;

  // Pair device
  const pairRes = await fetch(`${base}/v1/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: lan.status().pairing.code, clientName: 'TestPhone' }),
  });
  assert.equal(pairRes.status, 200);
  const { token } = await pairRes.json();

  const read = (target, query = '') => fetch(`${base}/v1/attachments/${encodeURIComponent(target)}${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await textSnapshot(wsRoot, '文本快照');
  const secret = await textSnapshot(wsRoot, 'sk-abcdefgh123456789');
  const oldImage = { uri: 'legacy.png', sha256: createHash('sha256').update(TINY_PNG).digest('hex') };
  await writeFile(join(wsRoot, oldImage.uri), TINY_PNG);
  const digest = `?sha256=${oldImage.sha256}`;
  assert.equal((await read(text.id)).status, 404);
  assert.equal((await read(oldImage.uri, digest)).status, 404);
  projector.safeEvent({ type: 'user.message', data: { attachments: [text] } }, 'run-att', 'ws_1234567890123456__run-att');
  assert.equal((await read(text.id)).status, 404, 'different workspace grant must not leak');
  const event = projector.safeEvent({ type: 'user.message', data: { attachments: [text, secret, oldImage] } });
  assert.deepEqual(event.data.attachments[0], text);
  const response = await read(text.uri, `?sha256=${text.sha256}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/plain');
  assert.match(response.headers.get('cache-control'), /immutable/);
  assert.match(response.headers.get('vary'), /Authorization/);
  assert.equal(await response.text(), '文本快照');
  assert.equal((await read(secret.id)).status, 403);
  assert.equal((await read(oldImage.uri)).status, 404);
  const old = await read(oldImage.uri, digest);
  assert.equal(old.status, 200);
  assert.match(old.headers.get('cache-control'), /no-store/);
  await writeFile(join(wsRoot, oldImage.uri), Buffer.concat([TINY_PNG, Buffer.from('new bytes')]));
  assert.equal((await read(oldImage.uri, digest)).status, 404);
  artifacts.removeRun('run-att');
  assert.equal((await read(text.id)).status, 404);

  // Unauthenticated upload/download must 401
  const unauthPost = await fetch(`${base}/v1/attachments`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: TINY_PNG,
  });
  assert.equal(unauthPost.status, 401);

  // Invalid magic bytes must be rejected (415 Unsupported Media Type)
  const badMagicRes = await fetch(`${base}/v1/attachments?name=fake.png`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'image/png',
    },
    body: Buffer.from('not-an-image'),
  });
  assert.equal(badMagicRes.status, 415);

  // Valid raw binary upload
  const uploadRes = await fetch(`${base}/v1/attachments`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'image/png',
      'X-Attachment-Name': encodeURIComponent('phone-photo.png'),
    },
    body: TINY_PNG,
  });
  assert.equal(uploadRes.status, 200);
  const { attachment } = await uploadRes.json();
  assert.equal(attachment.kind, 'staged');
  assert.equal(attachment.mime, 'image/png');
  assert.equal(attachment.width, 2);
  assert.equal(attachment.height, 3);
  assert.equal(attachment.name, 'phone-photo.png');
  assert.match(attachment.id, /^[0-9a-f]{64}\.png$/);

  // Authenticated GET /v1/attachments/:id streams raw bytes + ETag + immutable Cache-Control
  const getRes = await fetch(`${base}/v1/attachments/${encodeURIComponent(attachment.id)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get('content-type'), 'image/png');
  assert.equal(getRes.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  const etag = getRes.headers.get('etag');
  assert.ok(etag && etag.includes(attachment.sha256));
  const downloaded = Buffer.from(await getRes.arrayBuffer());
  assert.deepEqual(downloaded, TINY_PNG);

  // If-None-Match returns 304 Not Modified with empty body
  const cachedRes = await fetch(`${base}/v1/attachments/${encodeURIComponent(attachment.id)}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'If-None-Match': etag,
    },
  });
  assert.equal(cachedRes.status, 304);

  // POST /v1/rpc still enforces strict 64 KiB cap!
  const oversizedRpc = await fetch(`${base}/v1/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      id: 'too-big',
      method: 'sendFromUser',
      params: { runId: 'run-att', content: 'A'.repeat(70_000) },
    }),
  });
  assert.equal(oversizedRpc.status, 413);

  // Compact AttachmentRef metadata passes /v1/rpc cleanly
  const sendRpc = await fetch(`${base}/v1/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      id: 'send-with-att',
      method: 'sendFromUser',
      params: {
        runId: 'run-att',
        content: 'See attached screenshot',
        attachments: [attachment],
      },
    }),
  });
  assert.equal(sendRpc.status, 200);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].params.attachments[0].uri, attachment.uri);

  // LAN projector preserves AttachmentRef metadata while stripping secret fields and base64 data URIs

  const projected = projector.safeEvent({
    seq: 1,
    type: 'user.message',
    runId: 'run-att',
    data: {
      to: 'orchestrator',
      content: 'See attached screenshot',
      apiKey: 'SECRET_MUST_DROP',
      attachments: [
        { ...attachment, secretToken: 'MUST_NOT_LEAK' },
        { id: 'inline', kind: 'staged', uri: 'data:image/png;base64,AAAA', mime: 'image/png', bytes: 3 },
      ],
    },
  });
  assert.ok(projected);
  assert.equal(projected.data.attachments.length, 1);
  assert.equal(projected.data.attachments[0].uri, attachment.uri);
  assert.doesNotMatch(JSON.stringify(projected), /SECRET_MUST_DROP|MUST_NOT_LEAK/);

  frames.push({ type: 'event', runId: 'run-att', event: projected });
  const snapRes = await fetch(`${base}/v1/snapshot`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(snapRes.status, 200);
  const snapBody = await snapRes.json();
  const projectedEvt = snapBody.frames.find((f) => f.type === 'event');
  assert.ok(projectedEvt);
  assert.equal(projectedEvt.event.data.attachments.length, 1);
  assert.equal(projectedEvt.event.data.attachments[0].uri, attachment.uri);
  artifacts.removeRun('run-att');
  assert.equal((await read(attachment.id)).status, 404, 'upload grant ends once the last sending run is deleted');
});
