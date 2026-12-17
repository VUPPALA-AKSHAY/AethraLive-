import { OpenCode } from '@opencode/client';
import { Service } from '@opencode/client/service';
import { setTimeout as delay } from 'node:timers/promises';
import type { RawEvent } from './protocol.js';
import { openCodeActivity } from './activity.js';
import { openCodeControls, openCodeFeatures, type ControlResult } from './controls.js';
import type { ControlId } from './catalog.js';
import { projectPath } from './lifecycle.js';

export interface AgentAdapter {
  label: string;
  desktop?: import('./catalog.js').Desktop;
  availableCommands?(): readonly { name: string; description: string; skill?: boolean }[];
  features?(): ControlId[];
  details?(): import('./telegram-ui.js').AgentDetails;
  /** Return the effective ID if the agent needs an independent conversation. */
  select?(session: string, allowNew?: boolean): Promise<string | void>;
  readonly telegramMode?: 'shared' | 'copy' | 'new';
  create?(): Promise<string>;
  onPause?(): void;
  connectionHint?(): string | undefined;
  close?(): void;
  busy?(): boolean;
  readonly disconnected?: AbortSignal;
  sessions(signal?: AbortSignal): Promise<{ id: string; name: string; parent?: string; directory?: string; updated?: number }[]>;
  watch(session: string, signal: AbortSignal, onReady?: () => void): AsyncIterable<RawEvent>;
  /** Serial agents can buffer Telegram follow-ups without blocking approval polling. */
  enqueue?(session: string, text: string, signal: AbortSignal): Promise<number>;
  prompt?(session: string, text: string, signal: AbortSignal): Promise<void>;
  control?(session: string, command: string, signal: AbortSignal): Promise<ControlResult>;
}
export async function openCodeAdapter(url?: string, project?: string): Promise<AgentAdapter> {
  const endpoint = url ? undefined : await Service.discover();
  if (!url && !endpoint) throw new Error('No running OpenCode service found. Open OpenCode first, or pass --opencode-url for its existing service.');
  const client = OpenCode.make({ baseUrl: url ?? endpoint!.url, headers: endpoint ? Service.headers(endpoint) :
    process.env.OPENCODE_TOKEN ? { authorization: `Bearer ${process.env.OPENCODE_TOKEN}` } : undefined });
  return fromClient(client, project);
}

export function fromClient(client: Pick<ReturnType<typeof OpenCode.make>, 'session' | 'event'> & Partial<ReturnType<typeof OpenCode.make>>, project?: string): AgentAdapter {
  const parents = new Map<string, string | undefined>();
  const allowed = (directory?: string) => project === undefined || (!!directory && projectPath(directory) === projectPath(project));
  return {
    label: 'OpenCode',
    features: () => openCodeFeatures(client),
    control: openCodeControls(client, allowed),
    async prompt(session, text, signal) {
      await client.session.prompt({ sessionID: session, text, delivery: 'queue' }, { signal });
    },
    async sessions(signal) {
      const sessions: Awaited<ReturnType<AgentAdapter['sessions']>> = [];
      let cursor: string | undefined;
      do {
        const result = await client.session.list({ cursor, limit: 100 }, { signal });
        for (const s of result.data) {
          if (!allowed(s.location?.directory)) continue;
          parents.set(s.id, s.parentID);
          sessions.push({ id: s.id, name: s.title ?? s.id, parent: s.parentID, directory: s.location?.directory, updated: s.time?.updated });
        }
        cursor = result.cursor.next ?? undefined;
      } while (cursor);
      return sessions;
    },
    async *watch(session, signal, onReady) {
      let disconnected = false;
      while (!signal.aborted) {
        try {
          for await (const event of client.event.subscribe({ signal })) {
            if (signal.aborted) return;
            const raw = event as unknown as RawEvent;
            if (raw.type === 'server.connected') {
              disconnected = false;
              onReady?.();
              if (typeof client.session.get === 'function') {
                try {
                  const info = await client.session.get({ sessionID: session }, { signal });
                  const busy = (info.time.busy ?? 0) > (info.time.idle ?? 0);
                  yield { type: 'session.status', created: Date.now(), data: { sessionID: session, status: { type: busy ? 'busy' : 'idle' } } };
                } catch { /* Capture can still proceed; never start or alter the agent. */ }
              }
              continue;
            }
            if (raw.type === 'session.created' && typeof raw.data?.sessionID === 'string') {
              parents.set(raw.data.sessionID, typeof raw.data.parentID === 'string' ? raw.data.parentID : undefined);
            }
            // Include descendants, but never attribute location-wide events to this session.
            let id = raw.data?.sessionID;
            const seen = new Set<string>();
            while (typeof id === 'string' && !seen.has(id)) {
              if (id === session) {
                const activity = openCodeActivity(raw);
                yield { ...raw, ...(activity ? { activity: { ...activity, root: raw.data?.sessionID === session } } : {}) }; break;
              }
              seen.add(id); id = parents.get(id);
            }
          }
        } catch { if (signal.aborted) return; }
        if (signal.aborted) return;
        if (!disconnected) yield { type: 'aethralive.capture-gap', created: Date.now(), data: { sessionID: session,
          notice: 'OpenCode event connection ended. Events during this gap cannot be replayed by the live stream. Reconnecting.' } };
        disconnected = true;
        await delay(2000, undefined, { signal }).catch(() => {});
      }
    },
  };
}
