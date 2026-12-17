import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

// Internal marker, distinct from any record that can appear in the file.
export const transcriptRestored = Symbol('transcript restored');

/** Follow complete JSONL records added after attachment. A new Claude session
 * can initialize MCP before creating its first transcript record. */
export async function* followTranscript(path: string, signal: AbortSignal, onReady?: () => void) {
  const initial = statSync(path, { throwIfNoEntry: false });
  let offset = initial?.size ?? 0;
  let pending = Buffer.alloc(0);
  let skipLine = false;
  let offline = false;
  onReady?.();
  while (!signal.aborted) {
    try {
      const file = statSync(path, { throwIfNoEntry: false });
      if (!file && (initial || offset)) throw new Error('Transcript unavailable.');
      if (file && file.size < offset) {
        // A rewritten history must not replay messages from before attachment.
        offset = file.size;
        pending = Buffer.alloc(0);
        skipLine = false;
      }
      if (file && file.size > offset) {
        const bytes = Buffer.allocUnsafe(Math.min(file.size - offset, 512 * 1024));
        const fd = openSync(path, 'r');
        let count: number;
        try { count = readSync(fd, bytes, 0, bytes.length, offset); }
        finally { closeSync(fd); }
        if (offline) { offline = false; yield transcriptRestored; }
        offset += count;
        pending = Buffer.concat([pending, bytes.subarray(0, count)]);
        let end: number;
        while ((end = pending.indexOf(10)) >= 0 && !signal.aborted) {
          const line = pending.subarray(0, end);
          pending = pending.subarray(end + 1);
          if (skipLine) { skipLine = false; continue; }
          if (!line.length) continue;
          // Attachment can land in the middle of a write. A bad line must
          // never suppress the next complete reply from the same read.
          let record;
          try { record = JSON.parse(line.toString('utf8')); } catch { continue; }
          if (record && typeof record === 'object') yield record;
        }
        if (pending.length > 16 * 1024 * 1024) {
          pending = Buffer.alloc(0);
          skipLine = true;
        }
        if (count && offset < file.size) continue;
      }
      if (offline) { offline = false; yield transcriptRestored; }
    } catch {
      if (!offline) yield null;
      offline = true;
    }
    await delay(150, undefined, { signal }).catch(() => {});
  }
}
