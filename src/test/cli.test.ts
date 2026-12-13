import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, readFileSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../store.js';
import { createRelay } from '../relay.js';
import type { TelegramApi } from '../telegram.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));

test('paired Telegram user switches OpenCode to a local ACP agent and runs a discovered skill once', { timeout: 45000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'aethralive-acp-'));
  const store = new Store(join(home, 'relay.sqlite'));
  const sent: any[] = [];
  const relay = createRelay(store, { async call(method, data) {
    sent.push({ method, ...data });
    return { message_id: sent.length };
  } }, 'test_bot', undefined, false);
  const pair = store.createPair('laptop');
  store.pair(pair.token, '101', '101');
  const source = createServer((req, res) => {
    if (req.url?.startsWith('/api/session')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'first', location: { directory: process.cwd() } }], cursor: {} }));
    } else if (req.url?.startsWith('/api/event')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"server.connected","data":{}}\n\n');
    } else { res.writeHead(404); res.end(); }
  });
  relay.server.listen(0, '127.0.0.1'); source.listen(0, '127.0.0.1');
  await Promise.all([once(relay.server, 'listening'), once(source, 'listening')]);
  const url = 'http://127.0.0.1:' + (relay.server.address() as any).port;
  writeFileSync(join(home, 'config.json'), JSON.stringify({ relay: url, credential: pair.credential, device: 'dev', journal: 'journal' }));
  // A standalone protocol peer. No installed agent, model, credentials or network required.
  const peer = `
    const send = o => console.log(JSON.stringify({jsonrpc:'2.0', ...o}));
    const update = update => send({method:'session/update',params:{sessionId:'second',update}});
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {method,id,params}=JSON.parse(line);
      if(method==='initialize') send({id,result:{protocolVersion:1,agentCapabilities:{}}});
      if(method==='session/new') {
        send({id,result:{sessionId:'second'}});
        update({sessionUpdate:'available_commands_update',availableCommands:[{name:'$inspect',description:'Inspect'}]});
      }
      if(method==='session/prompt') {
        update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Echo '+params.prompt[0].text}});
        send({id,result:{stopReason:'end_turn'}});
      }
    });`;
  const child = spawn(process.execPath, [cli, '--home', home, '--opencode-url', 'http://127.0.0.1:' + (source.address() as any).port], {
    windowsHide: true, env: { ...process.env, AETHRALIVE_ACP_COMMAND: JSON.stringify([process.execPath, '-e', peer]) },
  });
  const message = { from: { id: 101 }, chat: { type: 'private', id: 101 }, message_id: 42 };
  const send = (id: number, text: string) => relay.update({ update_id: id, message: { ...message, text } });
  const config = () => JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  try {
    await until(() => sent.some(s => s.method === 'setMyCommands'), 'watcher online');
    const panels = () => sent.filter(s => s.reply_markup?.inline_keyboard.flat().some((b: any) => b.callback_data?.startsWith('/panel ')));
    await until(() => panels().some(s => s.text.includes('OpenCode · Ready')), 'initial OpenCode panel');
    const original = panels()[0];
    const panelId = sent.indexOf(original) + 1;
    const oldPause = original.reply_markup.inline_keyboard.flat().find((b: any) => b.callback_data.endsWith(' pause'));
    assert.ok(oldPause);
    await send(1, '/runtime acp confirm');
    await until(() => sent.some(s => s.text?.includes('Connected to Custom ACP')), 'agent changed');
    await until(() => panels().some(s => s.text.includes('Custom ACP') && s.text.includes('1 skill')), 'discovered ACP controls');
    assert.equal(panels().at(-1).message_id, panelId);
    assert.ok(!JSON.stringify(panels().at(-1)).includes(' models'));
    await relay.update({ update_id: 20, callback_query: { id: 'old', from: message.from, message: { ...message, message_id: panelId }, data: oldPause.callback_data } });
    await until(() => sent.some(s => s.text?.includes('These controls changed')), 'stale control rejected');
    assert.equal(sent.find(s => s.text?.includes('These controls changed')).method, 'sendMessage');
    assert.deepEqual(config().sessions, { opencode: 'first', acp: 'second' });
    await send(2, '/skills');
    const pick = () => sent.find(s => s.reply_markup?.inline_keyboard[0][0].text === '$inspect');
    await until(() => !!pick(), 'native skill button');
    await relay.update({ update_id: 3, callback_query: { id: 'tap', from: message.from, message, data: pick().reply_markup.inline_keyboard[0][0].callback_data } });
    await until(() => sent.some(s => s.method === 'editMessageText' && s.message_id === 42), 'tap acknowledged');
    await send(4, 'Review files'); await send(4, 'Review files');
    await until(() => sent.some(s => s.text?.includes('Echo $inspect Review files')), 'ACP stream');
    await until(() => panels().some(s => s.text.includes('Custom ACP · Completed')), 'ACP turn ended');
    await send(5, '/runtime opencode confirm');
    await until(() => config().agent === 'opencode', 'switched back');
    await until(() => panels().at(-1)?.text.includes('OpenCode · Ready'), 'restored OpenCode controls');
    assert.equal(panels().filter(s => s.method === 'sendMessage').length, 1);
    assert.ok(panels().slice(1).every(s => s.message_id === panelId));
    assert.equal(config().session, 'first');
    assert.equal(sent.filter(s => s.text?.includes('Echo $inspect Review files')).length, 1);
    // Pause and resume from the card itself, without typing a command.
    const action = (id: string) => panels().at(-1)!.reply_markup.inline_keyboard.flat()
      .find((b: any) => b.callback_data?.endsWith(' ' + id));
    await until(() => !!action('pause'), 'pause action on the live card');
    await relay.update({ update_id: 30, callback_query: { id: 'pause', from: message.from, message: { ...message, message_id: panelId }, data: action('pause').callback_data } });
    await until(() => sent.some(s => s.text?.includes('Updates paused')), 'pause from the card');
    await until(() => panels().at(-1)!.text.includes('Paused'), 'paused card');
    assert.ok(!action('stop'), 'a paused card offers no direct stop');
    await until(() => !!action('continue'), 'continue action on the paused card');
    await relay.update({ update_id: 31, callback_query: { id: 'resume', from: message.from, message: { ...message, message_id: panelId }, data: action('continue').callback_data } });
    await until(() => sent.some(s => s.text?.includes('Updates resumed')), 'resume from the card');
    await until(() => panels().at(-1)!.text.includes('Ready') && !!action('pause'), 'restored ready card');
    assert.equal(panels().at(-1)!.message_id, panelId);
    const exited = once(child, 'exit'); await run(['stop', '--home', home]); await exited;
  } finally {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit').catch(() => {}); }
    source.closeAllConnections(); relay.server.closeAllConnections();
    source.close(); relay.server.close(); store.close();
    if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true });
  }
});

