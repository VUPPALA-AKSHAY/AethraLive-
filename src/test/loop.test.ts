import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { LocalCommands } from '../local-commands.js';
import { Store } from '../store.js';
import { commandMenu, disconnectedMenu, validPresence } from '../catalog.js';
import { discovery } from '../command-browser.js';
import { logAdapter } from '../agents.js';
import { LiveQueue } from '../lifecycle.js';
import { Journal, readJson, saveJson } from '../local.js';
import type { Action } from '../protocol.js';

test('a transient file lock during a chat switch preserves the previous selection until replacement', t => {
  const home = mkdtempSync(join(tmpdir(), 'aethra-switch-'));
  const path = join(home, 'config.json');
  t.after(() => { if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true }); });
  saveJson(path, { agent: 'codex' });
  const rename = fs.renameSync;
  let attempts = 0;
  const lock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === path) {
      assert.deepEqual(readJson(path, {}), { agent: 'codex' });
      if (++attempts < 3) throw Object.assign(new Error('locked'), { code: process.platform === 'win32' ? 'EPERM' : 'EBUSY' });
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    saveJson(path, { agent: 'claude' });
    assert.equal(attempts, 3);
    assert.deepEqual(readJson(path, {}), { agent: 'claude' });
    lock.mock.mockImplementation(() => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
    assert.throws(() => saveJson(path, { agent: 'antigravity' }), /disk full/);
    assert.equal(lock.mock.callCount(), 4);
    assert.deepEqual(readJson(path, {}), { agent: 'claude' });
    assert.deepEqual(fs.readdirSync(home), ['config.json']);
  } finally {
    lock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('reconnecting preserves slash suggestions and menu navigation, without accepting commands', () => {
  for (const desktop of ['codex', 'claude', 'antigravity'] as const) {
    const offline = (text: string) => disconnectedMenu(text, ['sessions', 'commands', 'stop'], true, { desktop });
    assert.match(offline('/mo') ?? '', /\/model/);
    assert.equal(offline('/menu 2'), offline('/menu'));
    assert.equal(offline('/commands 2'), offline('/commands'));
    assert.match(offline('/search 2') ?? '', /No matches/);
    for (const input of ['/stop', '/model', '/mo task', '/unknown', 'task']) assert.equal(offline(input), undefined);
  }
});

test('retries of a search tap open just one prompt and never submit work', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const pair = store.createPair('test', true);
  store.pair(pair.token, '101', '101');
  const device = store.authenticate(pair.credential);
  let prompts = 0;
  const commands = new LocalCommands(store, { async call(method, data) {
    if (method === 'sendMessage' && data.reply_markup) prompts++;
  } });
  const presence = { controls: true, agent: 'codex', desktop: 'codex', session: 'chat', features: ['commands'] };
  await commands.poll(device, presence);
  for (let i = 0; i < 5; i++) await commands.enqueue('101', '/menu search', 99);
  assert.equal(prompts, 1);
  await commands.enqueue('101', '/search', 100);
  assert.equal(prompts, 2);
  assert.deepEqual(await commands.poll(device, presence), {});
});

test('delayed Telegram registration cannot put a previous session back in the slash picker', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const pair = store.createPair('test', true);
  store.pair(pair.token, '101', '101');
  const device = store.authenticate(pair.credential);
  const releases: Array<() => void> = [];
  let visible = '';
  const commands = new LocalCommands(store, { async call(method, data) {
    assert.equal(method, 'setMyCommands');
    await new Promise<void>(resolve => releases.push(resolve));
    visible = (data.commands as { command: string }[]).find(c => c.command.startsWith('session_'))!.command;
  } });
  for (let cycle = 0; cycle < 10; cycle++) {
    for (let i = 0; i < 5; i++) {
      const session = 'session_' + cycle + '_' + i;
      await commands.poll(device, { controls: true, agent: 'claude', session, features: ['commands'], slash: [session], heartbeatOnly: true });
    }
    // Complete outstanding requests in the worst possible order.
    while (releases.length) { releases.pop()!(); await tick(); }
    assert.equal(visible, 'session_' + cycle + '_4');
  }
});

test('native ACP commands that share an OpenCode control name stay available on all three agents', () => {
  const names = ['diff', 'copy', 'history', 'questions', 'agents', 'plan', 'review'];
  for (const agent of ['codex', 'claude', 'antigravity']) {
    const extra = discovery({ label: agent, async sessions() { return []; }, async *watch() {},
      availableCommands: () => [...names, 'revoke', 'panel', 'ghost', 'live', 'new'].map(name => ({ name, description: '' })) });
    assert.deepEqual(extra.slash, names);
    assert.ok(validPresence({ agent, session: 's', features: ['commands'], controls: true, ...extra }));
    const picker = commandMenu(['commands'], false, extra);
    for (const name of names) assert.equal(picker.filter(c => c.command === name).length, 1);
  }
});

test('Codex transcript recovery preserves in-flight tool identity and the rest of the turn', { timeout: 10000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'aethra-gap-'));
  const file = join(home, 'thread.jsonl'), missing = join(home, 'missing.jsonl');
  const controller = new AbortController();
  const line = (type: string, payload: object) => JSON.stringify({ type, payload }) + '\n';
  writeFileSync(file, line('session_meta', { id: 'chat' }));
  const journal = new Journal(join(home, 'journal')), live = new LiveQueue(journal, 'chat');
  const sent: Action[] = [];
  const ready = Promise.withResolvers<void>();
  const drain = async () => journal.drain(async a => { sent.push(a); });
  const source = logAdapter(file, 'codex');
  const events = source.watch('chat', controller.signal, ready.resolve)[Symbol.asyncIterator]();
  const next = async () => { const { value } = await events.next(); live.receive(value); await drain(); return value.activity; };
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const first = next();
    await ready.promise;
    appendFileSync(file, line('event_msg', { type: 'task_started' }) +
      line('response_item', { type: 'function_call', name: 'exec_command', arguments: { cmd: 'npm test' }, call_id: 'one' }));
    await first;
    await next();
    renameSync(file, missing);
    assert.equal((await next()).state, 'Offline');
    renameSync(missing, file);
    appendFileSync(file, line('response_item', { type: 'function_call_output', call_id: 'one', output: 'all passed' }) +
      line('response_item', { type: 'message', id: 'two', role: 'assistant', content: 'done' }) +
      line('event_msg', { type: 'task_complete' }));
    for (;;) {
      const activity = await next();
      if (activity.kind === 'status' && activity.state === 'Completed') break;
    }
    const cards = sent.filter(a => a.kind === 'text');
    assert.equal(cards.length, 3);
    assert.equal(cards[0].key, cards[1].key);
    assert.match(cards[1].text, /npm test[\s\S]*all passed/);
    assert.equal(cards[2].text, 'done');
  } finally {
    clearTimeout(timeout); controller.abort(); await events.return?.();
    if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true });
  }
});
