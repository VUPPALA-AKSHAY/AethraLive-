import { activityFor, type Activity } from './activity.js';
import { activityText, continuationPrefix } from './telegram-format.js';
import type { WidgetStatus } from './widget.js';
export type RawEvent = { type: string; data?: Record<string, unknown>; activity?: Activity; [key: string]: unknown };
export type Action =
  | { kind: 'text'; id: string; key: string; text: string; format?: 'plain' | 'thought' | 'tool'; title?: string; epoch?: number; panel?: import('./telegram-ui.js').Panel }
  | { kind: 'document'; id: string; filename: string; base64: string; epoch?: number }
  | { kind: 'status'; id: string; status: WidgetStatus; epoch?: number };
type Block = { key: string; text: string; part: number; name?: string; input?: string; ended?: boolean };
export type StreamState = { blocks?: Record<string, Block> };
export const MAX_TEXT = 3600;
export const DOCUMENT_CHUNK = 512 * 1024;
export const escapeHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function telegramText(a: Extract<Action, { kind: 'text' }>): string {
  return activityText(a);
}
function cut(text: string, size: number): [string, string] {
  let end = Math.min(size, text.length);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return [text.slice(0, end), text.slice(end)];
}
export function render(event: RawEvent, sequence: number, previous: StreamState): { actions: Action[]; state: StreamState } {
  const a = activityFor(event), actions: Action[] = [];
  const blocks = structuredClone(previous.blocks ?? {});
  const state: StreamState = { blocks };
  if (!a || event.suppressed) return { actions, state };
  const id = `${a.agent}:${a.session}:${a.kind}:${a.id}`;
  const block = blocks[id] ?? { key: `event-${sequence}`, text: '', part: 1 };
  function text(value: string, key = block.key, format: 'plain' | 'thought' | 'tool' = 'plain', title?: string) {
    if (value) actions.push({ kind: 'text', id: '', key, text: value, format, ...(title ? { title } : {}) });
  }
  function documents(content: string) {
    const bytes = Buffer.from(content);
    for (let offset = 0, part = 1; offset < bytes.length; offset += DOCUMENT_CHUNK, part++) actions.push({ kind: 'document', id: '', filename: `output-${sequence}.txt${bytes.length > DOCUMENT_CHUNK ? `.part-${part}` : ''}`, base64: bytes.subarray(offset, offset + DOCUMENT_CHUNK).toString('base64') });
  }
  if (a.kind === 'text' || a.kind === 'thought') {
    if (a.phase === 'start') { blocks[id] = block; return { actions, state }; }
    if (block.ended) return { actions, state };
    if (a.phase === 'end' && block.text) { block.ended = true; blocks[id] = block; return { actions, state }; }
    const format = a.kind === 'thought' ? 'thought' : 'plain';
    if (a.text) block.text += a.text;
    while (block.text.length > MAX_TEXT) {
      // Reflow the current edit at a line boundary. Continuations keep their
      // column names and code language even when a delta splits a row.
      const newline = block.text.lastIndexOf('\n', MAX_TEXT - 1);
      const size = newline >= MAX_TEXT / 2 ? newline + 1 : MAX_TEXT;
      const [piece, tail] = cut(block.text, size);
      text(piece, block.key, format);
      block.part++;
      block.key = `event-${sequence}-part-${block.part}`;
      const prefix = continuationPrefix(piece, tail);
      block.text = (prefix.length < MAX_TEXT / 3 ? prefix : '') + tail;
    }
    if (a.text) text(block.text, block.key, format);
    block.ended = a.phase === 'end'; blocks[id] = block;
  } else if (a.kind === 'tool') {
    block.name = a.title || block.name || 'Tool'; block.input = a.input ?? block.input;
    const title = cut(block.name, 160)[0] + ' · ' + cut(a.state ?? 'Running', 35)[0];
    const content = [block.input, a.text].filter(Boolean).join('\n\n');
    if (content.length > MAX_TEXT) { text(block.input?.slice(0, 250) || 'Full output attached.', block.key, 'tool', title); documents(content); }
    else text(content || a.state || 'Preparing', block.key, 'tool', title);
    blocks[id] = block;
  } else if (a.kind === 'status') {
    const timestamp = typeof event.created === 'number' ? new Date(event.created) : undefined;
    actions.push({ kind: 'status', id: '', status: { session: a.session.slice(0, 120), state: a.state ?? 'Idle', event: a.agent.slice(0, 100), detail: a.text?.slice(0, 100) || a.state || 'Idle', at: timestamp && !Number.isNaN(timestamp.valueOf()) ? timestamp.toISOString() : '' } });
    if (a.text) text(a.text, `event-${sequence}`, 'tool', a.state);
  } else if (a.text || a.title) {
    const content = [a.title, a.text].filter(Boolean).join('\n');
    if (content.length > MAX_TEXT) documents(content); else text(content, `event-${sequence}`);
  }
  actions.forEach((action, index) => { action.id = `v2-${sequence}:${index}`; });
  return { actions, state };
}
