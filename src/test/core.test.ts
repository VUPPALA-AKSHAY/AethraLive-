import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { Store } from '../store.js';
import { createRelay } from '../relay.js';
import { TelegramError, Telegram, type TelegramApi } from '../telegram.js';
import { Journal } from '../local.js';
import { activityDelivery } from '../telegram-format.js';
import { MAX_TEXT, DOCUMENT_CHUNK, render, telegramText, type Action } from '../protocol.js';
import { fromClient } from '../adapter.js';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'aethralive-test-'));
  const store = new Store(join(directory, 'pairing.sqlite'));
  const cleanup = () => { if (store.db.isOpen) store.close(); if (resolve(directory).startsWith(resolve(tmpdir()) + '\\') || resolve(directory).startsWith(resolve(tmpdir()) + '/')) rmSync(directory, { recursive: true, force: true }); };
  return { directory, store, cleanup };
}
class FakeTelegram implements TelegramApi {
  calls: { method: string; data: Record<string, unknown> }[] = [];
  failure?: Error;
  async call(method: string, data: Record<string, unknown>) {
    if (this.failure) { const error = this.failure; this.failure = undefined; throw error; }
    this.calls.push({ method, data }); return { message_id: this.calls.length };
  }
}
function paired(store: Store, chat = '101') {
  const pairing = store.createPair('laptop');
  assert.equal(store.pair(pairing.token, chat, chat), true);
  return { ...pairing, device: store.authenticate(pairing.credential) };
}

test('pairing is single-use, secrets are hashed, expired codes cannot pair', () => {
  const f = fixture();
  try {
    const p = f.store.createPair('laptop');
    assert.equal(f.store.poll(p.poll).paired, false);
    assert.equal(f.store.pair(p.token, '1', '1'), true);
    assert.equal(f.store.pair(p.token, '2', '2'), false);
    assert.equal(f.store.poll(p.poll).paired, true);
    const row = f.store.db.prepare('SELECT * FROM devices').get()!;
    assert.notEqual(row.credential, p.credential);
    const expired = f.store.createPair('old');
    f.store.db.prepare('UPDATE pairings SET expires=0 WHERE device IS NULL').run();
    assert.equal(f.store.pair(expired.token, '1', '1'), false);
    assert.throws(() => f.store.poll(expired.poll), /expired/);
  } finally { f.cleanup(); }
});

test('live text edits the same message; text-limit continuation preserves Unicode content', () => {
  const first = render({ type: 'session.text.delta', data: { sessionID: 'session', delta: 'hello', assistantMessageID: 'a' } }, 0, {});
  const second = render({ type: 'session.text.delta', data: { sessionID: 'session', delta: ' world', assistantMessageID: 'a' } }, 1, first.state);
  assert.equal((first.actions[0] as any).key, (second.actions[0] as any).key);
  assert.match((second.actions[0] as any).text, /hello world$/);
  const text = 'x'.repeat(MAX_TEXT - '[session.text.delta]\n'.length - 1) + '🚀'.repeat(5000);
  const result = render({ type: 'session.text.delta', data: { sessionID: 'session', delta: text } }, 2, {});
  const messages = new Map<string, string>();
  for (const a of result.actions) { assert.equal(a.kind, 'text'); if (a.kind === 'text') { assert.ok(a.text.length <= MAX_TEXT); assert.ok(a.text.isWellFormed()); messages.set(a.key, a.text); } }
  assert.equal([...messages.values()].join(''), text);
});

test('an action finalizes the prior stream without rewriting its content', () => {
  const start = render({ type: 'session.reasoning.delta', data: { sessionID: 'session', delta: 'visible reasoning' } }, 0, {});
  const tool = render({ type: 'session.tool.called', data: { sessionID: 'session', input: { command: 'npm test' } } }, 1, start.state);
  assert.match((tool.actions[0] as any).text, /npm test/);
  const ended = render({ type: 'session.reasoning.ended', data: { sessionID: 'session', text: 'visible reasoning' } }, 2, tool.state);
  assert.equal(ended.actions.length, 0, 'full ended payload must not duplicate streamed thought');
  assert.match(telegramText(start.actions[0] as any), /<blockquote>/);
});

test('large events are lossless attachments; oversized documents split into reconstructable byte parts', () => {
  const event = { type: 'session.tool.success', data: { sessionID: 'session', content: 'अ'.repeat(DOCUMENT_CHUNK) } };
  const result = render(event, 1, {});
  const documents = result.actions.filter(a => a.kind === 'document');
  assert.ok(documents.length > 1);
  const bytes = Buffer.concat(documents.map(d => Buffer.from(d.base64, 'base64')));
  assert.equal(bytes.toString(), event.data.content);
});

