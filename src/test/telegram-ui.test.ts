import test from 'node:test';
import assert from 'node:assert/strict';
import { controls, inlineKeyboard, type ControlId } from '../catalog.js';
import { AgentView, menuPage, panelCommand, panelMarkup, validPanel } from '../telegram-ui.js';
import { activityDelivery, toolRole } from '../telegram-format.js';

const features = Object.keys(controls).filter(id => id !== 'continue') as ControlId[];
const context = { label: 'OpenCode', columns: 2, cards: true, paused: false, readOnly: false, features };
const base = { session: 's', agent: 'OpenCode', id: 'turn' };
const token = '123456789abcdef012345678';

test('the same panel adapts to activity, projects no file or tool arguments, and requires stop confirmation', () => {
  const view = new AgentView();
  const status = (state: string) => view.observe({ ...base, kind: 'status', state });
  status('Running');
  view.observe({ ...base, kind: 'tool', title: 'apply_patch', state: 'Running', input: 'private content' });
  const editing = view.render(context);
  assert.match(editing.text, /Editing files/);
  assert.doesNotMatch(JSON.stringify(editing), /private content/);
  assert.ok(editing.actions.includes('diff'));
  assert.equal(panelCommand('/panel ' + token + ' stop', token, editing), '/confirm stop');
  assert.equal(panelCommand('/panel ' + token + ' approve', token, editing), undefined);
  assert.equal(panelCommand('/panel ' + token + ' stop', '0'.repeat(24), editing), undefined);
  view.observe({ ...base, kind: 'tool', id: 'tool2', title: 'exec_command', state: 'Running' });
  assert.match(view.render(context).text, /2 tools running/);
  status('Waiting for permission');
  assert.equal(view.render(context).actions[0], 'permissions');
  status('Running');
  view.observe({ ...base, id: 'form', kind: 'tool', title: 'Questions', state: 'Running' });
  assert.equal(view.render(context).actions[0], 'questions');
  status('Completed');
  const done = view.render(context);
  assert.equal(done.actions[0], 'diff');
  assert.ok(!done.actions.includes('stop'));
  assert.equal(panelCommand('/panel ' + token + ' stop', token, done), undefined);
  status('Failed');
  assert.equal(view.render(context).actions[0], 'status');
});

test('capabilities, model, selected skill and approvals can change without a new message', () => {
  const ui = new AgentView();
  const lean = { ...context, label: 'Antigravity', features: ['status','commands','permissions','pause'] as ControlId[] };
  const initial = ui.render(lean);
  assert.ok(!initial.actions.includes('models') && !initial.actions.includes('skills'));
  const changed = ui.render({ ...lean, features: [...lean.features, 'skills', 'models'],
    details: { model: '<model>', skills: 1, selectedSkill: '$check', commands: 3 } });
  assert.notEqual(initial.signature, changed.signature);
  assert.deepEqual(changed.actions.slice(0, 2), ['skills', 'models']);
  assert.match(menuPage(changed, 1).text, /&lt;model&gt; · 1 skill · 3 commands/);
  assert.match(changed.text, /\$check/);
  assert.equal(ui.render({ ...lean, details: { pending: 1 } }).actions[0], 'permissions');
  const paused = { ...lean, paused: true, features: ['sessions','continue','permissions'] as ControlId[] };
  const mute = ui.render(paused);
  assert.deepEqual(mute.actions, ['continue', 'sessions']);
  ui.observe({ ...base, kind: 'status', state: 'Running' });
  assert.equal(ui.render({ ...paused, details: { model: 'hidden', pending: 2 } }).signature, mute.signature);
  const feed = ui.render({ ...context, readOnly: true });
  assert.deepEqual(feed.ordered, ['pause', 'sessions']);
  assert.match(feed.text, /Read only/);
});

test('only allowlisted shortcuts fit inside Telegram callbacks, and every advertised control remains reachable', () => {
  const view = new AgentView().render({ ...context, columns: 1 });
  const panel = { token, actions: view.actions, columns: view.columns, cards: true };
  assert.ok(validPanel(panel));
  for (const invalid of [{ actions: ['approve'] }, { actions: ['new'] }, { token: 'x' }, { url: 'https://invalid' },
    { actions: ['pause', 'pause'] }, { actions: ['stop','status','models','commands','history'] }]) {
    assert.equal(validPanel({ ...panel, ...invalid }), false);
  }
  for (const row of panelMarkup(panel)!.inline_keyboard) {
    assert.equal(row.length, 1);
    for (const b of row) assert.ok(b.callback_data && Buffer.byteLength(b.callback_data) <= 64);
  }
  const data = new Set<string>();
  for (let i = 1; i <= Math.ceil(features.length / 10); i++) {
    const page = menuPage(view, i);
    assert.ok(inlineKeyboard(page.buttons));
    for (const button of page.buttons.flat()) if (button.data && !button.data.startsWith('/menu')) data.add(button.data);
  }
  assert.equal(data.size, features.length);
});

test('different agent tool names share the same layouts', () => {
  for (const name of ['Bash', 'exec_command', 'run_command', 'execute']) {
    assert.equal(toolRole(name), 'Terminal');
    const delivery = activityDelivery({ title: name + ' · Running', format: 'tool', text: 'x < 3' }, '1');
    assert.match(delivery.basic.data.text, /<pre>x &lt; 3<\/pre>/);
  }
  for (const name of ['Edit', 'apply_patch', 'replace_file_content']) assert.equal(toolRole(name), 'Editing files');
  assert.equal(toolRole('mcp__lookup'), 'Using MCP');
  const search = activityDelivery({ title: 'Grep · Completed', format: 'tool', text: 'a\nb\nc\nd' }, '1');
  assert.match(search.rich!.data.rich_message.html, /^<details>/);
});
