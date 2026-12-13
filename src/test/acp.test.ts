import * as acp from '@agentclientprotocol/sdk/unstable';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AcpAdapter, launchers } from '../acp.js';
import { agentAdapter, RUNTIMES } from '../agents.js';
import type { Activity } from '../activity.js';

const cwd = process.cwd();
const signal = new AbortController().signal;
const waitFor = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await delay(10);
  assert.ok(check(), 'expected ACP event');
};
function fixture(label: string) {
  const prompts: string[] = [];
  const options: string[] = [];
  const permissions: acp.RequestPermissionResponse[] = [];
  let peer: acp.AgentContext;
  const update = (sessionId: string, update: acp.SessionUpdate) => peer.notify('session/update', { sessionId, update });
  const stop = Promise.withResolvers<void>();
  const agent = acp.agent()
    .onRequest('initialize', ({ client }) => {
      peer = client;
      return { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } };
    })
    .onRequest('session/list', ({ params }) => {
      assert.equal(params.cwd, cwd);
      return { sessions: params.cursor ? [{ sessionId: 'b', cwd }] :
        [{ sessionId: 'a', cwd, title: 'A' }, { sessionId: 'outside', cwd: cwd + '/different' }], nextCursor: params.cursor ? null : 'next' };
    })
    .onRequest('session/new', () => ({ sessionId: 'new' }))
    .onRequest('session/load', async ({ params }) => {
      await update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old history' } });
      if (params.sessionId === 'b') return {};
      await update('a', { sessionUpdate: 'available_commands_update', availableCommands: [
        { name: '$review', description: '<review>' }, { name: 'check', description: 'Do a check' },
        ...Array.from({ length: 8 }, (_, i) => ({ name: '$very-long-name-' + 'a'.repeat(90) + i, description: 'demo' })),
      ] });
      return { configOptions: [{ id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: 'one',
        options: [{ value: 'two', name: 'Two' }] }] };
    })
    .onRequest('session/set_config_option', ({ params }) => { options.push(String(params.value)); return { configOptions: [] }; })
    .onNotification('session/cancel', () => { stop.resolve(); })
    .onRequest('session/prompt', async ({ params, client }) => {
      const first = params.prompt[0];
      assert.equal(first.type, 'text');
      prompts.push(first.text);
      if (first.text === 'approval' || first.text === 'wait') {
        permissions.push(await client.request('session/request_permission', { sessionId: 'a', toolCall: { toolCallId: 'file', title: 'Write <file>' }, options: [
          { name: 'Always', optionId: 'persistent', kind: 'allow_always' }, { name: 'Allow', optionId: 'one', kind: 'allow_once' },
        ] }));
        if (first.text === 'wait') { await stop.promise; return { stopReason: 'cancelled' as const }; }
      }
      await update('b', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'another thread' } });
      await update('a', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } });
      await update('a', { sessionUpdate: 'tool_call', title: 'Read', toolCallId: 't', rawInput: 'private metadata' });
      await update('a', { sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] });
      return { stopReason: 'end_turn' as const };
    });
  const adapter = new AcpAdapter(label, app => app.connect(agent), cwd);
  const cmd = (text: string) => adapter.control(adapter.session, text, signal);
  const events: Activity[] = [];
  const controller = new AbortController();
  const watching = (async () => { for await (const event of adapter.watch('a', controller.signal)) events.push(event.activity!); })();
  return { adapter, cmd, events, prompts, options, permissions, update,
    async close() { controller.abort(); await watching; adapter.close(); } };
}

test('local launchers are fixed and file observers never accept prompts', async () => {
  assert.deepEqual(RUNTIMES, ['opencode', 'codex', 'claude', 'antigravity', 'acp']);
  assert.deepEqual(launchers.antigravity().args, ['acp']);
  for (const launcher of [launchers.codex, launchers.claude]) {
    assert.equal(launcher().command, process.execPath);
    assert.match(launcher().args[0], /index\.js$/);
  }
  assert.equal((await agentAdapter('jsonl', { events: 'example' })).prompt, undefined);
  await assert.rejects(agentAdapter('constructor'), /Choose/);
});