test('relay sends and edits only the authenticated device chat; acknowledgements deduplicate retries', async () => {
  const f = fixture(), telegram = new FakeTelegram();
  try {
    const a = paired(f.store), b = paired(f.store, '202');
    const relay = createRelay(f.store, telegram, 'aethralive_bot');
    const frame: Action = { kind: 'text', id: '0:0', key: 'stream', text: 'hello' };
    await relay.deliver(a.device, frame);
    await relay.deliver(a.device, frame);
    await relay.deliver(a.device, { ...frame, id: '1:0', text: 'hello world' });
    await relay.deliver(b.device, frame);
    assert.equal(telegram.calls.length, 3);
    assert.equal(telegram.calls[1].method, 'editMessageText');
    assert.equal(telegram.calls[1].data.chat_id, '101');
    assert.equal(telegram.calls[2].method, 'sendMessage');
    assert.equal(telegram.calls[2].data.chat_id, '202');
    await assert.rejects(relay.deliver(a.device, { ...frame, text: 'tampered' }), /reused/);
    f.store.revoke(a.device.id);
    await assert.rejects(relay.deliver(a.device, { ...frame, id: '2:0' }), /revoked/);
    assert.equal(f.store.authenticate(b.credential).chat, '202');
  } finally { f.cleanup(); }
});

test('rich tables edit the original message and retry as labeled rows only on explicit rejection', async () => {
  const f = fixture();
  try {
    const telegram = new FakeTelegram(), relay = createRelay(f.store, telegram, 'test_bot');
    const { device } = paired(f.store);
    const intro = { kind: 'text' as const, key: 'reply', id: 'intro', text: '## Results' };
    const table = intro.text + '\n| Agent | Result |\n| :--- | ---: |\n| Codex | **Passed** |';
    await relay.deliver(device, intro);
    await relay.deliver(device, { ...intro, id: 'first', text: table });
    const edit = telegram.calls[1];
    assert.equal(edit.method, 'editMessageText');
    assert.equal(edit.data.message_id, 1);
    assert.equal(edit.data.text, undefined);
    assert.match((edit.data.rich_message as any).html, /<table .*<th>Agent<\/th>.*<td align="right"><b>Passed<\/b>/);
    telegram.failure = new TelegramError(400);
    await relay.deliver(device, { ...intro, id: 'second', text: table + '\n| Claude | OK |' });
    assert.equal(telegram.calls[2].data.message_id, 1);
    assert.match(String(telegram.calls[2].data.text), /<b>Agent<\/b>  Claude/);
    telegram.failure = new TelegramError(429);
    const next = { ...intro, key: 'next', id: 'third', text: table };
    await assert.rejects(relay.deliver(device, next), /429/);
    await relay.deliver(device, next);
    assert.equal(telegram.calls[3].method, 'sendRichMessage');
    assert.equal(telegram.calls.length, 4);
  } finally { f.cleanup(); }
});

test('tables, tool cards and code blocks escape untrusted content without dropping cells', () => {
  const table = 'Item | Value\n---|---\nA\\|B | `x|y`\n中 | <img src="https://invalid"> & 🟢';
  const layout = activityDelivery({ text: table }, '1');
  const rich = layout.rich!.data.rich_message.html;
  assert.match(rich, /A\|B.*<code>x\|y<\/code>/);
  assert.match(rich, /中.*&lt;img.*&gt; &amp; 🟢/);
  assert.doesNotMatch(rich, /<img|<a /);
  const tool = activityDelivery({ format: 'tool', title: '<Shell> · Completed', text: table + '\n' + 'log\n'.repeat(10) }, '1');
  assert.match(tool.rich!.data.rich_message.html, /^<details><summary>&lt;Shell&gt;.*<table /);
  assert.match(tool.basic.data.text, /<blockquote expandable>/);
  const code = activityDelivery({ text: '```md\n' + table + '\n```' }, '1');
  assert.equal(code.rich, undefined);
  assert.match(code.basic.data.text, /<pre><code class="language-md">Item \| Value/);
  assert.equal(activityDelivery({ text: 'echo x | sort\n1 | 2' }, '1').rich, undefined);
  const grid = activityDelivery({ text: 'Output\n┌───┐\n│\x1b[32mOK \x1b[0m│\n└───┘' }, '1');
  assert.equal(grid.basic.data.text, 'Output\n<pre>┌───┐\n│OK │\n└───┘</pre>');
});

