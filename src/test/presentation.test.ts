import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { render, telegramText, type RawEvent, type Action } from '../protocol.js';
import { Journal } from '../local.js';
import { LiveQueue } from '../lifecycle.js';
import { Store } from '../store.js';
import { createRelay } from '../relay.js';
import { codexActivity, logAdapter } from '../agents.js';

function fixture() {
  const path = mkdtempSync(join(tmpdir(), 'aethralive-live-'));
  return { path, cleanup() { if (resolve(path).startsWith(resolve(tmpdir()) + sep)) rmSync(path, { recursive: true, force: true }); } };
}
const event = (type: string, data: Record<string, unknown> = {}): RawEvent => ({ type, created: 1000, data: { sessionID: 'root', ...data } });

test('assistant text is actual text, thought is expandable, end payload is not repeated, native secrets are not rendered', () => {
  const raw = event('session.reasoning.delta', { assistantMessageID: 'internal-message-id', delta: 'Read the code <carefully> & check it.', native: { secret: 'private-metadata' } });
  const thought = render(raw, 0, {});
  const action = thought.actions[0]; assert.equal(action.kind, 'text');
  if (action.kind === 'text') {
    const html = telegramText(action);
    assert.match(html, /<blockquote expandable>/); assert.match(html, /&lt;carefully&gt; &amp;/);
    assert.doesNotMatch(html, /internal-message-id|private-metadata|sessionID|reasoning.delta/);
  }
  const end = render(event('session.reasoning.ended', { assistantMessageID: 'internal-message-id', text: raw.data!.delta }), 1, thought.state);
  assert.equal(end.actions.length, 0);
  const text = render(event('session.text.delta', { delta: 'Hello\nActual reply' }), 2, end.state).actions[0];
  assert.equal(text.kind, 'text'); if (text.kind === 'text') assert.equal(telegramText(text), 'Hello\nActual reply');
  assert.equal(render(event('session.usage.updated', { tokens: 999 }), 3, {}).actions.length, 0);
});

test('tool start, input and output update one expandable tool card', () => {
  const start = render(event('session.tool.input.started', { id: 'call', name: 'Read' }), 0, {});
  const input = render(event('session.tool.called', { id: 'call', input: { filePath: 'src/main.ts' } }), 1, start.state);
  const output = render(event('session.tool.success', { id: 'call', content: [{ type: 'text', text: 'actual file contents' }] }), 2, input.state);
  assert.equal((start.actions[0] as any).key, (output.actions[0] as any).key);
  assert.match((output.actions[0] as any).title, /Read · Completed/);
  assert.match((output.actions[0] as any).text, /src\/main.ts[\s\S]*actual file contents/);
});

test('interruption clears pending delivery, suppresses late actions, and next run resumes without re-pairing', async () => {
  const f = fixture();
  try {
    const journal = new Journal(f.path), live = new LiveQueue(journal, 'root');
    live.receive(event('session.execution.started'));
    live.receive(event('session.text.delta', { delta: 'old queued text' }));
    const old = live.epoch, signal = live.controller.signal;
    assert.equal(live.receive(event('session.execution.interrupted')), true);
    assert.equal(signal.aborted, true); assert.ok(live.epoch > old);
    live.receive(event('session.tool.success', { content: 'late output' }));
    const sent: Action[] = []; await journal.drain(async a => { sent.push(a); });
    assert.equal(sent.length, 1); assert.equal(sent[0].kind, 'status');
    assert.equal((sent[0] as any).status.state, 'Stopped');
    live.receive(event('session.execution.started'));
    live.receive(event('session.text.delta', { delta: 'new live text' }));
    await journal.drain(async a => { sent.push(a); });
    assert.ok(sent.some(a => a.kind === 'text' && a.text === 'new live text'));
    assert.ok(!sent.some(a => a.kind === 'text' && /old queued|late output/.test(a.text)));
  } finally { f.cleanup(); }
});

