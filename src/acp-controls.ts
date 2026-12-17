import type { AvailableCommand, RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk/unstable';
import { randomBytes } from 'node:crypto';
import type { AcpAdapter } from './acp.js';
import { controlButtons, sharedControls, type ControlId } from './catalog.js';
import type { ControlButton, ControlResult } from './controls.js';
import { escapeHtml } from './protocol.js';

const token = () => randomBytes(10).toString('hex');
const menu = [{ text: 'Menu', data: '/menu' }];
const reply = (text: string, ...rows: ControlButton[][]): ControlResult =>
  ({ text, buttons: [...rows.filter(row => row.length), menu] });
const short = (text: string, limit = 58) => Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, limit).join('');
const pageSize = 8;
type Item = { label: string; action: () => Promise<ControlResult> | ControlResult };
type Pending = { title: string; finish: (accept?: boolean) => void; canAccept: boolean };
const invocation = (name: string) => name.startsWith('$') ? name : '/' + name;

export class AcpControls {
  private actions = new Map<string, Item['action']>();
  private requests = new Map<string, Pending>();
  private selected?: string;
  constructor(private adapter: AcpAdapter) {}
  clearRequests() { for (const request of this.requests.values()) request.finish(); }
  reset() { this.selected = undefined; this.actions.clear(); this.clearRequests(); }
  private get commands() { return this.adapter.snapshot.commands; }
  private get model() {
    const option = this.adapter.snapshot.options.find(o => o.category === 'model' || o.id === 'model');
    return option?.type === 'select' ? option : undefined;
  }
  private get models() {
    return this.model?.options.flatMap(o => 'options' in o ? o.options : [o]) ?? [];
  }
  private get skills() {
    // Some ACP agents identify skills with a $ prefix. Others expose them as
    // ordinary slash commands, without a separate skill inventory.
    const tagged = this.commands.filter(c => c.name.startsWith('$') || c._meta?.kind === 'skill');
    return tagged.length ? tagged : this.commands;
  }
  details() {
    const model = this.model;
    const selected = this.commands.find(c => c.name === this.selected);
    return {
      model: model && (this.models.find(o => o.value === model.currentValue)?.name || model.currentValue),
      selectedSkill: selected && invocation(selected.name),
      commands: this.commands.length,
      skills: this.skills === this.commands ? 0 : this.skills.length,
      pending: this.requests.size,
    };
  }
  features(): ControlId[] {
    const ids: ControlId[] = ['sessions', 'new', 'status', 'stop', 'permissions', 'commands'];
    if (this.commands.length) ids.push('skills');
    if (this.models.length) ids.push('models');
    if (this.adapter.canFork) ids.push('fork');
    if (this.commands.some(c => c.name === 'mcp')) ids.push('mcps');
    if (this.commands.some(c => c.name === 'plugin' || c.name === 'plugins')) ids.push('plugins');
    if (this.commands.some(c => c.name === 'compact')) ids.push('compact');
    return [...ids, ...sharedControls];
  }
  private button(label: string, action: Item['action']): ControlButton {
    const data = '/pick ' + token();
    this.actions.set(data, action);
    if (this.actions.size > 500) this.actions.delete(this.actions.keys().next().value!);
    return { text: short(label) || 'Select', data };
  }
  private list(name: string, title: string, arg: string, items: Item[], tip = '') {
    const pages = Math.max(1, Math.ceil(items.length / pageSize));
    const page = Math.min(pages, Math.max(1, Number.parseInt(arg, 10) || 1));
    const entries = items.slice((page - 1) * pageSize, page * pageSize).map(i => this.button(i.label, i.action));
    const width = name === 'models' ? 2 : 1;
    const rows = Array.from({ length: Math.ceil(entries.length / width) }, (_, i) => entries.slice(width * i, width * (i + 1)));
    const nav = [];
    if (page > 1) nav.push({ text: 'Previous', data: '/' + name + ' ' + (page - 1) });
    if (page < pages) nav.push({ text: 'Next', data: '/' + name + ' ' + (page + 1) });
    return reply('<b>' + title + ' · page ' + page + '/' + pages + '</b>\n' +
      (items.length ? tip : 'No entries advertised by the agent.'), ...rows, nav, [{ text: 'Refresh', data: '/' + name + ' ' + page }]);
  }
  ask(params: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    const id = token();
    const once = params.options.find(o => o.kind === 'allow_once');
    const deny = params.options.find(o => o.kind === 'reject_once');
    const title = params.toolCall.title || '';
    // Never grant a persistent permission, or approve a truncated request.
    const canAccept = !!once && !!title.trim() && escapeHtml(title).length < 3000;
    return new Promise(resolve => {
      const cancel = () => finish();
      const finish = (accept?: boolean) => {
        if (!this.requests.delete(id)) return;
        signal.removeEventListener('abort', cancel);
        const option = accept === true && canAccept ? once : accept === false ? deny : undefined;
        resolve({ outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } });
      };
      this.requests.set(id, { title, finish, canAccept });
      if (signal.aborted) return cancel();
      signal.addEventListener('abort', cancel, { once: true });
      this.adapter.status('Waiting for permission', 'Open /permissions to review the pending action.');
    });
  }
  private permission(id: string): ControlResult {
    const p = this.requests.get(id);
    if (!p) return reply('This permission request expired.');
    const choose = (allow: boolean) => {
      if (this.requests.get(id) !== p) return reply('This permission request expired.');
      p.finish(allow);
      return reply(allow ? 'Allowed once.' : 'Declined.', [{ text: 'Permissions', data: '/permissions' }]);
    };
    return reply('<b>Request</b>\n<pre>' + escapeHtml(p.canAccept ? p.title : short(p.title, 400) || 'Unknown action') +
      '</pre>' + (p.canAccept ? '' : '\nThis action cannot be approved here.'),
      [...(p.canAccept ? [this.button('Allow once', () => choose(true))] : []), this.button('Deny', () => choose(false))]);
  }
  prepare(text: string) {
    if (!this.selected || text.startsWith('/')) return text;
    const name = this.selected;
    this.selected = undefined;
    if (!this.commands.some(c => c.name === name)) throw new Error('Skill changed. Refresh /skills and send your task again.');
    return invocation(name) + ' ' + text;
  }
  private choose(command: AvailableCommand): ControlResult {
    if (!this.commands.some(c => c.name === command.name)) return reply('This skill is no longer available. Refresh /skills.');
    this.selected = command.name;
    return reply('<b>' + escapeHtml(invocation(command.name)) + '</b>\n' + escapeHtml(short(command.description, 480)) +
      '\nSend your next message to use this skill once.', [{ text: 'Clear selection', data: '/unskill' }]);
  }
  private async run(name: string, args: string) {
    if (!this.commands.some(c => c.name === name)) return reply('Command unavailable. Refresh /commands.');
    await this.adapter.prompt(this.adapter.session, (invocation(name) + ' ' + args).trim());
    return reply('Submitted ' + escapeHtml(invocation(name)) + '.');
  }
  async control(input: string): Promise<ControlResult> {
    const match = /^\/([^\s@]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(input.trim());
    if (!match) return reply('Open /menu for controls.');
    const name = match[1], arg = match[2]?.trim() ?? '', a = this.adapter;
    if (name === 'pick') {
      const fn = this.actions.get(input);
      if (!fn) return reply('Button expired. Open the menu again.');
      this.actions.delete(input);
      return fn();
    }
    if (name === 'menu' || name === 'help') return {
      text: '<b>AethraLive · ' + escapeHtml(a.label) + '</b>\nSend a task here or choose a control.' +
        (this.selected ? '\nNext task uses ' + escapeHtml(invocation(this.selected)) + '. Use /unskill to clear.' : ''),
      buttons: controlButtons(this.features()),
    };
    if (name === 'status') return reply('<b>' + escapeHtml(a.label) + '</b> · ' + (a.busy() ? 'Running' : 'Idle') +
      '\n<code>' + escapeHtml(a.session) + '</code>\n' + escapeHtml(short(a.cwd, 250)) +
      (this.model ? '\nModel · ' + escapeHtml(this.model.currentValue) : '') +
      (this.selected ? '\nNext task · ' + escapeHtml(this.selected) + ' /unskill' : ''));
    if (name === 'permissions') {
      if (!this.requests.size) return reply('No pending permissions.');
      if (this.requests.size === 1) return this.permission([...this.requests.keys()][0]);
      return this.list(name, 'Permissions', arg, [...this.requests].map(([id, p]) => ({ label: p.title, action: () => this.permission(id) })));
    }
    if (name === 'confirm' && ['new', 'compact', 'stop'].includes(arg)) {
      return reply('Confirm /' + arg + ' for this session?', [this.button('Confirm', () => this.control('/' + arg)), { text: 'Cancel', data: '/menu' }]);
    }
    if (name === 'stop') {
      if (!a.busy()) return reply('No active run.');
      await a.stop();
      return reply('Stop requested.');
    }
    if (name === 'new' || (name === 'fork' && a.canFork)) {
      const id = await a.create(name === 'fork');
      return { ...reply(name === 'fork' ? 'Fork selected.' : 'New chat selected.'), session: id };
    }
    if (['sessions', 'continue', 'resume'].includes(name)) {
      const chats = await a.sessions();
      const select = (id: string) => ({ ...reply('Selected ' + escapeHtml(short(chats.find(s => s.id === id)!.name)) + '.'), session: id });
      if (name === 'continue' && arg) return chats.some(c => c.id === arg) ? select(arg) : reply('Session unavailable. Refresh /sessions.');
      return this.list('sessions', 'Sessions', arg, chats.map(s => ({ label: (s.id === a.session ? '✓ ' : '') + s.name, action: () => select(s.id) })), 'Choose a chat in this project.');
    }
    if (name === 'models' || name === 'model') {
      const select = async (value: string) => {
        const model = this.model;
        if (!model || !this.models.some(o => o.value === value)) return reply('Model unavailable. Refresh /models.');
        await a.setModel(model.id, value);
        return reply('Selected ' + escapeHtml(value) + '.');
      };
      if (name === 'model' && arg) return select(arg);
      return this.list('models', 'Models', arg, this.models.map(o => ({ label: (this.model?.currentValue === o.value ? '✓ ' : '') + o.name, action: () => select(o.value) })));
    }
    if (name === 'unskill') { this.selected = undefined; return reply('Skill selection cleared.'); }
    if (name === 'skill') {
      const skill = this.skills.find(c => c.name === arg || c.name === '$' + arg);
      return skill ? this.choose(skill) : reply('Skill unavailable. Refresh /skills.');
    }
    if (name === 'skills') {
      const skills = this.skills;
      return this.list(name, skills === this.commands ? 'Skills and slash commands' : 'Skills', arg,
        skills.map(c => ({ label: invocation(c.name), action: () => this.choose(c) })), 'Choose one for your next task.');
    }
    if (name === 'commands' || name === 'describe') {
      const items = this.commands.map(c => ({ label: invocation(c.name), action: () => {
        if (c.name.startsWith('$')) return this.choose(c);
        return reply('<b>' + escapeHtml(invocation(c.name)) + '</b>\n' + escapeHtml(short(c.description, 450)) +
          '\nUse <code>/run ' + escapeHtml(c.name) + ' ' + escapeHtml(short(c.input?.hint || '[arguments]', 160)) + '</code>.',
          [this.button('Run without arguments', () => this.run(c.name, ''))]);
      } }));
      if (name === 'describe') {
        const item = items.find(i => i.label === invocation(arg));
        return item ? item.action() : reply('Command unavailable. Refresh /commands.');
      }
      return this.list(name, 'Agent commands', arg, items, 'Tap a command for details. Use /menu for AethraLive controls.');
    }
    if (name === 'run') {
      const key = arg.split(/\s+/)[0];
      return this.run(key, arg.slice(key.length).trim());
    }
    if (name === 'mcps') return this.run('mcp', '');
    if (name === 'plugins') return this.run(this.commands.some(c => c.name === 'plugin') ? 'plugin' : 'plugins', '');
    return this.run(name, arg);
  }
}
