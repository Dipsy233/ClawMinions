import type { AppMode } from '../../types/bridge';
import type { Draft } from '../ChatComposer';

/** One source for the composer and the inactive room rows in a single session. */
export class RoomDrafts {
  private readonly values = new Map<string, Draft>();
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(readonly scope: string) {}

  get(room: string) {
    return this.values.get(room);
  }

  save(room: string, draft: Draft) {
    if (draft.text || draft.targetIds || draft.replyTo || draft.attachments?.length) {
      this.values.set(room, draft);
    } else if (!this.values.delete(room)) {
      return;
    }
    this.listeners.get(room)?.forEach(notify => notify());
  }

  subscribe(room: string, notify: () => void) {
    const listeners = this.listeners.get(room) ?? new Set<() => void>();
    this.listeners.set(room, listeners);
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
      if (!listeners.size) this.listeners.delete(room);
    };
  }
}

/** Keep live sessions local to this workbench. A reconnect can briefly clear view.runId. */
export function createDraftSessions() {
  const sessions = new Map<string, RoomDrafts>();
  let previous: { workspacePath: string; runId?: string } | undefined;
  return (mode: AppMode, workspacePath: string, runId?: string, disconnected = false) => {
    const effectiveRunId = runId || (disconnected && previous?.workspacePath === workspacePath ? previous.runId : undefined);
    if (mode === 'live') previous = { workspacePath, runId: effectiveRunId };
    const scope = mode === 'demo' ? 'demo' : JSON.stringify([workspacePath, effectiveRunId]);
    let drafts = sessions.get(scope);
    if (!drafts) {
      drafts = new RoomDrafts(scope);
      sessions.set(scope, drafts);
    }
    return drafts;
  };
}

export function formatDraftPreview(draft: Draft | undefined, english: boolean): string {
  if (!draft) return '';
  const text = draft.text.replace(/\s+/g, ' ').trim();
  const image = draft.attachments?.length ? (english ? '[Image]' : '[图片]') : '';
  return [image, text].filter(Boolean).join(' ').slice(0, 140);
}
