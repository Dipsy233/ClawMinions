import type { AttachmentRef } from '../../core/types/index.js';
import { LineEditor } from '../term/keys.js';

/** Both layouts release the input immediately, but keep rejected submissions retryable. */
export class PromptDraft {
  readonly editor = new LineEditor();
  attachments: AttachmentRef[] = [];

  add = (att: AttachmentRef): void => {
    if (!this.attachments.some(a => a.id === att.id && a.uri === att.uri)) {
      this.attachments.push(att);
    }
  };

  async submit(
    text: string,
    send: (attachments?: AttachmentRef[]) => void | Promise<void>,
    onReject: (message: string) => void,
  ): Promise<void> {
    const submitted = this.attachments;
    this.attachments = [];
    try {
      await send(submitted.length ? submitted : undefined);
    } catch (error) {
      // A new draft may have been started while the host checked the previous one.
      if (text && this.editor.isEmpty) this.editor.insertText(text, true);
      for (const att of submitted) this.add(att);
      onReject(error instanceof Error ? error.message : String(error));
    }
  }
}
