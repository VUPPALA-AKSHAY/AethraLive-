import { activityFor, isInterrupted } from './activity.js';
import { Journal } from './local.js';
import type { RawEvent } from './protocol.js';

/** Pairing and source observation survive a stopped run; its outgoing generation does not. */
export class LiveQueue {
  epoch = Date.now();
  controller = new AbortController();
  stopped = false;
  private completed = false;
  constructor(readonly journal: Journal, public root: string) {
    // Reattachment is live-only. Old content remains on disk, never replays after the user stopped.
    journal.discardPending();
  }
  /** Re-roots after /continue or /new. The old generation's undelivered events stay on disk. */
  switchRoot(next: string) {
    if (next === this.root) return false;
    this.root = next;
    this.controller.abort(); this.controller = new AbortController();
    this.epoch++;
    this.journal.discardPending();
    this.stopped = false; this.completed = false;
    return true;
  }
  receive(event: RawEvent): boolean {
    const a = activityFor(event);
    if (!a) { this.journal.append(event); return false; }
    const root = a.root !== false && a.session === this.root;
    let changed = false;
    const idleStop = root && a.kind === 'status' && a.state === 'Idle' && !this.completed && !this.stopped;
    if (root && (isInterrupted(a) || idleStop) && !this.stopped) {
      this.controller.abort(); this.controller = new AbortController(); this.epoch++;
      this.journal.discardPending(); this.stopped = true; changed = true;
    } else if (root && a.kind === 'status' && a.state === 'Running') { this.stopped = false; this.completed = false; }
    const completedNow = root && a.kind === 'status' && ['Completed', 'Failed'].includes(a.state ?? '');
    if (completedNow) { this.completed = true; this.stopped = true; }
    if (this.stopped && !changed && !completedNow) {
      // Keep suppressed native data locally without leaving it pending for later delivery.
      this.journal.append({ ...event, suppressed: true });
      return changed;
    }
    this.journal.append(event);
    return changed;
  }
}
