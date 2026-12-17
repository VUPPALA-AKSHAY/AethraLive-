import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../store.js';
import { createRelay } from '../relay.js';
import type { TelegramApi } from '../telegram.js';

const cli = process.env.AETHRALIVE_TEST_CLI || fileURLToPath(new URL('../cli.js', import.meta.url));

test('standalone watcher and runtime switches leave the original laptop chats writable', { timeout: 75000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'aethralive-lock-'));
  const store = new Store(join(home, 'relay.sqlite'));
  const sent: string[] = [];
  const telegram: any[] = [];
  const relay = createRelay(store, { async call(_method, data) {
    telegram.push({ method: _method, ...data });
    if (typeof data.text === 'string') sent.push(data.text);
    return { message_id: sent.length };
  } }, 'test_bot', undefined, false);
  const pair = store.createPair('laptop');
  store.pair(pair.token, '101', '101');
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  const url = 'http://127.0.0.1:' + (relay.server.address() as any).port;
  const id = '12345678-1234-1234-1234-123456789abc';
  const old = '87654321-1234-1234-1234-123456789abc';
  const config = join(home, 'config.json');
  writeFileSync(config, JSON.stringify({ relay: url, credential: pair.credential, device: 'dev', journal: 'journal',
    agent: 'codex', session: old, sessions: { codex: old, antigravity: 'laptop' } }));
  mkdirSync(join(home, 'sessions'));
  writeFileSync(join(home, 'session_index.jsonl'), JSON.stringify({ id: old, thread_name: 'Launch video' }));
  for (const thread of [id, old]) {
    writeFileSync(join(home, 'sessions', thread + '.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: thread, cwd: home } }) + '\n');
  }
  const dir = join(home, 'npm/node_modules/@openai/codex/bin');
  mkdirSync(dir, { recursive: true });
  const launcher = join(dir, 'codex.js');
  writeFileSync(launcher, '#!/usr/bin/env node\n' +
    "if (process.argv.includes('--help')) console.log('--thread --message'); else require('node:fs').writeFileSync('queued', JSON.stringify(process.argv.slice(2)));",
    { mode: 0o700 });
  writeFileSync(join(home, 'acp'), `
    const fs = require('node:fs');
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {method,id}=JSON.parse(line);
      fs.appendFileSync('operations',method+'\\n');
      const send = result => console.log(JSON.stringify({jsonrpc:'2.0', id, result}));
      if(method==='initialize') send({protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{list:{},resume:{}}}});
      if(method==='session/list') send({sessions:[{sessionId:'laptop',cwd:process.cwd()}]});
      if(method==='session/new') send({sessionId:'separate'});
      if(method==='session/load'||method==='session/resume') send({});
    });
  `);
  const env = { ...process.env, CODEX_THREAD_ID: id, APPDATA: home, CODEX_HOME: home,
    CODEX_PATH: process.platform === 'win32' ? undefined : launcher, AETHRALIVE_AGY_PATH: process.execPath };
  const child = spawn(process.execPath, [cli, '--agent', 'codex', '--home', home], { cwd: home, windowsHide: true, env });
  const exit = once(child, 'exit');
  const send = (update_id: number, text: string) => relay.update({ update_id, message: {
    chat: { id: 101, type: 'private' }, from: { id: 101 }, text,
  } });
  const selected = () => JSON.parse(readFileSync(config, 'utf8')).session;
  try {
    await until(() => sent.some(s => s.includes('Shared chat')), 'Codex panel');
    assert.equal(selected(), id, 'host thread beats a stale saved conversation');
    const picker = telegram.find(c => c.method === 'setMyCommands').commands;
    assert.ok(picker.some((c: any) => c.command === 'model'));
    await send(101, '/pause');
    await until(() => sent.some(s => s.includes('Updates paused')), 'pause');
    await send(102, '/continue');
    await until(() => sent.some(s => s.includes('Updates resumed')), 'continue');
    await send(103, '/menu');
    const search = () => telegram.find(c => c.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === '/menu search');
    await until(search, 'menu with search');
    await relay.update({ update_id: 104, callback_query: { id: 'click', from: { id: 101 },
      message: { message_id: 99, chat: { id: 101, type: 'private' } }, data: '/menu search' } });
    const question = telegram.find(c => c.reply_markup?.force_reply);
    assert.ok(question.reply_markup.input_field_placeholder);
    await relay.update({ update_id: 105, message: { chat: { id: 101, type: 'private' }, from: { id: 101 },
      text: 'launch', reply_to_message: { text: question.text, from: { is_bot: true } } } });
    const hits = () => telegram.find(c => c.text?.includes('Search · launch'));
    await until(hits, 'query results');
    await send(106, hits().reply_markup.inline_keyboard[0][0].callback_data);
    await until(() => selected() === old, 'search result selected');
    await send(107, '/mo');
    await until(() => sent.some(s => s.includes('Search · mo')), 'partial slash');
    await send(108, '/continue ' + id);
    await until(() => selected() === id, 'original chat restored');
    assert.equal(existsSync(join(home, 'queued')), false);
    const event = (payload: object) => JSON.stringify({ type: 'event_msg', payload }) + '\n';
    appendFileSync(join(home, 'sessions', id + '.jsonl'), event({ type: 'task_started' }) +
      event({ type: 'item_completed', thread_id: id, item: { type: 'CommandExecution', id: 'cmd1',
        command: ['pwsh', '-Command', 'npm test'], aggregated_output: '42 tests passed', exit_code: 0 } }) +
      event({ type: 'task_complete' }));
    await until(() => sent.some(s => s.includes('Terminal') && s.includes('npm test') && s.includes('42 tests passed')), 'native shell card');
    // Replay the burst reported in ISSUE.MD without waiting for individual
    // responses. A duplicate update from Telegram must only be handled once.
    for (let cycle = 0; cycle < 2; cycle++) {
      const destination = cycle === 0 ? old : id;
      const offset = telegram.length;
      const burst = ['/sessions', '/continue ' + destination, '/mo', '/menu', '/menu'];
      for (const [i, text] of burst.entries()) await send(200 + 10 * cycle + i, text);
      await send(204 + 10 * cycle, '/menu');
      const menus = () => telegram.slice(offset).filter(c => c.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === '/menu search');
      await until(() => menus().length >= 2, 'both menu taps after switch');
      assert.equal(selected(), destination);
      assert.ok(menus().every(m => m.text.includes(cycle === 0 ? 'Launch video' : id)));
      assert.equal(telegram.slice(offset).filter(c => c.text?.includes('Search · mo')).length, 1);
      assert.ok(!telegram.slice(offset).some(c => c.text?.includes('Reconnecting')));
    }
    assert.equal(existsSync(join(home, 'queued')), false);
    await send(1, 'phone task');
    await until(() => sent.some(s => s.includes('Queued in Codex')), 'queue accepted');
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'queued'), 'utf8')), ['queue', '--thread', id, '--message=phone task']);
    await send(2, '/runtime antigravity confirm');
    await until(() => sent.some(s => s.includes('Connected to Antigravity')), 'Antigravity switched');
    assert.equal(selected(), 'separate');
    await send(3, '/continue laptop');
    await until(() => sent.some(s => s.includes('Cannot copy')), 'explicit desktop session refused');
    assert.equal(selected(), 'separate');
    assert.doesNotMatch(readFileSync(join(home, 'operations'), 'utf8'), /session\/(load|resume)/);
    await send(4, '/runtime codex confirm');
    await until(() => sent.some(s => s.includes('Connected to Codex')), 'Codex restored');
    assert.equal(selected(), id);
    await run(['stop', '--home', home]);
    await exit;
    assert.equal(child.exitCode, 0);
  } finally {
    if (child.exitCode === null) { child.kill(); await exit; }
    relay.server.closeAllConnections(); relay.server.close(); store.close();
    if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true });
  }
});

