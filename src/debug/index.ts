import { runPhaseForEvent } from '../adapters/telemetry/index.js';
import { openBackend, type BackendOptions } from '../backend/index.js';
import type { Message, RuntimeEvent, RuntimeResult } from '../core/types/index.js';

export type DebugSessionOptions = Pick<BackendOptions,
  'workspace' | 'configPath' | 'model' | 'maxTokens' | 'snapshot' | 'pluginPaths' | 'plugins'>;

export type DebugEvent = RuntimeEvent & { runId?: string; seq?: number };

export interface DebugResult extends RuntimeResult {
  runId: string;
  runDir: string;
  /** Deliveries to the user during this turn only, including repeated text and attachments. */
  messages: Message[];
}

export interface DebugSession {
  /** Start a fresh run. A session admits one turn at a time. */
  run(goal: string): Promise<DebugResult>;
  /** Follow up, answer a pending question, or continue stopped work. */
  resume(runId: string, input?: string): Promise<DebugResult>;
  /** Subscribe before run/resume. Callbacks are synchronous and isolated; collect events for assertions after the turn. */
  onEvent(listener: (event: DebugEvent) => void): () => void;
  /** Non-preemptive note during a running turn, addressed to the root unless targets are specified. */
  send(content: string, target?: string | string[]): void;
  /** Cancel the current turn, even during startup. Does not discard a pending question. */
  stop(reason?: string): void;
  /** Stop any active turn and await persistence and resource cleanup. Idempotent. */
  close(): Promise<void>;
}

/** A scriptable client of the production backend. No terminal or process-wide handlers. */
export async function openDebugSession(options: DebugSessionOptions): Promise<DebugSession> {
  const backend = await openBackend(options);
  const { bridge } = backend;
  const subscriptions = new Set<() => void>();
  let closing: Promise<void> | undefined;
  let active: Promise<DebugResult> | undefined;
  let live = false;
  let pendingStop: string | undefined;

  // Events can arrive before the submit ACK. A waiting turn is already terminal even
  // while its ledger is flushing; stopping it then would destroy the pending question.
  const unwatch = bridge.onRunEvent!(event => {
    const phase = runPhaseForEvent(event.type);
    if (!phase || event.type === 'runtime.resume') return; // answer becomes live at user.resume
    live = phase === 'running';
    if (live && pendingStop !== undefined) queueMicrotask(() => {
      if (live && pendingStop !== undefined) bridge.stop(pendingStop);
    });
  });

  function assertOpen(): void {
    if (closing) throw new Error('Debug session is closed');
  }

  async function execute(input: { goal: string } | { runId: string; answer?: string }): Promise<DebugResult> {
    assertOpen();
    if (active) throw new Error('A debug turn is already running');
    if ('goal' in input && !input.goal?.trim()) throw new Error('A non-empty goal is required');
    if ('runId' in input && !input.runId?.trim()) throw new Error('A non-empty runId is required');

    // Reserve the slot before submission: a warm resume may emit events synchronously.
    active = Promise.resolve().then(async () => {
      const ack = 'goal' in input
        ? await backend.submitGoal(input.goal)
        : await backend.submitContinuation(input.runId, input.answer);
      return { runId: ack.runId, runDir: ack.runDir, ...await ack.completion };
    });
    try {
      return await active;
    } finally {
      active = undefined;
      pendingStop = undefined;
      live = false;
    }
  }

  function stop(reason = 'Interrupted by user'): void {
    if (!active) return;
    if (live) bridge.stop(reason);
    else pendingStop ??= reason;
  }

  return {
    run: goal => execute({ goal }),
    resume: (runId, answer) => execute({ runId, answer }),
    onEvent(listener) {
      assertOpen();
      const off = bridge.onRunEvent!(event => listener(structuredClone(event)));
      subscriptions.add(off);
      return () => { subscriptions.delete(off); off(); };
    },
    send(content, target) {
      assertOpen();
      if (!live) throw new Error('No active debug run to send a live note to');
      bridge.sendFromUser(content, target);
    },
    stop,
    close() {
      return closing ??= Promise.resolve().then(async () => {
        stop('Debug session closed');
        await active?.catch(() => {}); // execution errors belong to the run/resume caller
        unwatch();
        for (const off of subscriptions) off();
        subscriptions.clear();
        await backend.close();
      });
    },
  };
}