test('streamed table chunks preserve row boundaries, headings and every value', () => {
  const header = '| ID | Value |\n| --- | --- |\n';
  const rows = Array.from({ length: 180 }, (_, n) => '| row-' + n + ' | ' + '🟢'.repeat(9) + ' |\n');
  const text = header + rows.join('');
  const rendered = new Map<string, string>();
  let state = {};
  for (let i = 0; i < text.length; i += 93) {
    const result = render({ type: 'session.text.delta', data: { sessionID: 's', delta: text.slice(i, i + 93) } }, i, state);
    state = result.state;
    for (const a of result.actions) if (a.kind === 'text') rendered.set(a.key, a.text);
  }
  assert.ok(rendered.size > 1);
  for (const value of rendered.values()) {
    assert.ok(value.startsWith(header) && value.length <= MAX_TEXT && value.isWellFormed());
    assert.match(activityDelivery({ text: value }, '1').rich!.data.rich_message.html, /<th>ID<\/th>/);
  }
  assert.equal([...rendered.values()].map(v => v.slice(header.length)).join(''), rows.join(''));
});

test('journal retains unsent events across restart and resumes the same live message', async () => {
  const f = fixture();
  try {
    let journal = new Journal(join(f.directory, 'journal'));
    journal.append({ type: 'session.text.delta', data: { sessionID: 'session', delta: 'hello' } });
    journal.append({ type: 'session.text.delta', data: { sessionID: 'session', delta: ' world' } });
    let calls = 0;
    await assert.rejects(journal.drain(async () => { calls++; throw new Error('offline'); }), /offline/);
    assert.equal(journal.pending, 2);
    journal = new Journal(join(f.directory, 'journal'));
    const sent: Action[] = [];
    await journal.drain(async action => { sent.push(action); });
    assert.equal(journal.pending, 0);
    assert.equal((sent[0] as any).key, 'event-0');
    assert.match((sent[0] as any).text, /hello world$/);
    assert.equal(readFileSync(join(f.directory, 'journal', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).length, 2);
  } finally { f.cleanup(); }
});

test('a torn journal tail is repaired while completed corrupt records fail loudly', () => {
  const f = fixture();
  try {
    const directory = join(f.directory, 'journal');
    new Journal(directory).append({ type: 'test', data: { text: 'saved' } });
    appendFileSync(join(directory, 'events.jsonl'), '{"partial":');
    assert.equal(new Journal(directory).events.length, 1);
    appendFileSync(join(directory, 'events.jsonl'), 'invalid\n');
    assert.throws(() => new Journal(directory));
  } finally { f.cleanup(); }
});

test('pairing credentials and message IDs survive a relay database restart', async () => {
  const f = fixture();
  try {
    const p = paired(f.store);
    f.store.setMessage(p.device.id, 'key', 55);
    f.store.close();
    f.store = new Store(join(f.directory, 'pairing.sqlite'));
    assert.equal(f.store.authenticate(p.credential).chat, '101');
    assert.equal(f.store.message(p.device.id, 'key'), 55);
  } finally { f.store.close(); f.cleanup(); }
});

test('HTTP rejects recipient overrides, invalid credentials, oversized payloads and forged webhooks', async () => {
  const f = fixture(), telegram = new FakeTelegram();
  const relay = createRelay(f.store, telegram, 'aethralive_bot', 'test-secret');
  relay.server.listen(0, '127.0.0.1'); await once(relay.server, 'listening');
  const port = (relay.server.address() as any).port;
  const request = (path: string, body: unknown, token?: string) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  try {
    const p = paired(f.store);
    const frame = { kind: 'text', id: '1:0', key: 'key', text: 'hello' };
    assert.equal((await request('/activity', frame)).status, 401);
    assert.equal((await request('/activity', { ...frame, chat_id: 999 }, p.credential)).status, 400);
    assert.equal((await request('/activity', { ...frame, text: 'a'.repeat(3_000_000) }, p.credential)).status, 413);
    assert.equal((await request('/telegram/webhook', {})).status, 401);
    assert.equal((await request('/activity', frame, p.credential)).status, 200);
    assert.equal(telegram.calls[0].data.chat_id, '101');
  } finally { await new Promise<void>(resolve => relay.server.close(() => resolve())); f.cleanup(); }
});

test('only private human Telegram messages can complete pairing; revoke is scoped to the sender', async () => {
  const f = fixture(), telegram = new FakeTelegram();
  try {
    const a = f.store.createPair('laptop'), b = paired(f.store, '202');
    const relay = createRelay(f.store, telegram, 'aethralive_bot');
    await relay.update({ message: { chat: { id: -1, type: 'group' }, from: { id: 101 }, text: `/start ${a.token}` } });
    assert.equal(f.store.poll(a.poll).paired, false);
    await relay.update({ message: { chat: { id: 101, type: 'private' }, from: { id: 101 }, text: `/start ${a.token}` } });
    assert.equal(f.store.poll(a.poll).paired, true);
    await relay.update({ message: { chat: { id: 101, type: 'private' }, from: { id: 101 }, text: '/revoke' } });
    assert.throws(() => f.store.authenticate(a.credential), /revoked/);
    assert.equal(f.store.authenticate(b.credential).chat, '202');
  } finally { f.cleanup(); }
});

test('Telegram throttling does not acknowledge or lose an action', async () => {
  const f = fixture(), telegram = new FakeTelegram();
  try {
    const p = paired(f.store), relay = createRelay(f.store, telegram, 'aethralive_bot');
    const a: Action = { kind: 'text', id: '0:0', key: 'key', text: 'queued' };
    telegram.failure = new TelegramError(429, 2);
    await assert.rejects(relay.deliver(p.device, a), (e: any) => e.retryAfter === 2);
    await relay.deliver(p.device, a);
    assert.equal(telegram.calls.length, 1);
  } finally { f.cleanup(); }
});

test('Telegram transport uploads document bytes and never leaks token URLs on network errors', async () => {
  let form: FormData | undefined;
  const telegram = new Telegram('secret', (async (_url: any, options: any) => { form = options.body; return new Response(JSON.stringify({ ok: true, result: {} })); }) as typeof fetch);
  await telegram.call('sendDocument', { chat_id: '101', filename: 'output.txt', base64: Buffer.from('actual output').toString('base64') });
  assert.equal(await (form!.get('document') as Blob).text(), 'actual output');
  const failing = new Telegram('secret', (async () => { throw new Error('https://api.telegram.org/botsecret/sendMessage'); }) as typeof fetch);
  await assert.rejects(failing.call('sendMessage', {}), e => !String(e).includes('secret'));
});

test('OpenCode adapter paginates sessions, includes descendants and excludes unrelated/global events', async () => {
  const abort = new AbortController();
  let pages = 0;
  const adapter = fromClient({
    session: { list: async () => ++pages === 1 ? { data: [{ id: 'parent', title: 'work' }], cursor: { next: 'page2' } } :
      { data: [{ id: 'old-child', parentID: 'parent' }], cursor: {} } },
    event: { subscribe: async function* () {
      yield { type: 'server.connected' };
      yield { type: 'session.text.delta', data: { sessionID: 'other', delta: 'private' } };
      yield { type: 'filesystem.changed', data: { file: 'unattributed.txt' } };
      yield { type: 'session.text.delta', data: { sessionID: 'parent', delta: 'live' } };
      yield { type: 'session.tool.success', data: { sessionID: 'old-child', content: 'old child output' } };
      yield { type: 'session.created', data: { sessionID: 'new-child', parentID: 'parent' } };
      yield { type: 'session.tool.success', data: { sessionID: 'new-child', content: 'new child output' } };
      abort.abort();
    } },
  } as any);
  assert.equal((await adapter.sessions()).length, 2);
  const events = [];
  for await (const event of adapter.watch('parent', abort.signal)) events.push(event);
  assert.deepEqual(events.map(e => e.data?.sessionID), ['parent', 'old-child', 'new-child', 'new-child']);
});

test('OpenCode prompting uses the existing selected session', async () => {
  let received: unknown;
  const adapter = fromClient({ session: { prompt: async (input: unknown) => { received = input; } }, event: {} } as any);
  await adapter.prompt!('selected-session', 'Task from Telegram', new AbortController().signal);
  assert.deepEqual(received, { sessionID: 'selected-session', text: 'Task from Telegram', delivery: 'queue' });
});

test('OpenCode disconnect produces a visible capture gap rather than pretending to replay', async () => {
  const abort = new AbortController();
  const adapter = fromClient({ session: {}, event: { subscribe: async function* () { throw new Error('connection lost'); } } } as any);
  const stream = adapter.watch('session', abort.signal)[Symbol.asyncIterator]();
  const event = await stream.next();
  assert.equal(event.value.type, 'aethralive.capture-gap');
  assert.match(event.value.data.notice, /cannot be replayed/);
  abort.abort(); await stream.return?.();
});

test('concurrent delivery of the same operation sends only once', async () => {
  const f = fixture(), telegram = new FakeTelegram();
  try {
    const p = paired(f.store), relay = createRelay(f.store, telegram, 'aethralive_bot');
    const a: Action = { kind: 'text', id: '0:0', key: 'key', text: 'one operation' };
    await Promise.all([relay.deliver(p.device, a), relay.deliver(p.device, a)]);
    assert.equal(telegram.calls.length, 1);
  } finally { f.cleanup(); }
});