test('Antigravity terminal and Telegram share one live ACP chat and serialize overlapping prompts', { timeout: 35000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'aethralive-agy-'));
  const store = new Store(join(home, 'relay.sqlite'));
  const sent: string[] = [];
  const relay = createRelay(store, { async call(_method, data) {
    if (typeof data.text === 'string') sent.push(data.text);
    return { message_id: sent.length };
  } }, 'test_bot', undefined, false);
  // Node stands in for the local agy binary and receives its usual 'acp' argument.
  writeFileSync(join(home, 'acp'), `
    const fs = require('node:fs');
    let working = false;
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {method,params,id}=JSON.parse(line);
      const send = data => console.log(JSON.stringify({jsonrpc:'2.0', ...data}));
      if(method==='initialize') send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{list:{},resume:{}}}}});
      if(method==='session/list') send({id,result:{sessions:[{sessionId:'laptop',cwd:process.cwd()}]}});
      if(method==='session/load'||method==='session/resume') {
        fs.writeFileSync('stolen',method); send({id,result:{}});
      }
      if(method==='session/new') send({id,result:{sessionId:'shared-thread'}});
      if(method==='session/prompt') {
        const text = params.prompt[0].text;
        fs.appendFileSync('requests', params.sessionId+' '+text+' '+working+'\\n');
        working = true;
        const complete = () => {
          send({method:'session/update',params:{sessionId:params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'reply to '+text}}}});
          working = false;
          send({id,result:{stopReason:'end_turn'}});
        };
        if(text==='laptop') {
          const timer = setInterval(() => { if (fs.existsSync('release')) { clearInterval(timer); complete(); } }, 30);
        } else complete();
      }
    });
  `);
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  const url = 'http://127.0.0.1:' + (relay.server.address() as any).port;
  const child = spawn(process.execPath, [cli, 'antigravity', '--home', home, '--relay', url], {
    cwd: home, windowsHide: true, env: { ...process.env, AETHRALIVE_AGY_PATH: process.execPath },
  });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const exited = once(child, 'exit');
  const send = (id: number, text: string) => relay.update({ update_id: id, message: {
    chat: { id: 101, type: 'private' }, from: { id: 101 }, text,
  } });
  try {
    await until(() => output.includes('?start=') || child.exitCode !== null, 'terminal pairing');
    const token = output.match(/start=([\w-]{43})/)?.[1];
    assert.ok(token, 'missing terminal pairing link');
    await send(1, '/start ' + token);
    await until(() => output.includes('Shared Antigravity chat shared-thread'), 'terminal ready');
    child.stdin.write('laptop\n');
    await until(() => existsSync(join(home, 'requests')), 'laptop running');
    await send(2, 'phone');
    await until(() => sent.some(s => s.includes('Queued after')), 'Telegram message queued');
    writeFileSync(join(home, 'release'), '');
    await until(() => sent.some(s => s.includes('reply to phone')) && output.includes('reply to phone'), 'both surfaces received replies');
    assert.ok(sent.some(s => s.includes('reply to laptop')) && output.includes('reply to laptop'));
    await send(3, '/continue laptop');
    await until(() => sent.some(s => s.includes('Cannot copy')), 'refused takeover from a session switch');
    assert.equal(existsSync(join(home, 'stolen')), false);
    child.stdin.write('still writable\n');
    await until(() => output.includes('reply to still writable'), 'original laptop input still available');
    assert.equal(readFileSync(join(home, 'requests'), 'utf8'), 'shared-thread laptop false\nshared-thread phone false\nshared-thread still writable false\n');
    child.stdin.write('/exit\n');
    await until(() => child.exitCode !== null, 'clean terminal exit');
    await exited;
    assert.equal(child.exitCode, 0);
  } finally {
    if (child.exitCode === null) { child.kill(); await exited; }
    relay.server.closeAllConnections(); relay.server.close(); store.close();
    if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true });
  }
});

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
