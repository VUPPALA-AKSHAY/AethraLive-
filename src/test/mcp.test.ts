import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Store } from '../store.js';
import { createRelay } from '../relay.js';
import { LiveQueue, resumeChat } from '../lifecycle.js';
import { Journal } from '../local.js';
import { agentAdapter, codexAdapter, CodexConnectionError } from '../agents.js';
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

test('shared Codex queues literal text for the selected laptop thread and streams its next reply', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aethralive-shared-'));
  const saved = { CODEX_HOME: process.env.CODEX_HOME, CODEX_PATH: process.env.CODEX_PATH, APPDATA: process.env.APPDATA };
  const id = '12345678-1234-1234-1234-123456789abc';
  const other = '87654321-1234-1234-1234-123456789abc';
  const log = join(home, 'sessions', id + '.jsonl');
  const record = (payload: object) => JSON.stringify(payload) + '\n';
  const metadata = record({ type: 'session_meta', payload: { id, cwd: process.cwd(), instructions: 'x'.repeat(70000) } });
  const controller = new AbortController();
  try {
    process.env.CODEX_HOME = home;
    mkdirSync(join(home, 'sessions'));
    writeFileSync(log, metadata);
    writeFileSync(join(home, 'sessions', other + '.jsonl'), record({ type: 'session_meta', payload: { id: other, cwd: home } }));
    const dir = join(home, 'npm/node_modules/@openai/codex/bin');
    mkdirSync(dir, { recursive: true });
    const launcher = join(dir, 'codex.js');
    writeFileSync(launcher, '#!/usr/bin/env node\n' +
      "if (process.argv.includes('--help')) console.log('--thread --message'); else require('node:fs').writeFileSync(" +
      JSON.stringify(join(home, 'queued')) + ", JSON.stringify(process.argv.slice(2)))", { mode: 0o700 });
    if (process.platform === 'win32') { process.env.APPDATA = home; delete process.env.CODEX_PATH; }
    else process.env.CODEX_PATH = launcher;
    // Standalone watchers and /runtime switches don't supply an MCP project.
    const a = await agentAdapter('codex');
    assert.equal(a.telegramMode, 'shared');
    const mcp = await agentAdapter('codex', { project: process.cwd() });
    assert.equal(mcp.telegramMode, 'shared');
    assert.ok(a?.select && a.prompt);
    assert.deepEqual((await a.sessions()).map(chat => chat.id), [id]);
    await assert.rejects(a.select(other));
    await a.select(id);
    let ready = false;
    const stream = a.watch(id, controller.signal, () => { ready = true; })[Symbol.asyncIterator]();
    const next = stream.next();
    assert.ok(ready);
    const text = '--test & echo "literal"\nsecond line';
    await a.prompt(id, text, controller.signal);
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'queued'), 'utf8')), ['queue', '--thread', id, '--message=' + text]);
    writeFileSync(log, metadata + record({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'laptop reply' } }));
    assert.equal((await next).value.activity.text, 'laptop reply');
    // Missing CLI support must never trigger an automatic ACP takeover.
    process.env.CODEX_PATH = join(home, 'missing-codex');
    await assert.rejects(agentAdapter('codex'), CodexConnectionError);
    await assert.rejects(agentAdapter('codex', { project: process.cwd() }), CodexConnectionError);
    controller.abort();
    await stream.return?.();
  } finally {
    controller.abort();
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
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

test('Claude channel shares the active laptop session, queues during work and only mirrors new visible replies', { timeout: 45000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'aethralive-channel-'));
  const store = new Store(join(home, 'relay.sqlite'));
  const sent: string[] = [];
  const relay = createRelay(store, { async call(_method, data) {
    if (typeof data.text === 'string') sent.push(data.text);
    return { message_id: sent.length };
  } }, 'test_bot', undefined, false);
  const session = 'b993e1fe-84af-46a7-a751-252d531a0a96';
  const directory = join(home, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(directory, { recursive: true });
  const path = join(directory, session + '.jsonl');
  const record = (uuid: string, text: string, extra = {}) => JSON.stringify({
    type: 'assistant', uuid, sessionId: session, cwd: process.cwd(), timestamp: new Date().toISOString(),
    message: { content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text }], stop_reason: 'end_turn' }, ...extra,
  }) + '\n';
  writeFileSync(path, record('prior', 'prior history'));
  const client = new Client({ name: 'claude-code', version: '2.1.195' });
  const messages: { content: string; meta: { message_id: string } }[] = [];
  client.setNotificationHandler(z.object({
    method: z.literal('notifications/claude/channel'),
    params: z.object({ content: z.string(), meta: z.object({ message_id: z.string() }) }),
  }), ({ params }) => { messages.push(params); });
  const send = (id: number, text: string) => relay.update({ update_id: id, message: {
    chat: { id: 101, type: 'private' }, from: { id: 101 }, text,
  } });
  const call = async (name: string) => {
    const r = await client.callTool({ name: 'aethralive_' + name, arguments: {} });
    assert.ok(!r.isError);
    return (r.content as { text: string }[])[0].text;
  };
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [
      fileURLToPath(new URL('../cli.js', import.meta.url)), 'mcp', '--agent', 'claude', '--claude-channel',
      '--session', session, '--home', home, '--relay', 'http://127.0.0.1:' + (relay.server.address() as any).port,
    ], env: { CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: session } }));
    assert.deepEqual(client.getServerCapabilities()?.experimental?.['claude/channel'], {});
    const token = (await call('setup')).match(/start=([\w-]{43})/)![1];
    await send(1, '/start ' + token);
    await until(() => sent.some(s => s.includes('Ready for your task')), 'Claude ready');
    assert.deepEqual(JSON.parse(await call('status')), { agent: 'claude', session, connected: true, paused: false, sessionMode: 'shared' });
    appendFileSync(path, record('local', '', { type: 'user', message: { content: 'desktop prompt' } }));
    await until(() => sent.some(s => s.includes('Working')), 'laptop working');
    appendFileSync(path, record('start-tool', '', { message: { content: [
      { type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'npm test', private_key: 'private' } },
    ] } }) + record('finish-tool', '', { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'bash-1', content: [{ type: 'text', text: 'tests passed' }] },
    ] } }));
    await until(() => sent.some(s => s.includes('Bash') && s.includes('npm test') && s.includes('tests passed')), 'Claude tool result');
    appendFileSync(path, record('host-tools', '', { message: { content: [
      { type: 'server_tool_use', id: 'server-1', name: 'web_search', input: { query: 'project docs' } },
      { type: 'web_search_tool_result', tool_use_id: 'server-1', content: [
        { type: 'web_search_result', title: 'Getting started', encrypted_content: 'private' },
      ] },
      { type: 'tool_use', id: 'pairing', name: 'mcp__aethralive__aethralive_setup' },
    ] } }) + record('setup-result', '', { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'pairing', content: 'private pairing token' },
    ] } }));
    await until(() => sent.some(s => s.includes('project docs') && s.includes('Getting started')), 'Claude search results');
    await send(2, 'one');
    await send(2, 'one');
    await send(3, 'two');
    await until(() => messages.length === 2, 'received both prompts in the same MCP client');
    assert.deepEqual(messages.map(m => m.content), ['one', 'two']);
    assert.notEqual(messages[0].meta.message_id, messages[1].meta.message_id);
    const reply = record('first', 'first response');
    appendFileSync(path, record('side', 'unrelated', { isSidechain: true }) + record('foreign', 'unrelated', { sessionId: 'other' }) + reply + reply);
    const next = Buffer.from(record('second', 'next \u2713 response'));
    const split = next.indexOf(Buffer.from('\u2713')) + 1;
    appendFileSync(path, next.subarray(0, split));
    await until(() => sent.some(s => s.includes('first response')), 'first answer');
    appendFileSync(path, next.subarray(split));
    await until(() => sent.some(s => s.includes('next \u2713 response')), 'second answer');
    assert.equal(sent.filter(s => s.includes('first response')).length, 1);
    assert.doesNotMatch(sent.join('\n'), /prior history|desktop prompt|private|unrelated/);
    await send(4, '/pause');
    await until(() => sent.some(s => s.includes('Updates paused')), 'pause');
    appendFileSync(path, record('muted', 'hidden answer'));
    await send(5, 'muted prompt');
    await until(() => sent.some(s => s.includes('Updates are paused')), 'paused prompt refused');
    await send(6, '/continue');
    await until(() => sent.some(s => s.includes('Updates resumed')), 'same Claude session resumed');
    assert.equal(messages.length, 2);
    assert.ok(!sent.some(s => s.includes('hidden answer')));
  } finally {
    await client.close();
    relay.server.closeAllConnections(); relay.server.close(); store.close();
    if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true });
  }
});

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

