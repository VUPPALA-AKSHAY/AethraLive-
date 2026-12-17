// Presence carries known control IDs and validated slash names. Skill
// inventories and descriptions stay on the laptop until requested.
export const runtimeCatalog = {
  opencode: { label: 'OpenCode', protocol: 'native' },
  codex: { label: 'Codex', protocol: 'acp' },
  claude: { label: 'Claude Code', protocol: 'acp' },
  antigravity: { label: 'Antigravity', protocol: 'acp' },
  acp: { label: 'Custom ACP', protocol: 'acp' },
} as const;
export type RuntimeId = keyof typeof runtimeCatalog;
export const remoteAgents = Object.keys(runtimeCatalog) as RuntimeId[];
export const controls = {
  runtimes: 'Switch coding agent', sessions: 'Sessions', new: 'New chat',
  pause: 'Pause updates', continue: 'Continue updates',
  skills: 'Skills', commands: 'Commands', models: 'Models', agents: 'OpenCode agents',
  mcps: 'MCP servers', plugins: 'Plugins', permissions: 'Permissions', questions: 'Questions',
  status: 'Status', stop: 'Stop', compact: 'Compact', fork: 'Fork',
  diff: 'Changes', history: 'History', copy: 'Last reply',
  settings: 'Display settings', ghost: 'Ghost Mode', screen: 'Screen stream', live: 'Open Live',
} as const;
export type ControlId = keyof typeof controls;
export const sharedControls: ControlId[] = ['runtimes', 'settings', 'ghost', 'screen', 'live'];
export function isControl(value: unknown): value is ControlId {
  return typeof value === 'string' && Object.hasOwn(controls, value);
}
export function controlButtons(ids: readonly ControlId[]) {
  const buttons = (Object.keys(controls) as ControlId[]).filter(id => ids.includes(id)).map(id => ({
    text: controls[id],
    data: ['new', 'stop', 'compact'].includes(id) ? '/confirm ' + id : id === 'screen' ? '/screen status' : '/' + id,
  }));
  return Array.from({ length: Math.ceil(buttons.length / 2) }, (_, i) => buttons.slice(i * 2, i * 2 + 2));
}
// The shared desktop transports accept messages, not interactive TUI
// shortcuts. Keep their discovery separate from executable agent controls.
const desktopReference = {
  codex: 'model permissions ide config keymap vim setup-default-sandbox agents subagents apps plugins hooks clear rename archive delete compact copy diff exit experimental approve memories skills import feedback init logout mcp mention presets fast daybreak voice plan goal ps stop fork app side raw resume new quit review status usage debug-config statusline title theme pets tui export recap cd pwd worktree daemon warnings',
  claude: 'model permissions agents compact config context copy cost diff doctor effort exit export fast feedback fork goal hooks ide init insights login logout loop mcp memory plan plugin rename resume review rewind sandbox schedule skills stats status statusline stop tasks theme usage vim voice add-dir advisor artifacts autocompact branch btw clear code-review color debug desktop focus keybindings mobile notifications output-style pr-comments privacy-settings reload-plugins reload-skills remote-control restart security-review simplify tags terminal-setup upgrade',
  antigravity: 'model plan resume fork compact rewind diff btw agents permissions config add-dir agy-customizations antigravity-guide artifact boost browser changelog clear context copy credentials credits effort exit feedback goal grill-me hooks keybindings learn logout mcp migrate-agent-settings open plugin projects rename remote-control schedule skills statusline tasks swarm teamwork thinking title usage voice',
};
export type Desktop = keyof typeof desktopReference;
export const hostCommands = (host?: Desktop) => host ? desktopReference[host].split(' ') : [];
export const slashName = (s: unknown): s is string => typeof s === 'string' && /^[a-z0-9_]{1,32}$/.test(s);
const reserved = new Set('start help menu devices use app revoke search panel pair confirm pick runtime ui skill unskill run resume contiune conutine lookup describe'.split(' '));
// These names are built-in controls in OpenCode but fall through to the
// agent's advertised command handler in ACP. Keep relay actions reserved.
const acpPassthrough = new Set(['diff', 'copy', 'history', 'questions', 'agents']);
export const agentSlash = (s: unknown): s is string => slashName(s) && !reserved.has(s) && (!isControl(s) || acpPassthrough.has(s));
export type Discovery = { desktop?: Desktop; slash?: string[] };
export function commandMenu(ids: readonly ControlId[], dashboard = true, discovery: Discovery = {}) {
  const commands = [
    { command: 'menu', description: 'Open controls for this coding agent' },
    { command: 'search', description: 'Search controls, commands and chats' },
    { command: 'devices', description: 'Choose your laptop' },
    ...ids.map(command => ({ command, description: controls[command] })),
    ...(dashboard ? [{ command: 'app', description: 'Open dashboard' }] : []),
    { command: 'start', description: 'Check connection' },
    { command: 'help', description: 'Connection help' },
    { command: 'revoke', description: 'Disconnect all paired devices' },
  ];
  const seen = new Set(commands.map(c => c.command));
  const add = (command: string, description: string) => {
    if (!slashName(command) || seen.has(command) || commands.length >= 100) return;
    commands.push({ command, description });
    seen.add(command);
  };
  if (ids.includes('models')) add('model', 'Choose a model');
  if (ids.includes('skills')) add('unskill', 'Clear the selected skill');
  if (ids.includes('sessions')) add('resume', 'Resume updates or choose a chat');
  if (discovery.desktop === 'codex') add('pwd', 'Show the connected project folder');
  for (const name of discovery.slash ?? []) if (agentSlash(name)) add(name, 'Agent command');
  if (discovery.desktop) {
    const label = runtimeCatalog[discovery.desktop].label;
    for (const name of hostCommands(discovery.desktop)) add(name, label + ' · laptop shortcut guide');
  }
  return commands;
}

