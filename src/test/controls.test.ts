import test from 'node:test';
import assert from 'node:assert/strict';
import { openCodeControls } from '../controls.js';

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
  assert.equal(first.buttons?.filter(row => row[0]?.data.startsWith('/pick ')).length, 8);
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
