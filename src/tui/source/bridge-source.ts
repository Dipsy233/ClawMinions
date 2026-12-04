import type { CliRuntimeBridge } from '../../host/index.js';
import type { Prices, RawEvent } from '../adapter/raw-event.js';
import type { RunSource } from './types.js';

export class BridgeSource implements RunSource {
  readonly label: string;
  readonly workspace: string;
  readonly runDir: string;
  readonly prices: Prices;
  readonly hosted = true;
  private unsubEvent?: () => void;
  private unsubState?: () => void;

  constructor(private readonly bridge: CliRuntimeBridge) {
    this.workspace = bridge.workspace;
    this.runDir = bridge.runDir;
    this.label = bridge.runDir;
    this.prices = bridge.models;
  }

  async start(onEvent: (e: RawEvent) => void, onState?: (state: unknown) => void): Promise<void> {
    if (onState) this.unsubState = this.bridge.onState(onState);
    this.unsubEvent = this.bridge.onEvent(e => onEvent(e as RawEvent));
  }

  async reply(answer: string): Promise<void> {
    await this.bridge.replyQuestion(answer);
  }

  async followUp(goal: string): Promise<void> {
    await this.bridge.continueRun(goal);
  }

  sendNote(content: string, targetId?: string): void {
    this.bridge.sendFromUser(content, targetId);
  }

  stop(): void {
    this.unsubEvent?.();
    this.unsubState?.();
    this.bridge.stop('Interrupted by user');
  }
}
