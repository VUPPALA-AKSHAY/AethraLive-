import { randomUUID } from 'node:crypto';
import { EventEmitter, on } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentAdapter } from './adapter.js';
import type { RawEvent } from './protocol.js';
import { sharedControls } from './catalog.js';

export const appUri = 'ui://aethralive/telegram.html';
export const appMime = 'text/html;profile=mcp-app';
const offline = 'Open the AethraLive setup card in your Antigravity App chat to receive Telegram messages.';

/** The inline MCP App is the only surface that can post into its owning
 * conversation. It can never request a different conversation by ID. */
export function antigravityApp() {
  const session = randomUUID();
  const events = new EventEmitter();
  const replies = new Map<string, number>();
  let key = '', lastSeen = 0, closed = false;
  let pending: { id: string; text: string; taken: boolean; done: (ok: boolean) => void } | undefined;
  const available = () => !closed && Date.now() - lastSeen < 15000;
  const emit = (activity: object) => events.emit('activity', { type: 'activity', created: Date.now(),
    activity: { agent: 'Antigravity', session, root: true, ...activity } });
  const active = new Set<string>();
  const tools = new Map<string, Map<string, { id: string; input: string }>>();
  const start = (id: string) => {
    if (!active.size) emit({ id, kind: 'status', state: 'Running' });
    active.add(id);
  };
  const finish = (id: string, state: 'Completed' | 'Failed') => {
    replies.delete(id);
    tools.delete(id);
    if (active.delete(id) && !active.size) emit({ id, kind: 'status', state });
  };
  const expire = () => {
    const now = Date.now();
    for (const [id, expiry] of replies) if (expiry <= now) finish(id, 'Failed');
  };
  const cancel = () => {
    pending?.done(false);
    pending = undefined;
    replies.clear();
    tools.clear();
    active.clear();
  };
  const adapter: AgentAdapter = {
    label: 'Antigravity', desktop: 'antigravity', telegramMode: 'shared',
    features: () => ['status', 'commands', ...sharedControls],
    async sessions() { return [{ id: session, name: 'Antigravity App', directory: process.cwd() }]; },
    async control(id, command) {
      if (id !== session || command !== '/status') throw new Error('Use the open Antigravity App chat to manage this conversation.');
      return { text: available() ? 'Shared Antigravity App chat. Keep the setup card open.' : offline };
    },
    async prompt(id, text, signal) {
      signal.throwIfAborted();
      if (id !== session || !available()) throw new Error(offline);
      if (pending) throw new Error('Still delivering the last Telegram message.');
      const ack = Promise.withResolvers<boolean>();
      const message = pending = { id: randomUUID(), text, taken: false, done: ack.resolve };
      events.emit('ready');
      const timer = setTimeout(() => ack.resolve(false), 12000);
      const abort = () => ack.resolve(false);
      signal.addEventListener('abort', abort, { once: true });
      try {
        if (!await ack.promise) {
          finish(message.id, 'Failed');
          throw new Error('Antigravity could not confirm delivery. Check the laptop chat before resending.');
        }
      } finally {
        if (pending === message) pending = undefined;
        signal.removeEventListener('abort', abort);
        clearTimeout(timer);
      }
    },
    async *watch(id, signal, onReady) {
      if (id !== session) throw new Error(offline);
      const stream = on(events, 'activity', { signal });
      onReady?.();
      try { for await (const [event] of stream) yield event as RawEvent; }
      catch (error) { if (!signal.aborted) throw error; }
    },
    connectionHint: () => available() ? undefined : offline,
    onPause: cancel,
    close() { closed = true; key = ''; cancel(); events.emit('ready'); },
  };
  return {
    adapter,
    // A second invocation cannot move an active Telegram link to another card.
    attach() {
      if (closed || available()) return;
      cancel();
      key = randomUUID();
      events.emit('ready');
      return key;
    },
    async poll(view: string, ack: { id: string; accepted: boolean } | undefined, signal: AbortSignal) {
      if (!key || view !== key || closed) return;
      lastSeen = Date.now();
      expire();
      if (ack && pending?.taken && pending.id === ack.id) {
        if (ack.accepted && replies.has(ack.id)) start(ack.id);
        if (!ack.accepted) finish(ack.id, 'Failed');
        pending.done(ack.accepted);
        pending = undefined;
      }
      if (!pending || pending.taken) {
        const wake = new AbortController();
        const ready = () => wake.abort();
        events.once('ready', ready);
        try { await delay(7000, undefined, { signal: AbortSignal.any([signal, wake.signal]) }); }
        catch { signal.throwIfAborted(); }
        finally { events.off('ready', ready); }
      }
      if (closed || key !== view) return;
      lastSeen = Date.now();
      if (!pending || pending.taken) return {};
      // Never replay after an uncertain response or a card reload.
      pending.taken = true;
      replies.set(pending.id, lastSeen + 3600000);
      return { id: pending.id, text: pending.text };
    },
    progress(id: string, text: string, tool?: string, state?: 'Running' | 'Completed' | 'Failed', toolCallId?: string) {
      expire();
      if (closed || !replies.has(id)) return false;
      start(id);
      if (tool) {
        const calls = tools.get(id) ?? new Map<string, { id: string; input: string }>();
        tools.set(id, calls);
        const key = toolCallId ? 'call:' + toolCallId : 'name:' + tool;
        const call = calls.get(key) ?? { id: randomUUID(), input: text };
        if (state === 'Completed' || state === 'Failed') calls.delete(key);
        else calls.set(key, call);
        emit({ id: call.id, kind: 'tool', title: tool, state: state ?? 'Running',
          input: call.input, text: text === call.input ? undefined : text });
      } else emit({ id: randomUUID(), kind: 'notice', text });
      return true;
    },
    reply(id: string, text: string) {
      expire();
      if (closed || !replies.has(id)) return false;
      if (pending?.id === id) pending.done(true);
      start(id);
      emit({ id, kind: 'text', phase: 'end', text });
      finish(id, 'Completed');
      return true;
    },
  };
}

