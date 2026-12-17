import { controls, isControl, replyMarkup, type ControlId, type TelegramButton } from './catalog.js';
import { htmlEscape, toolRole } from './telegram-format.js';
import type { Activity } from './activity.js';

export type AgentDetails = {
  model?: string; chatName?: string; selectedSkill?: string; commands?: number; skills?: number; pending?: number;
};
type Phase = 'Ready' | 'Working' | 'Review permission' | 'Question' | 'Completed' | 'Stopped' | 'Failed' | 'Reconnecting';
type Context = {
  label: string; project?: string; features: ControlId[]; readOnly: boolean; paused: boolean;
  connectionHint?: string; busy?: boolean; mode?: 'copy' | 'new' | 'shared'; details?: AgentDetails;
  columns: number; cards: boolean;
};
const shortcuts = ['sessions', 'skills', 'commands', 'models', 'permissions', 'questions', 'stop', 'pause',
  'continue', 'status', 'diff', 'history', 'runtimes', 'agents', 'plugins', 'mcps', 'copy'] as const;
type Shortcut = typeof shortcuts[number];
export type Panel = { token: string; actions: Shortcut[]; columns: 1 | 2; cards: boolean };
export const panelKey = 'agent-panel-v1';
const allowed = (id: unknown): id is Shortcut => isControl(id) && shortcuts.some(s => s === id);
const buttonLabel = (id: ControlId) => id === 'permissions' ? 'Review access'
  : id === 'questions' ? 'View questions' : id === 'diff' ? 'Review changes' : controls[id];
const command = (id: ControlId) => ['stop', 'new', 'compact'].includes(id) ? '/confirm ' + id
  : id === 'screen' ? '/screen status' : '/' + id;
export { command as controlCommand };
const rows = (items: TelegramButton[], columns: number) =>
  Array.from({ length: Math.ceil(items.length / columns) }, (_, i) => items.slice(i * columns, (i + 1) * columns));

// The wire format carries known shortcuts, never executable commands, URLs or arbitrary markup.
export function validPanel(value: any): value is Panel {
  return !!value && typeof value === 'object' && Object.keys(value).every(k => ['token', 'actions', 'columns', 'cards'].includes(k))
    && typeof value.token === 'string' && /^[a-f0-9]{24}$/.test(value.token)
    && [1, 2].includes(value.columns) && typeof value.cards === 'boolean'
    && Array.isArray(value.actions) && value.actions.length <= 4 && value.actions.every(allowed)
    && new Set(value.actions).size === value.actions.length;
}
export function panelMarkup(panel: Panel) {
  const data = (id: string) => '/panel ' + panel.token + ' ' + id;
  const buttons = rows(panel.actions.map(id => ({ text: buttonLabel(id), data: data(id) })), panel.columns);
  buttons.push([{ text: 'All controls', data: data('menu') }]);
  return replyMarkup(buttons);
}
export function panelText(text: string, cards: boolean) {
  const [title, ...body] = text.split('\n').map(htmlEscape);
  return [cards ? '<b>' + title + '</b>' : title, ...body].join('\n');
}
const short = (value: string) => Array.from(value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim()).slice(0, 72).join('');

/** Tracks only semantic changes, never a prompt, raw tool input or a running transcript. */
export class AgentView {
  private phase: Phase = 'Ready';
  private tools = new Map<string, string>();
  private question?: string;
  private edited = false;
  private thinking = false;
  private turn = 0;

  observe(a: Activity) {
    if (a.root === false) return;
    this.thinking = a.kind === 'status' && a.state === 'Thinking';
    if (a.kind === 'status') {
      if (a.state === 'Running' || a.state === 'Retrying' || this.thinking) {
        if (!['Working', 'Review permission', 'Question'].includes(this.phase)) {
          this.edited = false;
          this.turn++;
        }
        this.phase = 'Working';
      } else if (a.state === 'Waiting for permission') this.phase = 'Review permission';
      else {
        this.phase = a.state === 'Offline' ? 'Reconnecting' : a.state === 'Completed' ? 'Completed'
          : a.state === 'Failed' ? 'Failed' : a.state === 'Stopped' ? 'Stopped' : 'Ready';
        this.tools.clear();
        this.question = undefined;
      }
    } else if (a.kind === 'tool') {
      const role = this.tools.get(a.id) ?? toolRole(a.title ?? '');
      if (role === 'Editing files') this.edited = true;
      if (['Completed', 'Failed', 'Cancelled'].includes(a.state ?? '')) {
        this.tools.delete(a.id);
        if (a.id === this.question) this.question = undefined;
        if (['Completed', 'Failed', 'Stopped'].includes(this.phase)) return;
      } else {
        if (this.tools.size >= 64) this.tools.delete(this.tools.keys().next().value!);
        this.tools.set(a.id, role);
        if (role === 'Question') this.question = a.id;
      }
      if (this.phase !== 'Review permission') this.phase = this.question ? 'Question' : 'Working';
    }
  }

