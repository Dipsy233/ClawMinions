import { initialView, type RunView } from '../model/view-model.js';
import type { Prices, RawEvent } from '../adapter/raw-event.js';
import { reduce, syncPricingView } from '../adapter/reduce.js';
import { hydrateFromState } from '../adapter/state.js';

export interface Snapshot {
  view: RunView;
  version: number;
}

export class Store {
  private view = initialView();
  private snap: Snapshot = { view: this.view, version: 0 };
  private readonly listeners = new Set<() => void>();
  private timer?: NodeJS.Timeout;
  private prices: Prices;

  constructor(
    prices: Prices = {},
    private readonly throttleMs = 60,
  ) {
    this.prices = { ...prices };
    syncPricingView(this.view, this.prices);
  }

  setPrices(prices: Prices): void {
    this.prices = { ...prices };
    syncPricingView(this.view, this.prices);
    this.schedule();
  }

  reset(prices?: Prices): void {
    if (prices) this.prices = { ...prices };
    this.view = initialView();
    syncPricingView(this.view, this.prices);
    this.flush();
  }

  apply = (e: RawEvent): void => {
    reduce(this.view, e, this.prices);
    this.schedule();
  };

  hydrate = (state: unknown): void => {
    hydrateFromState(this.view, state);
    this.schedule();
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): Snapshot => this.snap;

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.snap = { view: this.view, version: this.snap.version + 1 };
    for (const l of this.listeners) l();
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.snap = { view: this.view, version: this.snap.version + 1 };
      for (const l of this.listeners) l();
    }, this.throttleMs);
  }
}
