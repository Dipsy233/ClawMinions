import { appendFileSync } from 'node:fs';
import { stderr } from 'node:process';
import type { RuntimeEvent } from '../core/types/index.js';
import { formatEventLine } from './event-log.js';

export interface ObservableSession {
  runId?: string;
  running: boolean;
  eventBuffer: Array<RuntimeEvent & { runId?: string }>;
}

export interface SessionObserverOptions<T extends ObservableSession> {
  sessionRef: { current?: T };
  runId?: string;
  sessionLogPath: string;
  logPathOverride?: string;
  verbose: boolean;
  pluginEventListeners: Iterable<(event: RuntimeEvent & { runId?: string }) => void>;
  emitUiEvent(event: RuntimeEvent & { runId?: string }): void;
  emitAnyRunEvent?(event: RuntimeEvent & { runId?: string }): void;
  isActiveSession(session: T): boolean;
  notifyActiveRuns(): void;
}

/** Per-session telemetry observer: plugins, event buffer, UI focus routing, run.log, and verbose mirror. */
export function createSessionObserver<T extends ObservableSession>(
  options: SessionObserverOptions<T>,
): (event: RuntimeEvent & { runId?: string }) => void {
  const { sessionRef, runId, sessionLogPath, logPathOverride, verbose, pluginEventListeners, emitUiEvent, emitAnyRunEvent, isActiveSession, notifyActiveRuns } = options;
  return (event: RuntimeEvent & { runId?: string }): void => {
    const session = sessionRef.current;
    const effectiveRunId = event.runId ?? session?.runId ?? runId;
    const stampedEvent = effectiveRunId && event.runId !== effectiveRunId
      ? { ...event, runId: effectiveRunId }
      : event;
    for (const listener of pluginEventListeners) {
      try { listener(stampedEvent); } catch { /* isolate plugin listener errors */ }
    }
    if (session) {
      if (stampedEvent.ephemeral !== true) {
        session.eventBuffer.push(stampedEvent);
        if (session.eventBuffer.length > 4000) {
          session.eventBuffer.splice(0, session.eventBuffer.length - 4000);
        }
      }
      let runningChanged = false;
      if ((stampedEvent.type === 'runtime.start' || stampedEvent.type === 'user.resume') && !session.running) {
        session.running = true;
        runningChanged = true;
      } else if (
        (stampedEvent.type === 'user.question' || stampedEvent.type === 'runtime.complete' || stampedEvent.type === 'runtime.stop')
        && session.running
      ) {
        session.running = false;
        runningChanged = true;
      }
      if (runningChanged) notifyActiveRuns();
    }
    emitAnyRunEvent?.(stampedEvent);
    if (!session || isActiveSession(session)) {
      emitUiEvent(stampedEvent);
    }
    if (stampedEvent.ephemeral === true) return;
    if (stampedEvent.type === 'tool.start') return;
    if (stampedEvent.type === 'budget.tokens' && stampedEvent.data?.exhausted !== true) return;
    const body = formatEventLine(stampedEvent);
    const stamped = `${stampedEvent.timestamp ?? new Date().toISOString()} ${body}`;
    if (sessionLogPath) appendFileSync(sessionLogPath, stamped, 'utf8');
    if (logPathOverride && logPathOverride !== sessionLogPath) appendFileSync(logPathOverride, stamped, 'utf8');
    if (verbose) stderr.write(body);
  };
}
