// Presence carries control IDs only. Skill inventories are fetched on demand.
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
export function commandMenu(ids: readonly ControlId[], dashboard = true) {
  return [
    { command: 'menu', description: 'Open controls for this coding agent' },
    { command: 'devices', description: 'Choose your laptop' },
    ...ids.map(command => ({ command, description: controls[command] })),
    ...(dashboard ? [{ command: 'app', description: 'Open dashboard' }] : []),
    { command: 'start', description: 'Check connection' },
    { command: 'revoke', description: 'Disconnect all paired devices' },
  ];
}

export type Presence = { agent: string; session: string; features?: ControlId[]; controls?: boolean; heartbeatOnly?: boolean; epoch?: number; typing?: boolean; panel?: boolean };
export function validPresence(body: any): body is Presence {
  const singleFeed = body?.agent === 'jsonl' && Array.isArray(body.features) && body.features.length === 1 &&
    ['pause', 'continue'].includes(body.features[0]);
  return (remoteAgents.includes(body?.agent) || singleFeed) && typeof body.session === 'string' && !!body.session.trim() && body.session.length <= 200 &&
    (body.controls === undefined || typeof body.controls === 'boolean') &&
    (body.panel === undefined || typeof body.panel === 'boolean') &&
    (body.heartbeatOnly === undefined || typeof body.heartbeatOnly === 'boolean') &&
    (body.epoch === undefined || Number.isSafeInteger(body.epoch)) &&
    (body.features === undefined || (body.controls === true && Array.isArray(body.features) &&
      body.features.every(isControl) && new Set(body.features).size === body.features.length));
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
