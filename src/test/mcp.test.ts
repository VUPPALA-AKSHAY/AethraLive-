import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Store } from '../store.js';
import { createRelay } from '../relay.js';
import { LiveQueue, resumeChat } from '../lifecycle.js';
import { Journal } from '../local.js';
import { codexAdapter } from '../agents.js';
import { validPresence } from '../catalog.js';

test('read-only Codex discovers a chat created during pause and file feeds expose limited menus', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aethralive-observer-'));
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    mkdirSync(join(home, 'sessions'));
    const record = (id: string, time: number) => {
      const path = join(home, 'sessions', id + '.jsonl');
      writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id, cwd: process.cwd() } }) + '\n');
      utimesSync(path, new Date(time), new Date(time));
    };
    record('a', 100000);
    const feed = codexAdapter();
    assert.equal((await feed.sessions()).length, 1);
    record('b', 150000);
    assert.equal(resumeChat(await feed.sessions(), 'a', 120000)?.id, 'b');
    assert.equal(feed.prompt, undefined);
    assert.equal(feed.control, undefined);
    const presence = { agent: 'jsonl', session: 'a', controls: true };
    assert.ok(validPresence({ ...presence, features: ['pause'] }));
    assert.ok(validPresence({ ...presence, features: ['continue'] }));
    assert.ok(!validPresence({ ...presence, features: ['pause', 'runtimes'] }));
  } finally {
    if (old === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = old;
    if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true });
  }
});

async function until(check: () => boolean, label: string) {
  const end = Date.now() + 10000;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timeout: ' + label);
    await delay(40);
  }
}

test('pause cancels pending delivery, survives a Running event and skips muted output entirely', () => {
  const home = mkdtempSync(join(tmpdir(), 'aethralive-mute-'));
  try {
    const journal = new Journal(home), live = new LiveQueue(journal, 'a');
    const activity = { agent: 'test', session: 'a', id: 'turn', kind: 'status' as const, state: 'Running' };
    live.receive({ type: 'activity', activity });
    const signal = live.controller.signal;
    live.setPaused(true);
    assert.ok(signal.aborted);
    assert.equal(journal.pending, 0);
    const time = live.pausedAt;
    live.receive({ type: 'activity', activity });
    live.receive({ type: 'activity', activity: { ...activity, kind: 'text', text: 'muted' } });
    live.setPaused(true);
    assert.equal(time, live.pausedAt);
    assert.equal(journal.events.length, 1);
    live.setPaused(false);
    live.receive({ type: 'activity', activity });
    assert.equal(journal.pending, 1);
  } finally { if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true }); }
});

test('resume ignores other projects, children and stale chats, asks when ambiguous', () => {
  const a = { id: 'old', name: 'A', directory: process.cwd(), updated: 100 };
  const b = { ...a, id: 'next', updated: 5200 };
  const chats = [a, b, { ...a, id: 'wrong', directory: join(process.cwd(), 'other'), updated: 5400 },
    { ...a, id: 'child', parent: a.id, updated: 5500 }];
  assert.equal(resumeChat(chats, a.id, 5000)?.id, b.id);
  assert.equal(resumeChat(chats, a.id, 6000)?.id, a.id);
  assert.equal(resumeChat([...chats, { ...b, id: 'tie' }], a.id, 5000), undefined);
  assert.equal(resumeChat([a, { ...b, updated: 0 }], a.id, 5000), undefined);
});

