/**
 * Continuous position on the track, in milliseconds.
 *
 * It moves every frame, so it stays outside React state: subscribers write it straight to a style.
 */
export class Playhead {
  private listeners = new Set<(ms: number) => void>();
  private position: number;

  constructor(ms = 0) {
    this.position = ms;
  }

  get ms(): number {
    return this.position;
  }

  move(ms: number): void {
    if (ms === this.position) return;
    this.position = ms;
    for (const listener of this.listeners) listener(ms);
  }

  subscribe(listener: (ms: number) => void): () => void {
    this.listeners.add(listener);
    listener(this.position);
    return () => { this.listeners.delete(listener); };
  }
}
