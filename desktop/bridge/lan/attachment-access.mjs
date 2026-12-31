import { parseAttachmentUri, readWorkspaceAttachmentBytes } from '../media/attachments.mjs';

// Knowing a hash (e.g. from read tool arguments) is not permission to read or relay an attachment.
const keyOf = (workspaceKey, uri, sha256) => `${workspaceKey}\0${uri}\0${sha256}`;

export class LanAttachmentAccess {
  #projected = new Map();
  #uploads = new Set();

  record(workspaceKey, ref, runKey) {
    const key = keyOf(workspaceKey, ref.uri, ref.sha256);
    if (!runKey) {
      this.#uploads.add(key);
      if (this.#uploads.size > 1024) this.#uploads.delete(this.#uploads.values().next().value);
      return;
    }
    this.#uploads.delete(key); // Once sent, access follows the lifetime of the projected runs.
    const runs = this.#projected.get(key) ?? new Set();
    runs.add(runKey);
    this.#projected.set(key, runs);
  }

  removeRun(runKey) {
    for (const [key, runs] of this.#projected) {
      if (runs.delete(runKey) && !runs.size) this.#projected.delete(key);
    }
  }

  assertAllowed(workspaceKey, uri, sha256) {
    const key = keyOf(workspaceKey, uri, sha256);
    if (!this.#projected.has(key) && !this.#uploads.has(key)) {
      throw Object.assign(new Error('Attachment unavailable in this workspace'), { code: 'ATTACHMENT_NOT_FOUND', status: 404 });
    }
  }

  async read(root, workspaceKey, idOrUri, digest, redact) {
    const staged = parseAttachmentUri(idOrUri, true);
    const uri = staged?.uri ?? idOrUri;
    const sha256 = digest ?? staged?.sha256;
    this.assertAllowed(workspaceKey, uri, sha256);
    const loaded = await readWorkspaceAttachmentBytes(root, uri, { sha256 });
    if (!loaded) throw Object.assign(new Error('Attachment unavailable or version changed'), { code: 'ATTACHMENT_NOT_FOUND', status: 404 });
    if (loaded.mime === 'text/plain') {
      const text = loaded.bytes.toString('utf8');
      // Redacting in place would break the identity of the snapshot. Fail closed instead.
      if (redact?.(text, workspaceKey) !== text) {
        throw Object.assign(new Error('Attachment contains private data'), { code: 'PRIVATE_ATTACHMENT', status: 403 });
      }
    }
    return loaded;
  }
}
