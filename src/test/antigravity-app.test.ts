import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { antigravityApp, appMime, appUri } from '../antigravity-app.js';
import { Store } from '../store.js';
import { createRelay } from '../relay.js';
import { LiveQueue } from '../lifecycle.js';
import { Journal } from '../local.js';

test('overlapping Antigravity requests keep the feed live until the final reply', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aethralive-overlap-'));
  const app = antigravityApp(), c = new AbortController();
  const [{ id }] = await app.adapter.sessions();
  const view = app.attach()!, journal = new Journal(home), live = new LiveQueue(journal, id);
  const watching = (async () => {
    for await (const event of app.adapter.watch(id, c.signal)) live.receive(event);
  })();
  let next = app.poll(view, undefined, c.signal);
  const deliver = async () => {
    const pending = app.adapter.prompt!(id, 'task', c.signal);
    const message = (await next)!;
    next = app.poll(view, { id: message.id!, accepted: true }, c.signal);
    await pending;
    return message.id!;
  };
  try {
    for (let n = 0; n < 3; n++) {
      const first = await deliver(), second = await deliver();
      assert.ok(app.reply(first, 'first reply'));
      assert.ok(app.progress(second, 'second tool', 'Terminal', 'Running'));
      assert.ok(app.progress(second, 'tests passed', 'Terminal', 'Completed'));
      assert.ok(app.progress(second, 'another command', 'Terminal', 'Running'));
      assert.ok(app.progress(second, 'build failed', 'Terminal', 'Failed'));
      assert.ok(app.progress(second, 'lint', 'Terminal', 'Running', 'a'));
      assert.ok(app.progress(second, 'bundle', 'Terminal', 'Running', 'b'));
      assert.ok(app.progress(second, '1 file', 'Terminal', 'Completed', 'b'));
      assert.ok(app.progress(second, '0 warnings', 'Terminal', 'Completed', 'a'));
      assert.ok(app.reply(second, 'second reply'));
    }
    await delay(10);
    const visible = new Map<string, string>();
    await journal.drain(async a => { if (a.kind === 'text') visible.set(a.key, a.text); });
    const messages = [...visible.values()];
    assert.equal(messages.filter(s => s.includes('lint') && s.includes('0 warnings')).length, 3);
    assert.equal(messages.filter(s => s.includes('bundle') && s.includes('1 file')).length, 3);
    assert.equal(messages.filter(s => s.includes('second tool') && s.includes('tests passed')).length, 3);
    assert.equal(messages.filter(s => s.includes('another command') && s.includes('build failed')).length, 3);
    assert.equal(messages.filter(s => s === 'second reply').length, 3);
    assert.equal(journal.events.filter(e => e.activity?.state === 'Completed' && e.activity.kind === 'status').length, 3);
  } finally {
    app.adapter.close?.(); await next; c.abort(); await watching;
    if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true });
  }
});

test('only the active Antigravity card can take messages and only a delivered request permits a reply', async () => {
  const app = antigravityApp();
  const controller = new AbortController();
  const signal = controller.signal;
  const id = (await app.adapter.sessions())[0].id;
  const send = () => app.adapter.prompt!(id, 'phone', signal);
  await assert.rejects(send(), /setup card/);
  const stale = app.attach()!;
  const view = app.attach()!;
  assert.equal(await app.poll(stale, undefined, signal), undefined);
  const incoming = app.poll(view, undefined, signal);
  assert.equal(app.attach(), undefined);
  const sent = send();
  const message = (await incoming)!;
  assert.ok(message.id && message.text === 'phone');
  const poll = app.poll(view, { id: message.id, accepted: false }, signal);
  await assert.rejects(sent, /confirm delivery/);
  assert.equal(app.reply(message.id, 'denied'), false);
  const next = send();
  const second = (await poll)!;
  assert.notEqual(second.id, message.id);
  const after = app.poll(view, { id: second.id!, accepted: true }, signal);
  await next;
  app.adapter.onPause?.();
  assert.equal(app.reply(second.id!, 'late'), false);
  app.adapter.close?.();
  assert.equal(await after, undefined);
  assert.equal(await app.poll(view, undefined, signal), undefined);
});

async function until(check: () => boolean, label: string) {
  const end = Date.now() + 12000;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timeout: ' + label);
    await delay(40);
  }
}