// Runs in the host's sandboxed MCP App iframe. No network or browser storage.
async function card() {
  const status = document.querySelector('output')!;
  const link = document.querySelector('button')!;
  let seq = 0;
  const calls = new Map<number, (data: any) => void>();
  const request = (method: string, params: object) => new Promise<any>((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { calls.delete(id); reject(); }, 14000);
    calls.set(id, data => {
      clearTimeout(timer);
      calls.delete(id);
      if (data.error || data.result?.isError) reject();
      else resolve(data.result);
    });
    window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
  });
  const tool = Promise.withResolvers<any>();
  window.addEventListener('message', ({ source, data }) => {
    if (source !== window.parent || data?.jsonrpc !== '2.0') return;
    if (data.method === 'ui/notifications/tool-result') tool.resolve(data.params);
    else if (!data.method) calls.get(data.id)?.(data);
  });
  try {
    const host = await request('ui/initialize', {
      appInfo: { name: 'AethraLive', version: '1' }, protocolVersion: '2026-01-26', appCapabilities: {},
    });
    window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
    const data = await tool.promise;
    const view = data._meta?.aethraliveView;
    const url = data.content?.[0]?.text?.match(/https:\/\/t\.me\/\w{5,32}\?start=[\w-]{43}/)?.[0];
    if (url) {
      link.hidden = false;
      link.onclick = () => { void request('ui/open-link', { url }).catch(() => { status.textContent = 'Use the private link in the setup response.'; }); };
    }
    if (!view) { status.textContent = data.content?.[0]?.text || 'See the setup response.'; return; }
    if (!host.hostCapabilities?.message) { status.textContent = 'This host cannot receive chat messages. Use the shared Antigravity terminal.'; return; }
    status.textContent = 'Keep this card open to receive Telegram messages in this chat.';
    let ack;
    while (true) {
      const result = await request('tools/call', { name: 'aethralive_inbox', arguments: { view, ack } });
      const message = result.structuredContent;
      ack = undefined;
      if (!message?.id) continue;
      const text = 'From your paired Telegram chat. Reply there once with aethralive_reply using requestId ' +
        message.id + ' and your final answer. Use aethralive_progress with the same ID for visible progress and tool status. ' +
          'Report each tool start and outcome. Reuse a unique toolCallId per call. ' +
          'Exclude private reasoning, credentials and raw arguments.\n\n' + message.text;
      try {
        await request('ui/message', { role: 'user', content: [{ type: 'text', text }] });
        ack = { id: message.id, accepted: true };
        status.textContent = 'Telegram message sent to this chat.';
      } catch {
        ack = { id: message.id, accepted: false };
        status.textContent = 'Delivery unconfirmed. Check this chat before resending.';
      }
    }
  } catch { status.textContent = 'Card offline. Ask Antigravity to run AethraLive setup again.'; }
}

export const appHtml = '<!doctype html><meta charset="utf-8"><style>body{color-scheme:light dark;font:14px/1.45 system-ui;margin:12px}output{display:block;margin:4px 0}button{padding:6px 12px;border-radius:8px;cursor:pointer}</style>' +
  '<strong>AethraLive</strong><output>Connecting to this chat\u2026</output><button hidden>Open Telegram</button><script>(' + card.toString() + ')()</script>';