test('an interrupted in-flight drain cannot overwrite the stop checkpoint', async () => {
  const f = fixture();
  try {
    const journal = new Journal(f.path), live = new LiveQueue(journal, 'root');
    live.receive(event('session.text.delta', { delta: 'old' }));
    let release!: () => void, started!: () => void;
    const entered = new Promise<void>(r => { started = r; });
    const drain = journal.drain(async () => { started(); await new Promise<void>(r => { release = r; }); });
    await entered; live.receive(event('session.execution.interrupted')); const checkpoint = journal.checkpoint.next;
    release(); await drain; assert.equal(journal.checkpoint.next, checkpoint);
    assert.equal(journal.pending, 1, 'Stopped state is still pending, old text is not');
  } finally { f.cleanup(); }
});

test('idle pauses an unfinished run, but successful completion preserves its final reply', async () => {
  const f = fixture();
  try {
    const journal = new Journal(f.path), live = new LiveQueue(journal, 'root');
    live.receive(event('session.text.delta', { delta: 'discard when idle interrupts' }));
    live.receive(event('session.status', { status: { type: 'idle' } }));
    const sent: Action[] = []; await journal.drain(async a => { sent.push(a); });
    assert.ok(!sent.some(a => a.kind === 'text'));
    live.receive(event('session.execution.started'));
    live.receive(event('session.text.delta', { assistantMessageID: 'new', delta: 'successful final reply' }));
    live.receive(event('session.execution.succeeded'));
    live.receive(event('session.idle'));
    await journal.drain(async a => { sent.push(a); });
    assert.ok(sent.some(a => a.kind === 'text' && a.text === 'successful final reply'));
    assert.equal(live.stopped, true);
  } finally { f.cleanup(); }
});

test('relay cancels the active send and rejects queued old-generation actions without revoking pairing', async () => {
  const f = fixture(), store = new Store(join(f.path, 'pairing.sqlite'));
  try {
    const p = store.createPair('Laptop'); store.pair(p.token, '101', '101'); const device = store.authenticate(p.credential);
    let entered!: () => void; const started = new Promise<void>(r => { entered = r; }); let calls = 0;
    const relay = createRelay(store, { async call(_method, _data, signal) {
      calls++; entered(); await new Promise<void>((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    } }, 'test_bot');
    relay.setEpoch(device, 1);
    const old: Action = { kind: 'text', id: 'old', key: 'old', text: 'old', epoch: 1 };
    const sending = relay.deliver(device, old); const rejected = assert.rejects(sending, /cancelled/);
    await started;
    const queued = relay.deliver(device, { ...old, id: 'old-queued' });
    relay.setEpoch(device, 2); await rejected; await queued;
    assert.equal(calls, 1); assert.equal(store.authenticate(p.credential).id, device.id);
  } finally { store.close(); f.cleanup(); }
});

test('Codex native records map into the same UI without encrypted reasoning or duplicate event messages', () => {
  const text = codexActivity({ type: 'response_item', payload: { type: 'message', id: 'reply', role: 'assistant', content: [{ type: 'output_text', text: 'Codex reply' }] } }, 'codex-session')!;
  const rendered = render({ type: 'activity', activity: text }, 0, {});
  assert.equal((rendered.actions[0] as any).text, 'Codex reply');
  assert.equal(codexActivity({ type: 'response_item', payload: { type: 'reasoning', encrypted_content: 'private' } }, 'session'), undefined);
  assert.equal(codexActivity({ type: 'event_msg', payload: { type: 'agent_message', message: 'duplicate' } }, 'session'), undefined);
  assert.equal(codexActivity({ type: 'event_msg', payload: { type: 'turn_aborted' } }, 'session')!.state, 'Stopped');
});

test('external adapter tails new complete JSONL records and preserves partial Unicode writes', async () => {
  const f = fixture(), controller = new AbortController();
  try {
    const path = join(f.path, 'events.jsonl'); writeFileSync(path, '');
    const adapter = logAdapter(path, 'external');
    const stream = adapter.watch('external', controller.signal)[Symbol.asyncIterator]();
    const next = stream.next();
    const bytes = Buffer.from(JSON.stringify({ agent: 'Another agent', session: 'external', id: 'message', kind: 'text', phase: 'delta', text: 'hello 🚀' }) + '\n');
    appendFileSync(path, bytes.subarray(0, bytes.length - 4));
    appendFileSync(path, bytes.subarray(bytes.length - 4));
    const item = await next;
    assert.equal(item.value.activity.text, 'hello 🚀');
    controller.abort(); await stream.return?.();
  } finally { controller.abort(); f.cleanup(); }
});
