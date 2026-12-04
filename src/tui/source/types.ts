import type { Prices, RawEvent } from '../adapter/raw-event.js';

export interface RunSource {
  readonly label: string;
  readonly workspace: string;
  readonly runDir?: string;
  readonly prices?: Prices;
  /** True when hosted inside `src/cli/index.ts` (which prints its own Summary/Log/State footer). */
  readonly hosted?: boolean;
  start(onEvent: (e: RawEvent) => void, onState?: (state: unknown) => void): Promise<void>;
  /** Submit answer when status === 'waiting' (`org.ask_user`). */
  reply?(answer: string): void | Promise<void>;
  /** Submit follow-up goal when status === 'completed' or 'stopped' (`runtime.continueRun`). */
  followUp?(goal: string): void | Promise<void>;
  /** Queue a non-preemptive user note while status === 'running' (`runtime.sendFromUser`). */
  sendNote?(content: string, targetId?: string): void;
  stop(): void;
}
