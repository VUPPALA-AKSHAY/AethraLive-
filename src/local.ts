import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, type RawEvent, type StreamState, type Action } from './protocol.js';

export function saveJson(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
    // Windows readers can briefly block a replace. Keep the old file intact
    // and retry only the rename, with at most 155 ms of total backoff.
    for (let wait = 5; ; wait *= 2) {
      try { renameSync(temporary, path); return; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const locked = code === 'EBUSY' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'));
        if (!locked || wait > 80) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
      }
    }
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* Preserve the original write error. */ }
    throw error;
  }
}
export function readJson<T>(path: string, fallback: T): T {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback;
}
export type Checkpoint = { next: number; stream: StreamState };
export class Journal {
  events: RawEvent[];
  checkpoint: Checkpoint;
  private path: string;
  private checkpointPath: string;
  private revision = 0;
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.path = join(directory, 'events.jsonl');
    this.checkpointPath = join(directory, 'checkpoint.json');
    if (!existsSync(this.path)) writeFileSync(this.path, '', { mode: 0o600 });
    const bytes = readFileSync(this.path);
    const last = bytes.lastIndexOf(10);
    // Only a torn final append can be discarded. Completed invalid records are an error.
    if (last + 1 < bytes.length) truncateSync(this.path, last + 1);
    this.events = bytes.subarray(0, last + 1).toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    this.checkpoint = readJson(this.checkpointPath, { next: 0, stream: {} });
    if (this.checkpoint.next > this.events.length) throw new Error('Journal checkpoint exceeds available history.');
  }
  append(event: RawEvent) {
    const fd = openSync(this.path, 'a', 0o600);
    try { appendFileSync(fd, JSON.stringify(event) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
    this.events.push(event);
  }
  async drain(send: (action: Action) => Promise<void>, signal?: AbortSignal) {
    while (this.checkpoint.next < this.events.length && !signal?.aborted) {
      const revision = this.revision;
      const index = this.checkpoint.next;
      const end = Math.min(this.events.length, index + 100);
      let stream = this.checkpoint.stream;
      const actions: Action[] = [];
      for (let i = index; i < end; i++) {
        const result = render(this.events[i], i, stream); stream = result.state;
        for (const action of result.actions) {
          const last = actions.at(-1);
          if (last?.kind === 'text' && action.kind === 'text' && last.key === action.key) actions[actions.length - 1] = action;
          else actions.push(action);
        }
      }
      for (const action of actions) {
        if (signal?.aborted || revision !== this.revision) return;
        await send(action);
      }
      if (signal?.aborted || revision !== this.revision) return;
      this.checkpoint = { next: end, stream };
      saveJson(this.checkpointPath, this.checkpoint);
    }
  }
  get pending() { return this.events.length - this.checkpoint.next; }
  discardPending() {
    this.revision++;
    this.checkpoint = { next: this.events.length, stream: {} };
    saveJson(this.checkpointPath, this.checkpoint);
  }
}