for (const name of ['Codex', 'Claude Code', 'Antigravity']) {
  test(name + ' keeps laptop ownership when a copy is possible, unsupported or denied', async () => {
    for (const mode of ['copy', 'missing', 'denied', 'same-id']) {
      const calls: string[] = [];
      const peer = acp.agent()
        .onRequest('initialize', () => ({ protocolVersion: 1, agentCapabilities: {
          loadSession: true, sessionCapabilities: { list: {}, resume: {}, ...(mode === 'missing' ? {} : { fork: {} }) },
        } }))
        .onRequest('session/list', () => ({ sessions: [{ sessionId: 'desktop', cwd }, { sessionId: 'other', cwd: cwd + '/outside' }] }))
        .onRequest('session/load', () => { calls.push('load'); return {}; })
        .onRequest('session/resume', () => { calls.push('resume'); return {}; })
        .onRequest('session/fork', ({ params }) => {
          calls.push('fork:' + params.sessionId);
          if (mode === 'denied') throw new Error('Cannot copy active chat');
          return { sessionId: mode === 'same-id' ? params.sessionId : 'copy' };
        })
        .onRequest('session/new', () => { calls.push('new'); return { sessionId: 'new' }; })
        .onRequest('session/prompt', ({ params }) => { calls.push('prompt:' + params.sessionId); return { stopReason: 'end_turn' as const }; });
      const a = new AcpAdapter(name, app => app.connect(peer), cwd);
      try {
        await a.initialize();
        await a.sessions();
        await assert.rejects(a.selectForTelegram('other', true), /unavailable/);
        if (mode !== 'copy') {
          await assert.rejects(a.selectForTelegram('desktop', false), /Cannot copy/);
          assert.equal(a.session, '');
          assert.ok(!calls.includes('new'));
        }
        const expected = mode === 'copy' ? 'copy' : 'new';
        assert.equal(await a.selectForTelegram('desktop', true), expected);
        assert.equal(a.telegramMode, expected);
        const count = calls.length;
        assert.equal(await a.selectForTelegram(expected, false), expected);
        assert.equal(calls.length, count);
        await assert.rejects(a.prompt('desktop', 'hello'), /unavailable/);
        await a.prompt(expected, 'hello');
        await waitFor(() => !a.busy());
        assert.equal(calls.at(-1), 'prompt:' + expected);
        assert.ok(!calls.includes('load') && !calls.includes('resume'));
      } finally { a.close(); }
    }
  });

  test(name + ' uses the common protocol for session, skill, model, command and stream selection', async t => {
    const f = fixture(name);
    t.after(f.close);
    const a = f.adapter;
    await a.initialize();
    assert.deepEqual((await a.sessions()).map(s => s.id), ['a', 'b']);
    await a.select('a');
    const buttons = (await f.cmd('/menu')).buttons!.flat().map(b => b.data);
    assert.equal(a.details().model, 'one');
    assert.equal(a.details().skills, 9);
    assert.ok(buttons.includes('/models') && buttons.includes('/skills') && !buttons.includes('/agents'));
    const skills = await f.cmd('/skills');
    assert.match(skills.text, /1\/2/);
    assert.ok(skills.buttons!.flat().every(b => Buffer.byteLength(b.data) <= 64));
    const choice = skills.buttons![0][0].data;
    assert.match((await f.cmd(choice)).text, /&lt;review&gt;/);
    assert.equal(a.details().selectedSkill, '$review');
    assert.equal(f.prompts.length, 0);
    await a.prompt('a', 'this code');
    assert.equal(a.details().selectedSkill, undefined);
    await waitFor(() => !a.busy());
    await f.cmd('/run check files');
    await waitFor(() => !a.busy());
    await f.cmd('/run invalid');
    await f.cmd('/model missing');
    await f.cmd('/model two');
    assert.deepEqual(f.options, ['two']);
    assert.deepEqual(f.prompts, ['$review this code', '/check files']);
    assert.deepEqual(f.events.filter(e => e.kind === 'text').map(e => e.text), ['reply', 'reply']);
    assert.doesNotMatch(JSON.stringify(f.events), /private metadata|another thread|old history/);
    const stale = (await f.cmd('/skills')).buttons![0][0].data;
    await f.cmd('/skill review');
    await f.update('a', { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'newSkill', description: 'New' }] });
    await waitFor(() => a.snapshot.commands.length === 1);
    assert.match((await f.cmd(stale)).text, /no longer available/);
    await assert.rejects(a.prompt('a', 'task'), /Skill changed/);
    await f.cmd('/skill newSkill');
    await a.prompt('a', 'do work');
    await waitFor(() => !a.busy());
    assert.equal(f.prompts.at(-1), '/newSkill do work');
    await a.select('b');
    assert.equal(a.details().model, undefined);
    assert.ok(!a.features().includes('skills'));
    assert.match((await f.cmd(choice)).text, /expired/);
    assert.equal((await f.cmd('/new')).session, 'new');
  });
}

test('ACP approvals are explicit, one-time and cancelled by stop', async t => {
  const f = fixture('ACP');
  t.after(f.close);
  const a = f.adapter;
  await a.initialize(); await a.sessions(); await a.select('a');
  for (const task of ['approval', 'wait']) {
    await a.prompt('a', task);
    await waitFor(() => f.events.filter(e => e.state === 'Waiting for permission').length === (task === 'wait' ? 2 : 1));
    assert.equal(a.details().pending, 1);
    await assert.rejects(a.prompt('a', 'other'), /active/);
    await assert.rejects(a.select('b'), /finish/);
    const pending = await f.cmd('/permissions');
    assert.match(pending.text, /Write &lt;file&gt;/);
    const button = pending.buttons![0][0].data;
    await f.cmd(task === 'wait' ? '/stop' : button);
    await waitFor(() => !a.busy());
    assert.match((await f.cmd(button)).text, /expired/);
  }
  assert.deepEqual(f.permissions.map(p => p.outcome), [{ outcome: 'selected', optionId: 'one' }, { outcome: 'cancelled' }]);
  assert.equal(f.events.at(-1)?.state, 'Stopped');
});