test('Antigravity App card sends to the current host chat and returns one answer without launching ACP', { timeout: 40000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'aethralive-app-'));
  const store = new Store(join(home, 'relay.sqlite'));
  const sent: string[] = [];
  const relay = createRelay(store, { async call(_method, data) {
    if (typeof data.text === 'string') sent.push(data.text);
    return { message_id: sent.length };
  } }, 'test_bot', undefined, false);
  const send = (id: number, text: string) => relay.update({ update_id: id, message: {
    chat: { id: 101, type: 'private' }, from: { id: 101 }, text,
  } });
  const client = new Client({ name: 'Antigravity', version: '2.37' }, {
    capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [appMime] } } },
  });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [
      process.env.AETHRALIVE_TEST_CLI || fileURLToPath(new URL('../cli.js', import.meta.url)), 'mcp', '--home', home,
      '--relay', 'http://127.0.0.1:' + (relay.server.address() as any).port,
    ], env: { AETHRALIVE_AGY_PATH: join(home, 'no-ACP-allowed') } }));
    const list = (await client.listTools()).tools;
    assert.deepEqual(list.find(t => t.name === 'aethralive_setup')?._meta?.ui, { resourceUri: appUri });
    assert.deepEqual(list.find(t => t.name === 'aethralive_inbox')?._meta?.ui, { visibility: ['app'] });
    const resource = await client.readResource({ uri: appUri });
    assert.ok('text' in resource.contents[0]);
    const html = resource.contents[0].text;
    const setup = await client.callTool({ name: 'aethralive_setup', arguments: {} });
    assert.ok(setup._meta?.aethraliveView);
    const token = (setup.content as any)[0].text.match(/start=([\w-]{43})/)![1];
    assert.ok(!html.includes(token));
    // Exercise the actual card script against a mock host and the real MCP server.
    const messages: string[] = [];
    const errors: any[] = [];
    let receive: (evt: any) => void;
    let mounted = false;
    const parent = { postMessage: async (rpc: any) => {
      const deliver = (data: any) => receive({ source: parent, data: { jsonrpc: '2.0', ...data } });
      try {
        if (rpc.method === 'ui/initialize') return deliver({ id: rpc.id, result: { hostCapabilities: { message: { text: {} } } } });
        if (rpc.method === 'ui/notifications/initialized') return deliver({ method: 'ui/notifications/tool-result', params: setup });
        if (rpc.method === 'tools/call') {
          assert.equal(rpc.params.name, 'aethralive_inbox');
          mounted = true;
          return deliver({ id: rpc.id, result: await client.callTool(rpc.params) });
        }
        assert.equal(rpc.method, 'ui/message');
        assert.equal(rpc.params.role, 'user');
        assert.equal(rpc.params._meta, undefined, 'never create a background chat');
        messages.push(rpc.params.content[0].text);
        deliver({ id: rpc.id, result: {} });
      } catch (err) { errors.push(err); deliver({ id: rpc.id, error: {} }); }
    } };
    runInNewContext(html.match(/<script>([\s\S]*)<\/script>/)![1], {
      document: { querySelector: () => ({}) }, setTimeout, clearTimeout,
      window: { parent, addEventListener: (_name: string, callback: typeof receive) => { receive = callback; } },
    });
    await until(() => mounted, 'card handshake');
    await send(1, '/start ' + token);
    await until(() => sent.some(s => s.includes('Shared chat')), 'connected');
    await send(2, 'from phone');
    await until(() => messages.length === 1, 'posted to laptop chat');
    assert.match(messages[0], /from phone$/);
    const requestId = messages[0].match(/requestId ([\da-f-]+)/)![1];
    const progress = () => client.callTool({ name: 'aethralive_progress', arguments: {
      requestId, tool: 'Terminal', state: 'Running', text: 'Checking tests',
    } });
    assert.ok(!(await progress()).isError);
    await until(() => sent.some(s => s.includes('Checking tests') && s.includes('Terminal')), 'tool progress');
    const reply = () => client.callTool({ name: 'aethralive_reply', arguments: { requestId, text: 'desktop response' } });
    assert.ok(!(await reply()).isError);
    assert.equal((await reply()).isError, true);
    assert.equal((await progress()).isError, true);
    await until(() => sent.some(s => s.includes('desktop response')), 'reply delivered');
    assert.equal(sent.filter(s => s.includes('desktop response')).length, 1);
    assert.equal((await client.callTool({ name: 'aethralive_setup', arguments: {} }))._meta?.aethraliveView, undefined);
    await client.callTool({ name: 'aethralive_disconnect', arguments: {} });
    assert.deepEqual(errors, []);
  } finally {
    await client.close();
    relay.server.closeAllConnections(); relay.server.close(); store.close();
    if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true });
  }
});