test('MCP copies a desktop chat, reconnects from the paused Telegram copy and never takes ownership', { timeout: 45000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'aethralive-reconnect-'));
  const loads = join(home, 'loads');
  const store = new Store(join(home, 'relay.sqlite'));
  const sent: string[] = [];
  const relay = createRelay(store, { async call(_method, data) {
    if (typeof data.text === 'string') sent.push(data.text);
    return { message_id: sent.length };
  } }, 'test_bot', undefined, false);
  // A successful load/resume would silently take ownership from the desktop.
  const peer = `
    const fs = require('node:fs'), path = process.argv[1], restarted = fs.existsSync(path);
    require('node:readline').createInterface({ input:process.stdin }).on('line', line => {
      const {method,id,params} = JSON.parse(line);
      const reply = result => console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
      if(method==='initialize') reply({protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{list:{},fork:{},resume:{}}}});
      if(method==='session/list') reply({sessions:(restarted ? ['newer','original','telegram1'] : ['original']).map(sessionId =>
        ({sessionId,cwd:params.cwd,updatedAt:sessionId==='original'?'2025-01-01T00:00:00Z':'2026-01-01T00:00:00Z'}))});
      if(['session/load','session/resume','session/fork','session/prompt'].includes(method)) {
        const count = fs.existsSync(path) ? fs.readFileSync(path,'utf8').split('session/fork').length : 1;
        fs.appendFileSync(path,method+':'+params.sessionId+' ');
        if(method==='session/prompt') return reply({stopReason:'end_turn'});
        reply(method==='session/fork'?{sessionId:'telegram'+count}:{});
        if(!restarted) setInterval(() => { if(fs.existsSync(path+'.crash')) process.exit(1); }, 50);
      }
    });`;
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  const client = new Client({ name: 'custom', version: '1' });
  const call = async (name: string) => {
    const reply = await client.callTool({ name: 'aethralive_' + name, arguments: {} });
    assert.ok(!reply.isError);
    return (reply.content as any)[0].text as string;
  };
  const send = (id: number, text: string) => relay.update({ update_id: id, message: {
    chat: { id: 101, type: 'private' }, from: { id: 101 }, text,
  } });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [
      fileURLToPath(new URL('../cli.js', import.meta.url)), 'mcp', '--home', home, '--agent', 'acp',
      '--relay', 'http://127.0.0.1:' + (relay.server.address() as any).port,
    ], env: { AETHRALIVE_ACP_COMMAND: JSON.stringify([process.execPath, '-e', peer, loads]) } }));
    const token = (await call('setup')).match(/start=([\w-]{43})/)![1];
    await send(1, '/start ' + token);
    await until(() => sent.some(s => s.includes('Ready for your task')), 'agent ready');
    assert.ok(sent.some(s => s.includes('copy of the chat')));
    assert.equal(JSON.parse(await call('status')).session, 'telegram1');
    await send(2, '/pause');
    await until(() => sent.some(s => s.includes('Updates paused')), 'pause');
    writeFileSync(loads + '.crash', '');
    await until(() => readFileSync(loads, 'utf8').trim().split(' ').length > 1, 'reloaded agent');
    assert.equal(readFileSync(loads, 'utf8'), 'session/fork:original session/fork:telegram1 ');
    let status = await call('status');
    for (let i = 0; i < 60 && !status.startsWith('{'); i++) { await delay(100); status = await call('status'); }
    assert.deepEqual(JSON.parse(status), { connected: true, agent: 'acp', session: 'telegram2', paused: true, sessionMode: 'copy' });
    assert.equal(sent.filter(s => s.includes('Ready for your task')).length, 1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM devices').get()!.n, 1);
    await send(3, '/continue');
    await until(() => sent.some(s => s.includes('Updates resumed')), 'resumed after crash');
    await send(4, '/continue newer');
    await until(() => readFileSync(loads, 'utf8').includes('session/fork:newer'), 'copy selected chat');
    await send(5, 'check the project');
    await until(() => readFileSync(loads, 'utf8').includes('session/prompt:telegram3'), 'prompt only the new copy');
    assert.doesNotMatch(readFileSync(loads, 'utf8'), /session\/(?:load|resume)/);
  } finally {
    await client.close();
    relay.server.closeAllConnections(); relay.server.close(); store.close();
    if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true });
  }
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
  const transport = () => new StdioClientTransport({ command: process.execPath, args: [
    fileURLToPath(new URL('../cli.js', import.meta.url)), 'mcp', '--home', home,
    '--relay', url(relay.server), '--opencode-url', url(source),
  ] });
  let client = new Client({ name: 'opencode', version: '1' });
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
    await client.connect(transport());
    assert.match(client.getInstructions()!, /connect this MCP/i);
    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, 3);
    assert.match(tools.find(t => t.name === 'aethralive_setup')!.description!, /connect this MCP/i);
    const count = () => store.db.prepare('SELECT count(*) AS n FROM pairings WHERE mcp=1').get()!.n;
    assert.equal(count(), 0, 'tool discovery must not create a pairing');
    sessions[0].location.directory = join(process.cwd(), 'other');
    const failed = await client.callTool({ name: 'aethralive_setup', arguments: {} });
    assert.equal(failed.isError, true);
    assert.equal(count(), 0, 'unavailable projects get no remote access');
    sessions[0].location.directory = process.cwd();
    const cancelled = await setup();
    assert.match(await tool('status'), /Waiting/);
    assert.doesNotMatch(await tool('setup'), /https:|start=/i);
    assert.equal(count(), 1);
    await tool('disconnect');
    assert.equal(store.pair(cancelled, '101', '101'), false);
    const lost = await setup();
    sessions[0].location.directory = join(process.cwd(), 'other');
    await send('/start ' + lost);
    await until(() => has('Ask your coding agent to reconnect'), 'notify about lost chat');
    await until(() => !!store.db.prepare('SELECT 1 FROM devices WHERE leaseUntil IS NOT NULL AND revoked=1').get(), 'failed pairing revoked');
    assert.equal(has('Ready for your task'), false);
    await tool('disconnect');
    sessions[0].location.directory = process.cwd();
    sent.length = 0;
    const token = await setup();
    assert.equal(store.db.prepare('SELECT code FROM pairings WHERE mcp=1').get()?.code, null);
    await relay.update({ update_id: ++id, message: { chat: { id: -1, type: 'group' }, from: { id: 101 }, text: '/start ' + token } });
    assert.match(await tool('status'), /Waiting/);
    await send('/start ' + token);
    await send('/start');
    assert.ok(has('Connecting to your coding agent'));
    assert.ok(!has('npx') && !has('offline'));
    assert.equal(store.pair(token, '202', '202'), false);
    await until(() => !!events && sent.some(s => s.commands?.some((c: any) => c.command === 'pause')), 'MCP watcher');
    await until(() => has('Ready for your task'), 'verified Telegram delivery');
    assert.ok(!sent.some(s => JSON.stringify(s).includes(token)));
    assert.equal(JSON.parse(await tool('status')).session, 'first');
    assert.equal(JSON.parse(await tool('status')).sessionMode, 'shared');
    const panel = () => sent.filter(s => s.reply_markup?.inline_keyboard.flat().some((b: any) => b.callback_data?.startsWith('/panel '))).at(-1);
    const tap = async (action: string) => {
      const button = panel().reply_markup.inline_keyboard.flat().find((b: any) => b.callback_data.endsWith(' ' + action));
      assert.ok(button, action);
      await relay.update({ update_id: ++id, callback_query: { id: 'tap' + id, data: button.callback_data,
        from: { id: 101 }, message: { message_id: panel().message_id ?? sent.indexOf(panel()) + 1, chat: { id: 101, type: 'private' } } } });
    };
    await tap('pause');
    await until(() => has('Updates paused'), 'pause');
    await until(() => panel()?.text.includes('OpenCode · Paused'), 'inline pause state');
    assert.doesNotMatch(JSON.stringify(panel().reply_markup), / models| skills| stop/);
    assert.equal(JSON.parse(await tool('status')).paused, true);
    emit('first', 'secret-paused-text');
    sessions.push(chat('second', Date.now()));
    const before = events;
    await tap('continue');
    await until(() => events !== before && has('Updates resumed in OpenCode'), 'follow changed chat');
    assert.equal(JSON.parse(await tool('status')).session, 'second');
    emit('first', 'wrong-session');
    emit('second', 'post-resume');
    await until(() => has('post-resume'), 'live output');
    assert.equal(has('secret-paused-text') || has('wrong-session'), false);
    sent.length = 0;
    await send('/pause');
    await until(() => has('Updates paused'), 'pause before closing the app');
    await client.close();
    await until(() => !!store.db.prepare('SELECT 1 FROM devices WHERE leaseUntil=0 AND revoked=0').get(), 'parked on EOF');
    await send('/contiune');
    assert.ok(has('Waiting for the agent'));
    assert.equal(store.authenticate(permanent.credential).user, '101');
    assert.equal(readdirSync(home).some(f => f.startsWith('mcp-') || f === 'config.json' || f === 'pairing.png'), false);
    client = new Client({ name: 'second-host', version: '2' });
    const peer = `
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const {method,id,params} = JSON.parse(line);
        const reply = result => console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
        if (method === 'initialize') reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{list:{},fork:{}}}});
        if (method === 'session/list') reply({sessions:[{sessionId:'current-chat',cwd:params.cwd}]});
        if (method === 'session/fork') reply({sessionId:'mobile-copy'});
        if (method === 'session/prompt') { require('fs').writeFileSync(process.argv[1],params.sessionId); reply({stopReason:'end_turn'}); }
      });`;
    const prompted = join(home, 'prompted');
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [
      fileURLToPath(new URL('../cli.js', import.meta.url)), 'mcp', '--home', home, '--agent', 'acp', '--relay', url(relay.server),
    ], env: { AETHRALIVE_ACP_COMMAND: JSON.stringify([process.execPath, '-e', peer, prompted]) } }));
    await until(() => has('Updates are still paused'), 'restored pause after process restart');
    assert.equal(JSON.parse(await tool('status')).agent, 'acp');
    await until(() => has('Updates resumed'), 'resume restored bridge');
    await send('work from the new agent');
    await until(() => readdirSync(home).includes('prompted'), 'new runtime handled the task');
    assert.equal(readFileSync(prompted, 'utf8'), 'mobile-copy');
    assert.equal(readdirSync(home).some(f => f.startsWith('paused-')), false);
    assert.deepEqual(errors, []);
  } finally {
    await client.close();
    source.closeAllConnections(); relay.server.closeAllConnections();
    source.close(); relay.server.close(); store.close();
    if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true });
  }
});
