import { appendFileSync } from 'node:fs';
import type { RuntimeEvent } from '../../core/types/index.js';
import { formatEventLine } from './event-log.js';

/** Internal dispatchers share the canonical snapshot; each external listener owns its copy. */
export function notifyObserver<T>(value: T, listener: (snapshot: T) => unknown): void {
  try {
    const result = listener(structuredClone(value));
    if (result instanceof Promise) void result.catch(() => {});
  } catch { /* presentation errors must not interrupt delivery */ }
}

export interface ObservableSession {
  runId?: string;
  running: boolean;
  settling?: boolean;
  nextEventSeq: number;
  eventBuffer: Array<RuntimeEvent & { runId?: string; seq?: number }>;
}

export interface SessionObserverOptions<T extends ObservableSession> {
  sessionRef: { current?: T };
  runId?: string;
  sessionLogPath: string;
  logPathOverride?: string;
  onLogLine?(body: string): void;
  pluginEventListeners?: Iterable<(event: RuntimeEvent & { runId?: string; seq?: number }) => void>;
  emitPluginEvent?(event: RuntimeEvent & { runId?: string; seq?: number }): void;
  emitUiEvent(event: RuntimeEvent & { runId?: string; seq?: number }): void;
  emitAnyRunEvent?(event: RuntimeEvent & { runId?: string; seq?: number }): void;
  isActiveSession(session: T): boolean;
  notifyActiveRuns(): void;
}
/** Per-session telemetry observer: plugins, event buffer, UI focus routing, run.log, and optional log mirror. */
export function createSessionObserver<T extends ObservableSession>(
  options: SessionObserverOptions<T>,
): (event: RuntimeEvent & { runId?: string; seq?: number }) => void {
  const { sessionRef, runId, sessionLogPath, logPathOverride, onLogLine, pluginEventListeners, emitPluginEvent, emitUiEvent, emitAnyRunEvent, isActiveSession, notifyActiveRuns } = options;
  return (event: RuntimeEvent & { runId?: string; seq?: number }): void => {
    const session = sessionRef.current;
    const effectiveRunId = event.runId ?? session?.runId ?? runId;
    let seq = event.seq;
    if (session && event.ephemeral !== true) {
      seq = typeof seq === 'number' && Number.isSafeInteger(seq) && seq > session.nextEventSeq
        ? seq
        : session.nextEventSeq + 1;
      session.nextEventSeq = seq;
    }
    const stampedEvent: RuntimeEvent & { runId?: string; seq?: number } =
      (effectiveRunId && event.runId !== effectiveRunId) || (seq !== undefined && event.seq !== seq)
        ? { ...event, ...(effectiveRunId ? { runId: effectiveRunId } : {}), ...(seq !== undefined && { seq }) }
        : event;
    if (emitPluginEvent) {
      try { emitPluginEvent(stampedEvent); } catch { /* isolate plugin event dispatcher errors */ }
    } else if (pluginEventListeners) {
      for (const listener of pluginEventListeners) {
        notifyObserver(stampedEvent, listener);
      }
    }
    if (session) {
      if (stampedEvent.ephemeral !== true) {
        session.eventBuffer.push(stampedEvent);
        if (session.eventBuffer.length > 4000) {
          session.eventBuffer.splice(0, session.eventBuffer.length - 4000);
        }
      }
      // Terminal events precede final state persistence. Only trackTurn can publish an idle session.
      if (stampedEvent.type === 'runtime.start' || stampedEvent.type === 'runtime.resume' || stampedEvent.type === 'user.resume') {
        session.settling = false;
        if (!session.running) {
          session.running = true;
          notifyActiveRuns();
        }
      } else if (stampedEvent.type === 'runtime.complete' || stampedEvent.type === 'runtime.stop' || stampedEvent.type === 'user.question') {
        session.settling = true;
      }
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
    onLogLine?.(body);
  };
}