test('revocation re-pairs by typed code and resumes the saved session without a picker', { timeout: 30_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aethralive-resume-')), home = join(directory, 'home'); mkdirSync(home);
  const store = new Store(join(directory, 'relay.sqlite'));
  const calls: any[] = [];
  const relay = createRelay(store, { async call(method, data) { calls.push({ method, data }); return { message_id: calls.length }; } }, 'test_bot');
  const old = store.createPair('laptop'); store.pair(old.token, '101', '101'); store.revokeUser('101');
  let source: ServerResponse | undefined;
  const opencode = createServer((req, res) => {
    if (req.url === '/api/session?limit=100' || new URL(req.url!, 'http://local').pathname === '/api/session') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'recent', title: 'Newer chat' }, { id: 'saved', title: 'My saved chat' }], cursor: {} }));
    } else if (new URL(req.url!, 'http://local').pathname === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }); source = res;
      res.write(`data: ${JSON.stringify({ type: 'server.connected', data: {} })}\n\n`);
    } else { res.writeHead(404); res.end(); }
  });
  relay.server.listen(0, '127.0.0.1'); opencode.listen(0, '127.0.0.1');
  await Promise.all([once(relay.server, 'listening'), once(opencode, 'listening')]);
  const relayUrl = `http://127.0.0.1:${(relay.server.address() as any).port}`;
  const sourceUrl = `http://127.0.0.1:${(opencode.address() as any).port}`;
  writeFileSync(join(home, 'config.json'), JSON.stringify({ relay: relayUrl, credential: old.credential, device: 'old', journal: 'old-history', agent: 'opencode', session: 'saved' }));
  let child: ChildProcess | undefined, output = '';
  const launch = () => {
    output = '';
    child = spawn(process.execPath, [cli, '--home', home, '--relay', relayUrl, '--opencode-url', sourceUrl], { windowsHide: true });
    child.stdout!.on('data', c => { output += c; }); child.stderr!.on('data', c => { output += c; });
  };
  try {
    launch();
    await until(() => /AL-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/.test(output) || child!.exitCode !== null, 'fresh code after revoke');
    const code = /AL-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/.exec(output)?.[0]; assert.ok(code, output);
    assert.match(output, /AethraLive \|/);
    await relay.update({ message: { chat: { id: 101, type: 'private' }, from: { id: 101 }, text: code.toLowerCase() } });
    await until(() => output.includes('Streaming saved') || child!.exitCode !== null, 'resume without terminal input');
    assert.match(output, /Streaming saved/); assert.doesNotMatch(output, /Session number:/);
    const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    assert.equal(config.session, 'saved'); assert.notEqual(config.credential, old.credential);
    assert.equal(store.authenticate(config.credential).user, '101');
    assert.throws(() => store.authenticate(old.credential), /revoked/);
    let exited = once(child!, 'exit'); await run(['stop', '--home', home]); await exited;
    launch();
    await until(() => output.includes('Streaming saved') || child!.exitCode !== null, 'second startup');
    assert.match(output, /No new QR is needed/); assert.doesNotMatch(output, /AL-[A-Z2-9]{4}-/);
    assert.match(output, /Streaming saved/);
    exited = once(child!, 'exit'); await run(['stop', '--home', home]); await exited;
  } finally {
    if (child && child.exitCode === null) { child.kill(); await once(child, 'exit').catch(() => {}); }
    source?.end(); opencode.closeAllConnections(); relay.server.closeAllConnections();
    await Promise.all([new Promise<void>(r => opencode.close(() => r())), new Promise<void>(r => relay.server.close(() => r()))]);
    store.close(); if (resolve(directory).startsWith(resolve(tmpdir()) + sep)) rmSync(directory, { recursive: true, force: true });
  }
});
async function until(check: () => boolean, description: string) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await delay(25);
  }
}
async function run(args: string[]) {
  const child = spawn(process.execPath, [cli, ...args], { windowsHide: true });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
  return output;
}

