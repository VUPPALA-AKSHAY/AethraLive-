import { activityFor, isInterrupted } from './activity.js';
import { resolve } from 'node:path';
import type { AgentAdapter } from './adapter.js';
import { Journal } from './local.js';
import type { RawEvent } from './protocol.js';

type Chat = Awaited<ReturnType<AgentAdapter['sessions']>>[number];
export const projectPath = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);

/** Only infer a change of chat from fresh activity in the same project.
 * An ambiguous result leaves the watcher muted until the user picks a chat. */
export function resumeChat(chats: Chat[], selected: string, since: number, cwd = process.cwd()) {
  const current = chats.find(chat => chat.id === selected);
  if (current && !current.directory && chats.length > 1) return;
  const directory = projectPath(current?.directory || cwd);
  const roots = chats.filter(chat => !chat.parent && chat.directory && projectPath(chat.directory) === directory);
  const recent = roots.filter(chat => chat.updated && chat.updated >= since)
    .sort((a, b) => b.updated! - a.updated!);
  if (recent.length) return recent[0].updated === recent[1]?.updated ? undefined : recent[0];
  if (chats.length > 1 && (!current?.directory || roots.some(chat => !chat.updated && chat.id !== selected))) return;
  return current;
}

/** Pairing and source observation survive a stopped run; its outgoing generation does not. */
export class LiveQueue {
  epoch = Date.now();
  controller = new AbortController();
  stopped = false;
  pausedAt?: number;
  private completed = false;
  constructor(readonly journal: Journal, public root: string) {
    // Reattachment is live-only. Old content remains on disk, never replays after the user stopped.
    journal.discardPending();
  }
  private resetDelivery() {
    this.controller.abort(); this.controller = new AbortController();
    this.epoch++;
    this.journal.discardPending();
    this.stopped = false; this.completed = false;
  }
  setPaused(paused: boolean) {
    if (paused === (this.pausedAt !== undefined)) return;
    this.pausedAt = paused ? Date.now() : undefined;
    this.resetDelivery();
  }
  /** Re-roots after /continue or /new. The old generation's undelivered events stay on disk. */
  switchRoot(next: string, changedAgent = false) {
    if (!changedAgent && next === this.root) return false;
    this.root = next;
    this.resetDelivery();
    return true;
  }
  receive(event: RawEvent): boolean {
    if (this.pausedAt !== undefined) return false;
    const a = activityFor(event);
    if (!a) { this.journal.append(event); return false; }
    const root = a.root !== false && a.session === this.root;
    let changed = false;
    const idleStop = root && a.kind === 'status' && a.state === 'Idle' && !this.completed && !this.stopped;
    // A transient file read error leaves the source cursor and the running
    // turn intact. Preserve pending output and the original Telegram tool ID.
    const interrupted = event.type !== 'transcript.connection' && isInterrupted(a);
    if (root && interrupted) this.completed = false;
    if (root && (interrupted || idleStop) && !this.stopped) {
      this.controller.abort(); this.controller = new AbortController(); this.epoch++;
      this.journal.discardPending(); this.stopped = true; changed = true;
    } else if (root && a.kind === 'status' && a.state === 'Running') { this.stopped = false; this.completed = false; }
    const completedNow = root && !this.stopped && a.kind === 'status' && ['Completed', 'Failed'].includes(a.state ?? '');
    if (completedNow) { this.completed = true; this.stopped = true; }
    // Background commands may finish after the host closes the turn. Only
    // their terminal results may pass, never new work or a cancelled turn.
    const lateResult = root && this.completed && a.kind === 'tool' && ['Completed', 'Failed', 'Cancelled'].includes(a.state ?? '');
    if (this.stopped && !changed && !completedNow && !lateResult) {
      // Keep suppressed native data locally without leaving it pending for later delivery.
      this.journal.append({ ...event, suppressed: true });
      return changed;
    }
    this.journal.append(event);
    return changed;
  }
}
