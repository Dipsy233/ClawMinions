import test from 'node:test';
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
} from '../../bridge/media/attachments.mjs';
import { createDesktopMediaServer } from '../../bridge/media/desktop-media.mjs';
import { createLanServer } from '../../bridge/lan/index.mjs';
import { createBridgeRpcHandler } from '../../bridge/rpc/rpc-handlers.mjs';
import { createLanRpcDispatcher } from '../../bridge/lan/lan-rpc.mjs';
import { createLanProjector } from '../../bridge/lan/lan-projector.mjs';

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
    if (name === 'snapshot.PNG') {
      assert.equal(ref.kind, 'workspace');
      assert.equal(ref.uri, name);
    } else {
      assert.equal(ref.kind, 'staged');
      assert.equal(ref.uri, `attachment://${ref.sha256}.png`);
    }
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
  assert.equal(wsRef.kind, 'workspace');
  assert.equal(wsRef.uri, 'design.gif');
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

  const stagedViaPath = await callDesktopRpc('attachment.stagePath', { path: extFile });
  assert.equal(stagedViaPath.uri, extRef.uri);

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

  const lanDispatch = createLanRpcDispatcher({
    bridge,
    claw: {},
    artifacts: {},
    projector: {},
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

  // LAN RPC dispatcher forwards attachments metadata on sendFromUser cleanly
  await lanDispatch('sendFromUser', {
    runId: 'run-1',
    content: 'Look at this',
    attachments: [stagedViaPath],
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].attachments[0].uri, stagedViaPath.uri);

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
  const lan = createLanServer({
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
  const projector = createLanProjector({
    bridge: { models: {} },
    claw: {},
    artifacts: { record: () => {} },
    getSessionId: () => 'run-att',
  });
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
});