test('CLI pairs, streams through the SDK and relay, continues long text, attaches output, stops and unpairs', { timeout: 25_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aethralive-cli-'));
  const home = join(directory, 'home');
  const store = new Store(join(directory, 'relay.sqlite'));
  const calls: { method: string; data: Record<string, any>; message: number }[] = [];
  let message = 0;
  const telegram: TelegramApi = { async call(method, data) {
    const id = method === 'editMessageText' ? Number(data.message_id) : ++message;
    calls.push({ method, data, message: id });
    return { message_id: id };
  } };
  const relay = createRelay(store, telegram, 'test_bot');
  let source: ServerResponse | undefined;
  const opencode = createServer((req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname;
    if (path === '/api/session') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'session-test', title: 'Integration test' }], cursor: {} }));
    } else if (path === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      source = res;
      res.write(`data: ${JSON.stringify({ type: 'server.connected', data: {} })}\n\n`);
    } else { res.writeHead(404); res.end(); }
  });
  relay.server.listen(0, '127.0.0.1'); opencode.listen(0, '127.0.0.1');
  await Promise.all([once(relay.server, 'listening'), once(opencode, 'listening')]);
  const relayUrl = `http://127.0.0.1:${(relay.server.address() as any).port}`;
  const sourceUrl = `http://127.0.0.1:${(opencode.address() as any).port}`;
  let watcher: ChildProcess | undefined;
  let output = '';
  try {
    watcher = spawn(process.execPath, [cli, '--home', home, '--relay', relayUrl, '--opencode-url', sourceUrl, '--session', 'session-test'], { windowsHide: true });
    watcher.stdout!.on('data', chunk => { output += chunk; });
    watcher.stderr!.on('data', chunk => { output += chunk; });
    await until(() => /https:\/\/t.me\/test_bot\?start=([A-Za-z0-9_-]{43})/.test(output) || watcher!.exitCode !== null, 'pairing URL');
    const token = /https:\/\/t.me\/test_bot\?start=([A-Za-z0-9_-]{43})/.exec(output)?.[1];
    assert.ok(token, output);
    await relay.update({ message: { chat: { id: 101, type: 'private' }, from: { id: 101 }, text: `/start ${token}` } });
    await until(() => Boolean(source) || watcher!.exitCode !== null, 'OpenCode event subscription');
    assert.ok(source, output);
    const emit = (type: string, data: Record<string, unknown>) => source!.write(`data: ${JSON.stringify({ type, id: String(Date.now()), created: Date.now(), data: { sessionID: 'session-test', ...data } })}\n\n`);
    emit('session.text.delta', { assistantMessageID: 'assistant', ordinal: 0, delta: 'hello' });
    await until(() => calls.some(c => c.data.text === 'hello'), 'first live message');
    emit('session.text.delta', { assistantMessageID: 'assistant', ordinal: 0, delta: ' world' });
    await until(() => calls.some(c => c.method === 'editMessageText' && c.data.text.endsWith('hello world')), 'live edit');
    const suffix = '🚀'.repeat(3000);
    emit('session.text.delta', { assistantMessageID: 'assistant', ordinal: 0, delta: suffix });
    const tool = { content: [{ type: 'text', text: 'actual output\n'.repeat(1000) }] };
    emit('session.tool.success', tool);
    await until(() => calls.some(c => c.method === 'sendDocument'), 'full output attachment');
    const messages = new Map<number, string>();
    let started = false;
    for (const call of calls) {
      if (call.data.text === 'hello') started = true;
      if (call.data.text?.startsWith('<b>Tool')) break;
      if (started && ['sendMessage', 'editMessageText'].includes(call.method)) messages.set(call.message, call.data.text);
    }
    assert.ok(messages.size > 1, 'long streamed output must continue in a new message');
    assert.equal([...messages.values()].join(''), 'hello world' + suffix);
    const attachment = calls.find(c => c.method === 'sendDocument')!;
    assert.equal(Buffer.from(attachment.data.base64, 'base64').toString(), tool.content[0].text);
    assert.ok(calls.every(c => c.method === 'setMyCommands'
      ? c.data.scope.type === 'chat' && c.data.scope.chat_id === '101'
      : c.data.chat_id === '101' || c.data.chat_id === 101));
    assert.equal(JSON.parse(await run(['status', '--home', home])).running, true);
    assert.match(await run(['connect', '--home', home]), /Already connected to Telegram/);
    assert.equal(JSON.parse(await run(['status', '--home', home])).running, true, 'connect must not replace or stop the running watcher');
    const stopped = once(watcher, 'exit');
    await run(['stop', '--home', home]);
    const [code] = await stopped;
    assert.equal(code, 0, output);
    const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    assert.match(readFileSync(join(home, config.journal, 'events.jsonl'), 'utf8'), /actual output/);
    assert.equal(JSON.parse(await run(['status', '--home', home])).running, false);
    await run(['unpair', '--home', home]);
    assert.throws(() => store.authenticate(config.credential), /revoked/);
  } finally {
    if (watcher && watcher.exitCode === null) { watcher.kill(); await once(watcher, 'exit').catch(() => {}); }
    source?.end(); opencode.closeAllConnections(); relay.server.closeAllConnections();
    await Promise.all([new Promise<void>(r => opencode.close(() => r())), new Promise<void>(r => relay.server.close(() => r()))]);
    store.close();
    if (resolve(directory).startsWith(resolve(tmpdir()) + sep)) rmSync(directory, { recursive: true, force: true });
  }
});