  render(ctx: Context) {
    const available = new Set(ctx.readOnly ? ctx.features.filter(id => ['sessions', 'pause', 'continue'].includes(id)) : ctx.features);
    const info = ctx.details ?? {};
    const waiting = info.pending === undefined ? this.phase === 'Review permission' : info.pending > 0;
    const phase = ctx.paused ? 'Paused' : ctx.connectionHint ? 'Reconnecting' : ctx.readOnly ? 'Read only' : waiting ? 'Review permission'
      : this.question && available.has('questions') ? 'Question'
      : this.phase === 'Review permission' || this.phase === 'Question' ? (ctx.busy ? 'Working' : 'Ready') : this.phase;
    const tools = [...this.tools.values()];
    const state = phase === 'Working' && tools.length ? tools.length === 1 ? tools[0] : tools.length + ' tools running'
      : phase === 'Working' && this.thinking ? 'Thinking' : phase;
    const priority: Shortcut[] = [];
    let hint: string;
    if (ctx.paused) {
      priority.push('continue', 'sessions');
      hint = available.has('sessions') ? 'Updates muted. Continue to follow the latest project chat.' : 'Updates muted. Continue to resume this feed.';
    } else if (ctx.readOnly) {
      priority.push('pause', 'sessions');
      hint = 'Watching activity only. Send tasks from the laptop.';
    } else if (phase === 'Review permission' || phase === 'Question') {
      priority.push(phase === 'Review permission' ? 'permissions' : 'questions', 'stop', 'status', 'pause');
      hint = phase === 'Question' ? 'Open the question to answer.' : 'Review the request before allowing anything.';
    } else if (phase === 'Working') {
      priority.push('stop', this.edited ? 'diff' : 'status', 'pause', 'status');
      hint = 'Pause mutes updates while work continues.';
    } else if (phase === 'Reconnecting') {
      priority.push('status', 'sessions', 'pause');
      hint = 'Wait for the agent to reconnect.';
    } else {
      if (phase === 'Failed' || phase === 'Stopped') priority.push('status', 'sessions');
      if (this.edited || phase === 'Completed') priority.push('diff', 'copy');
      priority.push('skills', 'models', 'sessions', 'pause', 'commands', 'agents', 'runtimes', 'status');
      hint = phase === 'Failed' ? 'Check the last result before sending another task.'
        : phase === 'Ready' ? 'Ready for your task.' : 'Send a follow-up or choose a control.';
    }
    const actions = [...new Set(priority)].filter(id => available.has(id)).slice(0, 4);
    const mode = ctx.connectionHint ? '' : ctx.mode === 'copy' ? 'Telegram is using a copy of the chat. Your laptop chat stays separate.'
      : ctx.mode === 'new' ? 'Telegram is using a new chat in this project without earlier messages.'
      : ctx.mode === 'shared' ? 'Shared chat' + (!ctx.paused && info.chatName ? ' · ' + short(info.chatName) : '') : '';
    const line = [ctx.project && short(ctx.project), !ctx.paused && info.model && short(info.model),
      !ctx.paused && info.skills ? info.skills + (info.skills === 1 ? ' skill' : ' skills') : '',
      !ctx.paused && info.commands ? info.commands + (info.commands === 1 ? ' command' : ' commands') : ''].filter(Boolean).join(' · ');
    const text = [short(ctx.label) + ' · ' + state, line, mode, ctx.connectionHint ?? hint,
      !ctx.paused && info.selectedSkill ? 'Next task · ' + short(info.selectedSkill) + '  /unskill' : ''].filter(Boolean).join('\n');
    const columns = ctx.columns === 1 ? 1 as const : 2 as const;
    const ordered = [...new Set<ControlId>([...actions, ...available])];
    const visible = ctx.paused ? actions : ordered;
    const signature = JSON.stringify([text, visible, columns, ctx.cards, ctx.paused ? 0 : this.turn]);
    return { text, actions, columns, cards: ctx.cards, signature, ordered };
  }
}
export type View = ReturnType<AgentView['render']>;
export function menuPage(view: View, requested: number) {
  const count = Math.max(1, Math.ceil(view.ordered.length / 10));
  const page = Math.max(1, Math.min(requested || 1, count));
  const items = view.ordered.slice((page - 1) * 10, page * 10);
  const buttons = [[{ text: 'Search commands and chats', data: '/menu search' }],
    ...rows(items.map(id => ({ text: buttonLabel(id), data: command(id) })), view.columns)];
  if (count > 1) buttons.push([...(page > 1 ? [{ text: 'Previous', data: '/menu ' + (page - 1) }] : []),
    ...(page < count ? [{ text: 'More controls', data: '/menu ' + (page + 1) }] : [])]);
  return { text: panelText(view.text, view.cards) + (count > 1 ? '\nControls ' + page + ' of ' + count : ''), buttons };
}
export function panelCommand(input: string, token: string, view: View) {
  const match = /^\/panel ([a-f0-9]{24}) (\w+)$/.exec(input);
  if (!match || match[1] !== token) return;
  if (match[2] === 'menu') return '/menu';
  return allowed(match[2]) && view.actions.includes(match[2]) ? command(match[2]) : undefined;
}