export type Presence = Discovery & { agent: string; session: string; features?: ControlId[]; controls?: boolean; heartbeatOnly?: boolean; epoch?: number; typing?: boolean; panel?: boolean };
export function validPresence(body: any): body is Presence {
  const singleFeed = body?.agent === 'jsonl' && Array.isArray(body.features) && body.features.length === 1 &&
    ['pause', 'continue'].includes(body.features[0]);
  return (remoteAgents.includes(body?.agent) || singleFeed) && typeof body.session === 'string' && !!body.session.trim() && body.session.length <= 200 &&
    (body.desktop === undefined || (body.desktop === body.agent && Object.hasOwn(desktopReference, body.desktop) && Array.isArray(body.features) && body.features.includes('commands'))) &&
    (body.slash === undefined || (!body.desktop && Array.isArray(body.features) && body.features.includes('commands') &&
      Array.isArray(body.slash) && body.slash.length <= 100 && body.slash.every(agentSlash) && new Set(body.slash).size === body.slash.length)) &&
    (body.controls === undefined || typeof body.controls === 'boolean') &&
    (body.panel === undefined || typeof body.panel === 'boolean') &&
    (body.heartbeatOnly === undefined || typeof body.heartbeatOnly === 'boolean') &&
    (body.epoch === undefined || Number.isSafeInteger(body.epoch)) &&
    (body.features === undefined || (body.controls === true && Array.isArray(body.features) &&
      body.features.every(isControl) && new Set(body.features).size === body.features.length));
}

// Telegram opens its native input only for this specific bot prompt.
// A cancelled search cannot consume a later task, even after a restart.
export const searchPrompt = 'Search AethraLive controls, commands and chats. Reply with a keyword or close the reply to cancel.';
export const searchMarkup = { force_reply: true, input_field_placeholder: 'Search commands or chats' };
export const openSearch = (text: string) => /^\/(?:search|menu search)$/i.test(text);
export function telegramInput(m: any, callback?: string, submitted?: string) {
  const text = String(callback ?? submitted ?? m.text ?? '').trim();
  if (text && callback === undefined && submitted === undefined && m.reply_to_message?.from?.is_bot === true &&
      m.reply_to_message.text === searchPrompt) return '/search ' + text.slice(0, 160);
  return text.replace(/^\/(\w+)@\w+(?=\s|$)/, '/$1');
}

export function disconnectedMenu(text: string, features: readonly string[], dashboard: boolean, discovery: Discovery) {
  const match = /^\/(menu|search|commands)?(?:\s+(.+))?$/i.exec(text);
  if (!match && !/^\/[\w-]+$/.test(text)) return;
  let list = commandMenu(features.filter(isControl), dashboard, discovery);
  if (match) {
    // The fallback fits on one screen of text. Page buttons from a live
    // menu should still reach it, while /search 2 is a real query.
    const page = match[1]?.toLowerCase() !== 'search' && /^\d+$/.test(match[2] ?? '');
    const query = page ? '' : (match[2] ?? '').replace(/^\//, '').toLowerCase();
    list = list.filter(c => (c.command + ' ' + c.description).toLowerCase().includes(query));
  } else {
    // Only incomplete shortcuts are suggestions. Leave exact commands and
    // unknown input to the normal "not queued" response.
    const prefix = text.slice(1).toLowerCase();
    list = list.filter(c => c.command.startsWith(prefix));
    if (!list.length || list.some(c => c.command === prefix)) return;
  }
  return 'Reconnecting · Last known commands\n' + (list.map(c => '/' + c.command).join('  ') || 'No matches.') +
    '\nCheck /devices or retry /menu when the laptop responds. No task was queued.';
}

export type TelegramButton = { text: string; data?: string; url?: string };
export function inlineKeyboard(value: unknown): TelegramButton[][] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 20) return null;
  const rows: TelegramButton[][] = [];
  for (const row of value) {
    if (!Array.isArray(row) || row.length < 1 || row.length > 4) return null;
    const buttons: TelegramButton[] = [];
    for (const button of row) {
      if (!button || typeof button !== "object" || Object.keys(button).some(key => !["text", "data", "url"].includes(key))) return null;
      const text = (button as any).text, data = (button as any).data, url = (button as any).url;
      if (typeof text !== "string" || !text.trim() || text.length > 80) return null;
      if (url !== undefined) {
        // URL buttons open a browser tab; https only, no credentials, sane length.
        if (data !== undefined || typeof url !== "string" || !/^https:\/\/[\w.-]+(:\d+)?(\/[\w\-./?%&=+~:#]*)?$/i.test(url) || url.length > 512) return null;
        buttons.push({ text, url });
      } else {
        if (typeof data !== "string" || new TextEncoder().encode(data).length < 1 || new TextEncoder().encode(data).length > 64) return null;
        buttons.push({ text, data });
      }
    }
    rows.push(buttons);
  }
  return rows;
}
export const replyMarkup = (buttons: TelegramButton[][] | undefined) => buttons ? { inline_keyboard: buttons.map(row => row.map(button => button.url !== undefined ? { text: button.text, url: button.url } : { text: button.text, callback_data: button.data })) } : undefined;
