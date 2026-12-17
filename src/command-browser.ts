import { randomUUID } from 'node:crypto';
import type { AgentAdapter } from './adapter.js';
import type { Activity } from './activity.js';
import { agentSlash, controls, hostCommands, type Discovery } from './catalog.js';
import type { ControlResult } from './controls.js';
import { htmlEscape } from './telegram-format.js';
import { controlCommand, type View } from './telegram-ui.js';

export function discovery(adapter: AgentAdapter): Discovery {
  if (adapter.desktop) return { desktop: adapter.desktop };
  const commands = adapter.availableCommands?.();
  if (!commands) return {};
  // Never put skill inventories, descriptions, arguments or prompts in presence.
  const names = commands.filter(c => !c.skill).map(c => c.name).filter(agentSlash);
  return { slash: [...new Set(names)].slice(0, 100) };
}

type Entry = { label: string; data: string; keywords?: string };
const clean = (s: string) => s.replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 70);
const footer = [{ text: 'Search again', data: '/menu search' }, { text: 'All controls', data: '/menu' }];

/** Search stays on the watcher. Opaque callbacks keep queries, long command
 * names and session titles out of Telegram's 64-byte callback field. */
export class CommandBrowser {
  private pages = new Map<string, () => ControlResult | string>();
  private replies: string[] = [];
  observe(activity: Activity) {
    if (activity.kind === 'text' && activity.text && activity.phase === 'end') {
      this.replies.push(activity.text.slice(0, 3400));
      if (this.replies.length > 10) this.replies.shift();
    }
  }
  private bind(text: string, action: () => ControlResult | string) {
    const data = '/lookup ' + randomUUID();
    this.pages.set(data, action);
    if (this.pages.size > 200) this.pages.delete(this.pages.keys().next().value!);
    return { text: clean(text) || 'Select', data };
  }
  private results(title: string, items: Entry[], current = 1): ControlResult {
    const pages = Math.max(1, Math.ceil(items.length / 8));
    const page = Math.min(pages, Math.max(1, current));
    const buttons = items.slice((page - 1) * 8, page * 8).map(i => [this.bind(i.label, () => i.data)]);
    const nav = [];
    if (page > 1) nav.push(this.bind('Previous', () => this.results(title, items, page - 1)));
    if (page < pages) nav.push(this.bind('Next', () => this.results(title, items, page + 1)));
    if (nav.length) buttons.push(nav);
    buttons.push(footer);
    return { text: '<b>' + htmlEscape(title) + '</b>\n' + (items.length ? items.length + ' found · Page ' + page + '/' + pages
      : 'No matches. Try another command or chat title.'), buttons };
  }
  async resolve(input: string, adapter: AgentAdapter, view: View, signal: AbortSignal): Promise<string | ControlResult> {
    if (input.startsWith('/lookup ')) {
      const action = this.pages.get(input);
      if (!action) return { text: 'These results expired. Search again.', buttons: [footer] };
      const result = action();
      if (typeof result !== 'string') return result;
      input = result;
    }
    if (input === '/') return '/menu';
    if (input === '/menu search' || input === '/search') {
      // Compatibility with relays that predate Telegram's search prompt.
      return { text: 'Send /search followed by a command or chat title. Try /search model.', buttons: [[footer[1]]] };
    }
    const names = hostCommands(adapter.desktop);
    const typed = /^\/([^\s]+)(?:\s|$)/.exec(input)?.[1] ?? '';
    if (adapter.desktop && (input === '/history' || input === '/copy')) {
      const copy = input === '/copy';
      const lines = copy ? this.replies.slice(-1) : this.replies.slice(-6).map(s => s.slice(0, 500));
      let body = lines.join('\n\n');
      while (htmlEscape(body).length > 3800) body = body.slice(0, -200);
      return { text: '<b>' + (copy ? 'Last reply' : 'Recent replies') + '</b>\n' +
        (htmlEscape(body) || 'No visible replies since attaching to this chat.'), buttons: [footer] };
    }
    if (adapter.desktop === 'codex' && /^\/skills(?: \d+)?$/.test(input)) {
      const items = (adapter.availableCommands?.() ?? []).map(c => ({ label: c.name, data: '/skill ' + c.name }));
      return this.results('Local Codex skills', items, Number(input.split(' ')[1]) || 1);
    }
    if (adapter.desktop === 'codex' && input === '/pwd') return { text: '<code>' + htmlEscape(process.cwd()) + '</code>', buttons: [footer] };
    if (input === '/resume' && view.ordered.includes('sessions') && !view.ordered.includes('continue')) return '/sessions';
    if (input === '/resume' && adapter.desktop && !view.ordered.includes('continue')) return '/status';
    if (input === '/continue' && view.ordered.includes('pause') && (adapter.desktop || !adapter.control)) {
      return view.ordered.includes('status') ? '/status' : '/menu';
    }
    const sharedList = adapter.desktop && /^\/commands(?: (\d+))?$/.exec(input);
    const search = /^\/(?:search|menu)\s+([\s\S]+)$/i.exec(input);
    if (/^\/menu(?: \d+)?$/.test(input)) return input;
    if (input === '/model' && view.ordered.includes('models')) return '/models';
    if (input === '/mcp' && view.ordered.includes('mcps')) return '/mcps';
    if (input === '/plugin' && view.ordered.includes('plugins')) return '/plugins';
    const catalog = adapter.desktop && !search ? [] : adapter.availableCommands?.() ?? [];
    const known = view.ordered.some(id => id === typed) || catalog.some(c => c.name === typed) ||
      ['runtime', 'runtimes', 'panel', 'ui', 'ghost', 'live', 'screen', 'pick', 'confirm', 'run', 'unskill', 'skill',
        'settings', 'continue', 'resume', 'contiune', 'conutine', 'pause', 'sessions', 'status', 'commands'].includes(typed);
    const host = typed === 'models' ? 'model' : typed === 'mcps' ? 'mcp' : typed;
    if (!known && names.includes(host)) {
      const model = adapter.details?.().model;
      const hint = host === 'model' ? (model ? '\nLast observed model · ' + htmlEscape(model) : '\nNo model has been reported by this chat yet.') : '';
      return { text: '<b>/' + htmlEscape(host) + ' · ' + htmlEscape(adapter.label) + '</b>' + hint +
        '\nUse this shortcut in the laptop window if your version supports it. Shared chat accepts messages only. No command was sent.',
        buttons: [[{ text: 'Commands', data: '/commands' }, { text: 'Menu', data: '/menu' }]] };
    }
    // A partial slash command is discovery only. Never execute a closest match.
    const partial = !known && /^\/[\w-]+$/.test(input) && (adapter.desktop || adapter.availableCommands);
    if (!sharedList && !search && !partial) return input;
    const query = clean(search?.[1] ?? (partial ? typed : '')).replace(/^\//, '').toLowerCase();
    const entries: Entry[] = view.ordered.map(id => ({
      label: '/' + id + ' · ' + controls[id], data: controlCommand(id),
      keywords: id === 'sessions' ? 'chat resume' : id === 'models' ? 'model' : id === 'mcps' ? 'mcp' : '',
    }));
    for (const c of catalog) {
      const name = c.name.startsWith('$') ? c.name : '/' + c.name;
      entries.push({ label: name + (c.skill ? ' · Skill' : ' · Agent command'), keywords: c.description,
        data: c.skill ? '/skill ' + c.name : '/describe ' + c.name });
    }
    for (const name of names) {
      if (name === 'pwd' && adapter.desktop === 'codex') {
        entries.push({ label: '/pwd · Project folder', data: '/pwd' });
      } else if (!view.ordered.some(id => id === name) && name !== 'app' && name !== 'resume') {
        entries.push({ label: '/' + name + ' · Laptop', data: '/' + name });
      }
    }
    if (query && !partial && view.ordered.includes('sessions')) {
      const chats = await adapter.sessions(signal).catch(() => []);
      for (const chat of chats) if (!chat.parent && !/[\r\n]/.test(chat.id)) {
        entries.push({ label: 'Chat · ' + chat.name, data: '/continue ' + chat.id, keywords: chat.id });
      }
    }
    const matches = entries.filter(i => (i.label + ' ' + (i.keywords ?? '')).toLowerCase().includes(query));
    if (query) matches.sort((a, b) => Number(b.label.toLowerCase().startsWith('/' + query)) - Number(a.label.toLowerCase().startsWith('/' + query)));
    return this.results(query ? 'Search · ' + query : adapter.label + ' commands', matches, sharedList ? Number(sharedList[1]) || 1 : 1);
  }
}
