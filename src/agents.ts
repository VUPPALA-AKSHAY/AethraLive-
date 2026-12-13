import { existsSync, readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openCodeAdapter, type AgentAdapter } from './adapter.js';
import { readable, type Activity } from './activity.js';
import type { RawEvent } from './protocol.js';
import { remoteAgents, runtimeCatalog, type RuntimeId } from './catalog.js';

export const RUNTIMES = remoteAgents;
export const AGENTS = [...RUNTIMES, 'jsonl'];
export async function agentAdapter(name: string, options: { url?: string; events?: string; session?: string; observe?: boolean; signal?: AbortSignal; project?: string } = {}): Promise<AgentAdapter> {
  if (name === 'codex' && (options.events || options.observe)) return codexAdapter(options.events);
  if (options.observe || (options.events && name !== 'jsonl')) throw new Error('File observation is available for Codex and JSONL only.');
  if (name === 'opencode') return openCodeAdapter(options.url, options.project);
  if (Object.hasOwn(runtimeCatalog, name) && name !== 'opencode') {
    const { launchAcp, launchers } = await import('./acp.js');
    return launchAcp(launchers[name as Exclude<RuntimeId, 'opencode'>](), options.signal);
  }
  if (name === 'jsonl' && options.events) return logAdapter(resolve(options.events), 'external', options.session);
  throw new Error('Choose --agent ' + AGENTS.join('|') + ' (--events FILE required for jsonl).');
}
export function codexActivity(record: any, session: string): Activity | undefined {
  const p = record.payload ?? {}, a: Activity = { agent: 'Codex', session, id: p.call_id ?? p.id ?? p.turn_id ?? record.timestamp ?? 'event', kind: 'notice', root: true };
  if (record.type === 'event_msg') {
    const states: Record<string, string> = { task_started: 'Running', task_complete: 'Completed', turn_aborted: 'Stopped', task_failed: 'Failed' };
    if (states[p.type]) return { ...a, kind: 'status', state: states[p.type] };
    return;
  }
  if (record.type !== 'response_item') return;
  if (p.type === 'message' && p.role === 'assistant') return { ...a, kind: 'text', phase: 'end', text: readable(p.content) };
  if (p.type === 'reasoning') { const text = readable(p.summary); return text ? { ...a, kind: 'thought', phase: 'end', text } : undefined; }
  if (['function_call', 'custom_tool_call'].includes(p.type)) {
    let input = p.arguments ?? p.input;
    if (typeof input === 'string') { try { input = JSON.parse(input); } catch {} }
    return { ...a, kind: 'tool', title: p.name, input: readable(input), state: 'Running' };
  }
  if (['function_call_output', 'custom_tool_call_output'].includes(p.type)) {
    let output = p.output;
    if (typeof output === 'string') { try { const parsed = JSON.parse(output); if (parsed.output !== undefined) output = parsed.output; } catch {} }
    return { ...a, kind: 'tool', text: readable(output), state: 'Completed' };
  }
}
function activityRecord(record: any): Activity | undefined {
  const a = record.activity ?? record;
  if (!a || !['text','thought','tool','status','notice'].includes(a.kind) || typeof a.agent !== 'string' || typeof a.session !== 'string' || typeof a.id !== 'string') return;
  for (const key of ['text', 'title', 'input', 'state']) if (a[key] !== undefined && typeof a[key] !== 'string') return;
  if (a.phase !== undefined && !['start','delta','end'].includes(a.phase)) return;
  return a;
}
export function logAdapter(path: string, mode: 'codex' | 'external', sessionHint = 'external'): AgentAdapter {
  let session = sessionHint, directory: string | undefined;
  if (mode === 'codex') {
    const fd = openSync(path, 'r'); const head = Buffer.alloc(64 * 1024);
    const length = readSync(fd, head, 0, head.length, 0); closeSync(fd);
    const meta = JSON.parse(head.subarray(0, length).toString('utf8').split('\n')[0]); session = meta.payload?.id ?? sessionHint;
    if (typeof meta.payload?.cwd === 'string') directory = meta.payload.cwd;
  }
  return {
    label: mode === 'codex' ? 'Codex' : 'External agent',
    async sessions() { return [{ id: session, ...(directory ? { directory, updated: statSync(path).mtimeMs } : {}), name: `${mode === 'codex' ? 'Codex' : 'External agent'} · ${basename(path)}` }]; },
    async *watch(selected, signal) {
      let offset = statSync(path).size, pending = Buffer.alloc(0), offline = false;
      while (!signal.aborted) {
        try {
          const size = statSync(path).size;
          if (size < offset) { offset = 0; pending = Buffer.alloc(0); }
          if (size > offset) {
            const fd = openSync(path, 'r'); const bytes = Buffer.alloc(Math.min(size - offset, 512 * 1024));
            let count: number;
            try { count = readSync(fd, bytes, 0, bytes.length, offset); } finally { closeSync(fd); }
            offset += count;
            pending = Buffer.concat([pending, bytes.subarray(0, count)]);
            let end: number;
            while ((end = pending.indexOf(10)) >= 0) {
              const line = pending.subarray(0, end).toString('utf8'); pending = pending.subarray(end + 1);
              if (!line.trim()) continue;
              const record = JSON.parse(line);
              const activity = mode === 'codex' ? codexActivity(record, session) : activityRecord(record);
              if (activity && activity.session === selected) yield { type: 'activity', created: Date.parse(record.timestamp) || Date.now(), activity };
            }
            if (pending.length > 16 * 1024 * 1024) throw new Error('Source record too large.');
          }
          offline = false;
        } catch {
          if (!offline) yield { type: 'activity', created: Date.now(), activity: { agent: mode === 'codex' ? 'Codex' : 'External agent', session: selected, id: 'source-offline', kind: 'status', state: 'Offline', root: true } };
          offline = true;
        }
        await delay(150, undefined, { signal }).catch(() => {});
      }
    },
  };
}
export function codexAdapter(explicit?: string): AgentAdapter {
  if (explicit) return logAdapter(resolve(explicit), 'codex');
  const root = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
  if (!existsSync(root)) throw new Error('No Codex session logs found. Use --events FILE for an existing session log.');
  const bySession = new Map<string, AgentAdapter>();
  return {
    label: 'Codex',
    async sessions() {
      // Re-scan on /continue so chats created while muted can be followed.
      const files = readdirSync(root, { recursive: true }).filter(f => typeof f === 'string' && f.endsWith('.jsonl'))
        .flatMap(f => {
          const path = join(root, String(f));
          try { return [{ path, updated: statSync(path).mtimeMs }]; } catch { return []; }
        }).sort((a, b) => b.updated - a.updated).slice(0, 100);
      const sessions = [];
      for (const file of files) {
        try {
          const adapter = logAdapter(file.path, 'codex');
          const [session] = await adapter.sessions();
          bySession.set(session.id, adapter);
          sessions.push(session);
        } catch { /* A newly created log may still have a partial header. */ }
      }
      return sessions;
    },
    watch(session, signal) { const adapter = bySession.get(session); if (!adapter) throw new Error('Codex session not found.'); return adapter.watch(session, signal); },
  };
}