test('MCP stdio owns pairing, pause follows the new OpenCode chat and EOF revokes only its device', { timeout: 45000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'aethralive-mcp-'));
  const store = new Store(join(home, 'relay.sqlite'));
  const sent: any[] = [];
  const relay = createRelay(store, { async call(method, data) {
    sent.push({ method, ...data });
    return { message_id: sent.length };
  } }, 'test_bot', undefined, false);
  const permanent = store.createPair('CLI');
  store.pair(permanent.token, '101', '101');
  let events: ServerResponse | undefined;
  const chat = (id: string, updated: number) => ({ id, title: 'Chat ' + id, time: { updated }, location: { directory: process.cwd() } });
  const sessions = [chat('first', 1)];
  const source = createServer((req, res) => {
    if (req.url?.startsWith('/api/session')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: sessions, cursor: {} }));
    } else if (req.url?.startsWith('/api/event')) {
      events = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"server.connected","data":{}}\n\n');
    } else { res.writeHead(404); res.end(); }
  });
  source.listen(0, '127.0.0.1'); relay.server.listen(0, '127.0.0.1');
  await Promise.all([once(source, 'listening'), once(relay.server, 'listening')]);
  const url = (s: typeof source) => 'http://127.0.0.1:' + (s.address() as any).port;
  const transport = new StdioClientTransport({ command: process.execPath, args: [
    fileURLToPath(new URL('../cli.js', import.meta.url)), 'mcp', '--home', home,
    '--relay', url(relay.server), '--opencode-url', url(source),
  ] });
  const client = new Client({ name: 'opencode', version: '1' });
  const errors: Error[] = [];
  client.onerror = e => errors.push(e);
  const tool = async (name: string) => {
    const r = await client.callTool({ name: 'aethralive_' + name, arguments: {} });
    assert.ok(!r.isError);
    return (r.content as any)[0].text as string;
  };
  const setup = async () => {
    const reply = await tool('setup');
    assert.doesNotMatch(reply, /AL-|credential|poll|qr code/i);
    const link = reply.match(/https:\/\/t\.me\/test_bot\?start=[\w-]+/)![0];
    return new URL(link).searchParams.get('start')!;
  };
  let id = 0;
  const send = (text: string) => relay.update({ update_id: ++id, message: {
    chat: { id: 101, type: 'private' }, from: { id: 101 }, text,
  } });
  const has = (text: string) => sent.some(s => s.text?.includes(text));
  const emit = (sessionID: string, delta: string) => events!.write('data: ' + JSON.stringify({
    type: 'session.text.delta', data: { sessionID, assistantMessageID: 'assistant', ordinal: 0, delta },
  }) + '\n\n');
  try {
    await client.connect(transport);
    assert.equal((await client.listTools()).tools.length, 3);
    const cancelled = await setup();
    assert.match(await tool('status'), /Waiting/);
    await tool('disconnect');
    assert.equal(store.pair(cancelled, '101', '101'), false);
    const token = await setup();
    await send('/start ' + token);
    await until(() => !!events && sent.some(s => s.commands?.some((c: any) => c.command === 'pause')), 'MCP watcher');
    assert.equal(JSON.parse(await tool('status')).session, 'first');
    await send('/pause');
    await until(() => has('Updates paused'), 'pause');
    assert.equal(JSON.parse(await tool('status')).paused, true);
    emit('first', 'secret-paused-text');
    sessions.push(chat('second', Date.now()));
    const before = events;
    await send('/continue');
    await until(() => events !== before && has('Updates resumed in OpenCode'), 'follow changed chat');
    assert.equal(JSON.parse(await tool('status')).session, 'second');
    emit('first', 'wrong-session');
    emit('second', 'post-resume');
    await until(() => has('post-resume'), 'live output');
    assert.equal(has('secret-paused-text') || has('wrong-session'), false);
    await client.close();
    await until(() => !!store.db.prepare('SELECT 1 FROM devices WHERE leaseUntil IS NOT NULL AND revoked=1').get(), 'EOF revoked');
    assert.equal(store.authenticate(permanent.credential).user, '101');
    assert.equal(readdirSync(home).some(f => f.startsWith('mcp-') || f === 'config.json' || f === 'pairing.png'), false);
    assert.deepEqual(errors, []);
  } finally {
    await client.close();
    source.closeAllConnections(); relay.server.closeAllConnections();
    source.close(); relay.server.close(); store.close();
    if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true });
  }
});