test('connect shows QR and link before agent discovery and saves pairing without starting a watcher', { timeout: 20_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aethralive-onboarding-'));
  const home = join(directory, 'home'), store = new Store(join(directory, 'relay.sqlite'));
  const relay = createRelay(store, { async call() { return { message_id: 1 }; } }, 'test_bot');
  relay.server.listen(0, '127.0.0.1'); await once(relay.server, 'listening');
  let child: ChildProcess | undefined, output = '';
  try {
    const relayUrl = `http://127.0.0.1:${(relay.server.address() as any).port}`;
    child = spawn(process.execPath, [cli, 'connect', '--home', home, '--relay', relayUrl,
      '--agent', 'no-agent-installed', '--opencode-url', 'http://127.0.0.1:1'], { windowsHide: true });
    child.stdout!.on('data', chunk => { output += chunk; }); child.stderr!.on('data', chunk => { output += chunk; });
    await until(() => /https:\/\/t.me\/test_bot\?start=([A-Za-z0-9_-]{43})/.test(output) || child!.exitCode !== null, 'pairing before discovery');
    const token = /https:\/\/t.me\/test_bot\?start=([A-Za-z0-9_-]{43})/.exec(output)?.[1];
    assert.ok(token, output);
    assert.match(output, /\/start [A-Za-z0-9_-]{43}/);
    assert.deepEqual([...readFileSync(join(home, 'pairing.png')).subarray(0, 8)], [137,80,78,71,13,10,26,10]);
    const exited = once(child, 'exit');
    await relay.update({ message: { chat: { id: 101, type: 'private' }, from: { id: 101 }, text: `/start ${token}` } });
    const [code] = await exited; assert.equal(code, 0, output);
    const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    assert.equal(config.botUrl, 'https://t.me/test_bot');
    assert.equal(store.authenticate(config.credential).chat, '101');
    assert.equal(existsSync(join(home, 'pairing.png')), false, 'used QR must be removed');
    assert.equal(existsSync(join(home, 'watcher.json')), false, 'connect must exit without a watcher');
    const count = (store.db.prepare('SELECT COUNT(*) AS n FROM devices').get() as any).n;
    assert.match(await run(['connect', '--home', home]), /Connected to Telegram/);
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM devices').get() as any).n, count, 'reconnect must not require another QR');
  } finally {
    if (child && child.exitCode === null) { child.kill(); await once(child, 'exit').catch(() => {}); }
    relay.server.closeAllConnections(); await new Promise<void>(r => relay.server.close(() => r())); store.close();
    if (resolve(directory).startsWith(resolve(tmpdir()) + sep)) rmSync(directory, { recursive: true, force: true });
  }
});

