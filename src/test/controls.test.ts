import test from 'node:test';
import assert from 'node:assert/strict';
import { openCodeControls } from '../controls.js';
import { cleanUi } from '../display.js';
import { fromClient } from '../adapter.js';

test('MCP project scope covers OpenCode discovery, Telegram menus and direct chat IDs', async () => {
  const chats = [
    { id: 'a', title: 'Allowed', location: { directory: process.cwd() } },
    { id: 'b', title: 'Private', location: { directory: process.cwd() + '/other' } },
    { id: 'c', title: 'Unknown' },
  ];
  const adapter = fromClient({ session: {
    list: async () => ({ data: chats, cursor: {} }),
    get: async ({ sessionID }: { sessionID: string }) => chats.find(s => s.id === sessionID),
  } } as any, process.cwd());
  const control = (text: string) => adapter.control!('a', text, new AbortController().signal);
  assert.deepEqual((await adapter.sessions()).map(s => s.id), ['a']);
  const menu = JSON.stringify(await control('/sessions'));
  assert.match(menu, /Allowed/);
  assert.doesNotMatch(menu, /Private|Unknown/);
  assert.equal((await control('/continue a')).session, 'a');
  await assert.rejects(control('/continue b'), /connected project/);
  await assert.rejects(control('/continue c'), /connected project/);
});

test('skills and MCP buttons execute only live, validated adapter capabilities', async () => {
  const calls: unknown[] = [];
  const client: any = {
    session: { get: async () => ({ location: { directory: 'C:/project' } }), skill: async (v: unknown) => { calls.push(v); } },
    skill: { list: async () => ({ data: [{ id: 'skill-long-id', name: 'Review' }] }) },
    mcp: { list: async () => ({ data: [{ name: 'docs', status: { status: 'disabled' } }] }), connect: async (v: unknown) => { calls.push(v); } },
  };
  const control = openCodeControls(client), signal = new AbortController().signal;
  const skills = await control('s', '/skills', signal);
  await control('s', skills.buttons![0][0].data, signal);
  assert.deepEqual(calls.shift(), { sessionID: 's', id: 'skill-long-id' });
  const mcps = await control('s', '/mcps', signal);
  await control('s', mcps.buttons![0][0].data, signal);
  assert.deepEqual(calls.shift(), { server: 'docs', location: { directory: 'C:/project' } });
  await control('s', '/mcp_connect missing', signal);
  await control('s', '/skill missing', signal);
  assert.equal(calls.length, 0);
  const restarted = openCodeControls(client);
  assert.match((await restarted('s', skills.buttons![0][0].data, signal)).text, /EXPIRED/);
});

test('commands remain discoverable without custom project commands and UI decoration is removed', async () => {
  const control = openCodeControls({ session: {} } as any);
  const result = await control('s', '/commands', new AbortController().signal);
  assert.match(result.text, /available/);
  assert.equal(result.buttons![0].length, 2);
  assert.equal(cleanUi('🧠 Models'), 'Models');
  assert.equal(cleanUi('✅ Confirm'), 'Confirm');
});

test('Telegram controls expose paginated native buttons and opaque model actions', async () => {
  let selected: any;
  const models = Array.from({ length: 10 }, (_, i) => ({ id: `model-${i}`, providerID: 'provider-with-a-long-name', name: `Model ${i}`, enabled: true }));
  const client: any = {
    session: {
      get: async () => ({ id: 's', title: 'Chat', location: { directory: 'C:/project' }, time: {} }),
      switchModel: async (value: any) => { selected = value.model; },
    },
    model: { list: async () => ({ data: models }) },
  };
  const control = openCodeControls(client), signal = new AbortController().signal;
  const menu = await control('s', '/menu', signal);
  assert.ok(menu.buttons?.flat().some(button => button.data === '/models'));
  const first = await control('s', '/models', signal);
  assert.match(first.text, /page 1\/2/);
  assert.equal(first.buttons?.filter(row => row[0]?.data.startsWith('/pick ')).length, 4);
  assert.ok(first.buttons?.filter(row => row[0]?.data.startsWith('/pick ')).every(row => row.length === 2));
  assert.ok(first.buttons?.flat().every(button => Buffer.byteLength(button.data) <= 64));
  const next = first.buttons!.flat().find(button => button.data === '/models 2')!;
  const second = await control('s', next.data, signal);
  assert.match(second.text, /page 2\/2/);
  const choice = second.buttons!.flat().find(button => button.data.startsWith('/pick '))!;
  await control('s', choice.data, signal);
  assert.deepEqual(selected, { providerID: 'provider-with-a-long-name', id: 'model-8' });
});

test('session titles and paths cannot inject Telegram HTML', async () => {
  const client: any = {
    session: {
      get: async () => ({ id: 's', title: '<b>&x</b>', location: { directory: 'C:/a<b>&c' }, time: {} }),
      list: async () => ({ data: [{ id: 's', title: '<b>&x</b>' }], cursor: {} }),
      diff: async () => [{ file: 'a<b>.ts', additions: 1, deletions: 0, patch: '+<i>tag</i>' }],
    },
  };
  const control = openCodeControls(client), signal = new AbortController().signal;
  for (const command of ['/sessions', '/status', '/diff']) {
    const result = await control('s', command, signal);
    assert.ok(!result.text.includes('<b>&x</b>'), `${command} leaked an unescaped title`);
    assert.ok(!result.text.includes('a<b>'), `${command} leaked an unescaped path or filename`);
    assert.match(result.text, /&lt;|&amp;/, `${command} should contain escaped values`);
  }
});

test('Stop requires a button confirmation', async () => {
  let interrupted = false;
  const client: any = { session: { interrupt: async () => { interrupted = true; } } };
  const control = openCodeControls(client), signal = new AbortController().signal;
  const confirm = await control('s', '/confirm stop', signal);
  assert.equal(interrupted, false);
  assert.equal(confirm.buttons?.[0]?.[0]?.data, '/stop');
  await control('s', '/stop', signal);
  assert.equal(interrupted, true);
});
