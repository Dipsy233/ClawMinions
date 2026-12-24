/**
 * Pure scroll-follow state machine for chat feeds.
 *
 * Separates user scroll intent from programmatic stick-to-bottom updates so
 * high-frequency streaming output can never trap or yank the user back to the bottom.
 */
export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export const PIN_REATTACH_THRESHOLD_PX = 36;

export class ScrollFollowState {
  pinned: boolean;
  private programmatic = false;
  private guardUntil = 0;
  private last: Pick<ScrollMetrics, 'scrollTop' | 'scrollHeight'> = { scrollTop: 0, scrollHeight: 0 };

  constructor(initialPinned = true) {
    this.pinned = initialPinned;
  }

  /** Called when the user explicitly interacts to move away (wheel up, drag scrollbar, touch, PgUp/Up/Home). */
  onUserDetach(): void {
    this.pinned = false;
    this.programmatic = false;
    this.guardUntil = 0;
  }

  /** Mark a streaming or ResizeObserver stick-to-bottom jump without extending a sticky guard. */
  beginAutoFollow(): boolean {
    if (!this.pinned) return false;
    this.programmatic = true;
    return true;
  }

  /** Explicit user jump ("回到底部") or initial room mount pin; still immediately breakable by onUserDetach(). */
  beginExplicitPin(now: number, guardMs = 180): void {
    this.pinned = true;
    this.programmatic = true;
    this.guardUntil = now + guardMs;
  }

  /** Clear single-shot programmatic flag after the scroll event or next animation frame. */
  clearProgrammatic(): void {
    this.programmatic = false;
  }

  /**
   * Process a scroll event and return whether the caller should force scrollTop back to bottom.
   * Only returns `repin: true` during an explicit pin guard or when only the layout moved; never fights user detach.
   */
  onScroll(metrics: ScrollMetrics, now: number): { pinned: boolean; repin: boolean; consumedProgrammatic: boolean } {
    const distanceFromBottom = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
    const nearBottom = distanceFromBottom < PIN_REATTACH_THRESHOLD_PX;
    // Rows above that shrink pull scrollTop up as well, so only an upward move over stable content is the user leaving.
    const movedUp = metrics.scrollTop < this.last.scrollTop && metrics.scrollHeight >= this.last.scrollHeight;
    this.last = metrics;

    if (this.programmatic) {
      this.programmatic = false;
      if (nearBottom) {
        return { pinned: this.pinned, repin: false, consumedProgrammatic: true };
      }
      // If a user scroll landed in the same tick and moved away from bottom, respect the user.
    }

    // Layout changes between a scroll and its event leave a gap too: close it instead of letting go.
    if (!nearBottom && this.pinned && (!movedUp || now < this.guardUntil)) {
      return { pinned: true, repin: true, consumedProgrammatic: false };
    }

    if (now >= this.guardUntil) {
      this.guardUntil = 0;
    }

    this.pinned = nearBottom;
    return { pinned: this.pinned, repin: false, consumedProgrammatic: false };
  }
}
