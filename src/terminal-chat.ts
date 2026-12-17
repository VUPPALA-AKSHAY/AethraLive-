import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import type { Activity } from './activity.js';
import type { AgentAdapter } from './adapter.js';

const printable = (value: string) => stripVTControlCharacters(value).replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '');

/** One terminal and one Telegram chat submit through the same ACP connection. */
export function terminalChat(current: () => { adapter: AgentAdapter; session: string }, signal: AbortSignal, stop: () => void) {
  const input = createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
  const write = (line: string) => {
    if (signal.aborted) return;
    console.log('\n' + printable(line));
    if (process.stdin.isTTY) input.prompt(true);
  };
  let ready = false;
  let response = '';
  input.once('SIGINT', stop);
  input.once('close', () => { if (!signal.aborted) stop(); });
  signal.addEventListener('abort', () => input.close(), { once: true });
  input.on('line', async line => {
    const text = line.trim();
    if (!text || signal.aborted) return;
    if (text === '/exit') { stop(); return; }
    if (!ready) { write('Wait for the shared chat to connect.'); return; }
    const { adapter, session } = current();
    try {
      if (text === '/stop' || text === '/status') {
        const result = await adapter.control?.(session, text, signal);
        if (result) write(result.text.replace(/<[^>]+>/g, ''));
        return;
      }
      if (!adapter.enqueue) throw new Error('Agent unavailable.');
      const position = await adapter.enqueue(session, text, signal);
      if (position) write('Queued after the current turn (' + position + ').');
    } catch (error) {
      write(error instanceof Error ? error.message : 'Could not submit your message.');
    }
  });
  function flush() {
    if (response) write('Antigravity: ' + response);
    response = '';
  }
  return {
    ready() {
      ready = true;
      write('Shared Antigravity chat ' + current().session + '\nType here or in Telegram. /status, /stop, /exit');
    },
    incoming(text: string) { write('Telegram: ' + text); },
    observe(activity: Activity) {
      if (activity.kind === 'text') {
        response += activity.text || '';
        if (activity.phase === 'end') flush();
        return;
      }
      if (activity.kind === 'tool' || activity.kind === 'status') flush();
      if (activity.state === 'Waiting for permission') write('Review this request in Telegram with /permissions.');
      if (activity.kind === 'status' && activity.state === 'Failed') write(activity.text || 'The turn failed.');
    },
  };
}