test('watcher submits a Telegram task to the selected OpenCode session and reports the result', { timeout: 20_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aethralive-prompt-'));
  const home = join(directory, 'home'); mkdirSync(home);
  let promptPath = '', promptText = '', promptDelivery = '', reported: any, issued = 0;
  const advertised: string[] = [];
  const relay = createServer(async (req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname;
    let raw = ''; for await (const chunk of req) raw += chunk;
    let value: unknown = { ok: true };
    if (path === '/device') value = { id: 'device', name: 'test', botUrl: 'https://t.me/test_bot' };
    if (path === '/commands/poll') {
      const body = JSON.parse(raw); advertised.push(body.session);
      if (!body.heartbeatOnly) { value = issued === 0 ? { id: 'new-1', text: '/new' } : issued === 1 ? { id: 'task-1', text: 'Read the project' } : {}; issued++; }
    }
    if (path === '/commands/result') { const result = JSON.parse(raw); if (!result.ok) console.error('Fixture command failure:', result.text); if (result.id === 'task-1') reported = result; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value));
  });
  let source: ServerResponse | undefined;
  const opencode = createServer(async (req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname;
    if (path === '/api/session' && req.method === 'POST') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: { id: 'created', title: 'New chat', location: { directory: process.cwd() }, time: {} } })); }
    else if (path === '/api/session/selected' || path === '/api/session/created') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: { id: path.split('/').at(-1), location: { directory: process.cwd() }, time: {} } })); }
    else if (path === '/api/session') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [
      { id: 'child', parentID: 'selected', title: 'Subagent', location: { directory: process.cwd() }, time: { updated: 999 } },
      { id: 'elsewhere', title: 'Other project', location: { directory: join(directory, 'elsewhere') }, time: { updated: 998 } },
      { id: 'selected', title: 'test', location: { directory: process.cwd() }, time: { updated: 1 } },
    ], cursor: {} })); }
    else if (path === '/api/event') { res.writeHead(200, { 'content-type': 'text/event-stream' }); source = res; res.write(`data: ${JSON.stringify({ type: 'server.connected', data: {} })}\n\n`); }
    else if (path === '/api/session/created/prompt') {
      let raw = ''; for await (const chunk of req) raw += chunk;
      promptPath = path; promptText = JSON.parse(raw).text; promptDelivery = JSON.parse(raw).delivery;
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'msg_test', sessionID: 'selected', time: { created: Date.now() }, type: 'user', payload: { text: promptText }, delivery: 'queue' }));
    } else { res.writeHead(404); res.end(); }
  });
  relay.listen(0, '127.0.0.1'); opencode.listen(0, '127.0.0.1');
  await Promise.all([once(relay, 'listening'), once(opencode, 'listening')]);
  const relayUrl = `http://127.0.0.1:${(relay.address() as any).port}`;
  const sourceUrl = `http://127.0.0.1:${(opencode.address() as any).port}`;
  writeFileSync(join(home, 'config.json'), JSON.stringify({ relay: relayUrl, credential: 'x'.repeat(43), device: 'device', journal: 'history' }));
  let child: ChildProcess | undefined, output = '';
  try {
    child = spawn(process.execPath, [cli, '--home', home, '--opencode-url', sourceUrl], { windowsHide: true });
    child.stdout!.on('data', chunk => { output += chunk; }); child.stderr!.on('data', chunk => { output += chunk; });
    await until(() => Boolean(reported) || child!.exitCode !== null, 'prompt result');
    assert.equal(promptPath, '/api/session/created/prompt', output);
    assert.ok(advertised.includes('created'), 'relay learns the new session before the next prompt');
    assert.equal(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).session, 'created');
    assert.equal(promptText, 'Read the project');
    assert.equal(promptDelivery, 'queue');
    assert.deepEqual(reported, { id: 'task-1', ok: true });
    const exited = once(child, 'exit'); await run(['stop', '--home', home]); await exited;
  } finally {
    if (child && child.exitCode === null) { child.kill(); await once(child, 'exit').catch(() => {}); }
    source?.end(); opencode.closeAllConnections(); relay.closeAllConnections();
    await Promise.all([new Promise<void>(r => opencode.close(() => r())), new Promise<void>(r => relay.close(() => r()))]);
    if (resolve(directory).startsWith(resolve(tmpdir()) + sep)) rmSync(directory, { recursive: true, force: true });
  }
});

