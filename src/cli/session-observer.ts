import { appendFileSync } from 'node:fs';
import { stderr } from 'node:process';
import type { RuntimeEvent } from '../core/types/index.js';
import { formatEventLine } from './event-log.js';

export interface ObservableSession {
  running: boolean;
  eventBuffer: Array<RuntimeEvent & { runId?: string }>;
}

export interface SessionObserverOptions<T extends ObservableSession> {
  sessionRef: { current?: T };
  sessionLogPath: string;
  logPathOverride?: string;
  verbose: boolean;
  pluginEventListeners: Iterable<(event: RuntimeEvent & { runId?: string }) => void>;
  emitUiEvent(event: RuntimeEvent & { runId?: string }): void;
  isActiveSession(session: T): boolean;
  notifyActiveRuns(): void;
}

/** Per-session telemetry observer: plugins, event buffer, UI focus routing, run.log, and verbose mirror. */
export function createSessionObserver<T extends ObservableSession>(
  options: SessionObserverOptions<T>,
): (event: RuntimeEvent & { runId?: string }) => void {
  const { sessionRef, sessionLogPath, logPathOverride, verbose, pluginEventListeners, emitUiEvent, isActiveSession, notifyActiveRuns } = options;
  return (event: RuntimeEvent & { runId?: string }): void => {
    for (const listener of pluginEventListeners) {
      try { listener(event); } catch { /* isolate plugin listener errors */ }
    }
    const session = sessionRef.current;
    if (session) {
      if (event.ephemeral !== true) {
        session.eventBuffer.push(event);
        if (session.eventBuffer.length > 4000) {
          session.eventBuffer.splice(0, session.eventBuffer.length - 4000);
        }
      }
      let runningChanged = false;
      if ((event.type === 'runtime.start' || event.type === 'user.resume') && !session.running) {
        session.running = true;
        runningChanged = true;
      } else if (
        (event.type === 'user.question' || event.type === 'runtime.complete' || event.type === 'runtime.stop')
        && session.running
      ) {
        session.running = false;
        runningChanged = true;
      }
      if (runningChanged) notifyActiveRuns();
    }
    if (!session || isActiveSession(session)) {
      emitUiEvent(event);
    }
    if (event.ephemeral === true) return;
    if (event.type === 'tool.start') return;
    if (event.type === 'budget.tokens' && event.data?.exhausted !== true) return;
    const body = formatEventLine(event);
    const stamped = `${event.timestamp ?? new Date().toISOString()} ${body}`;
    if (sessionLogPath) appendFileSync(sessionLogPath, stamped, 'utf8');
    if (logPathOverride && logPathOverride !== sessionLogPath) appendFileSync(logPathOverride, stamped, 'utf8');
    if (verbose) stderr.write(body);
  };
}