test('watcher routes a /ghost command locally and reports its reply as the task result', { timeout: 20_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aethralive-ghost-'));
  const home = join(directory, 'home'); mkdirSync(home);
  let promptCount = 0, reported: any, issued = false;
  const relay = createServer(async (req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname;
    let raw = ''; for await (const chunk of req) raw += chunk;
    let value: unknown = { ok: true };
    if (path === '/device') value = { id: 'device', name: 'test', botUrl: 'https://t.me/test_bot' };
    if (path === '/commands/poll' && !JSON.parse(raw).heartbeatOnly) { value = issued ? {} : { id: 'ghost-1', text: '/ghost status' }; issued = true; }
    if (path === '/commands/result') { reported = JSON.parse(raw); value = { ok: true }; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value));
  });
  let source: ServerResponse | undefined;
  const opencode = createServer(async (req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname;
    if (path === '/api/session') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'selected', title: 'test' }], cursor: {} })); }
    else if (path === '/api/event') { res.writeHead(200, { 'content-type': 'text/event-stream' }); source = res; res.write(`data: ${JSON.stringify({ type: 'server.connected', data: {} })}\n\n`); }
    else if (path.startsWith('/api/session/selected/prompt')) { promptCount++; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }
    else { res.writeHead(404); res.end(); }
  });
  relay.listen(0, '127.0.0.1'); opencode.listen(0, '127.0.0.1');
  await Promise.all([once(relay, 'listening'), once(opencode, 'listening')]);
  const relayUrl = `http://127.0.0.1:${(relay.address() as any).port}`;
  const sourceUrl = `http://127.0.0.1:${(opencode.address() as any).port}`;
  writeFileSync(join(home, 'config.json'), JSON.stringify({ relay: relayUrl, credential: 'x'.repeat(43), device: 'device', journal: 'history' }));
  let child: ChildProcess | undefined, output = '';
  try {
    child = spawn(process.execPath, [cli, '--home', home, '--opencode-url', sourceUrl, '--session', 'selected'], { windowsHide: true });
    child.stdout!.on('data', chunk => { output += chunk; }); child.stderr!.on('data', chunk => { output += chunk; });
    await until(() => Boolean(reported) || child!.exitCode !== null, 'ghost result');
    assert.equal(promptCount, 0, 'ghost commands must never be sent to OpenCode as prompts');
    assert.equal(reported.id, 'ghost-1');
    assert.equal(reported.ok, true);
    assert.match(String(reported.text), /Ghost Mode is OFF/);
    const exited = once(child, 'exit'); await run(['stop', '--home', home]); await exited;
  } finally {
    if (child && child.exitCode === null) { child.kill(); await once(child, 'exit').catch(() => {}); }
    source?.end(); opencode.closeAllConnections(); relay.closeAllConnections();
    await Promise.all([new Promise<void>(r => opencode.close(() => r())), new Promise<void>(r => relay.close(() => r()))]);
    if (resolve(directory).startsWith(resolve(tmpdir()) + sep)) rmSync(directory, { recursive: true, force: true });
  }
});
