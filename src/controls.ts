import type { OpenCode } from '@opencode/client';

export type ControlResult = { text: string; session?: string; buttons?: string[] };
type Client = Pick<ReturnType<typeof OpenCode.make>, 'session'> & Partial<ReturnType<typeof OpenCode.make>>;
const menu = [
  '/sessions — list chats; /continue ID — select a chat',
  '/new [title] — create and select a chat in this project',
  '/agents — available agents; /agent ID — select one',
  '/models — available models; /model provider/model [variant]',
  '/compact — compact context; /stop — interrupt the current run',
  '/diff — changed files and patches; /history — conversation text',
  '/copy — latest assistant text; /status — current session',
  '/permissions — pending requests; /approve ID or /deny ID',
  '/questions — pending forms; /answer FORM FIELD VALUE',
  '/submit FORM — submit collected answers; /cancel FORM',
  '/commands — discover registered commands; /run NAME [arguments]',
  '/ghost on|off|status — keep this laptop awake with the lid closed (Windows, reversible, auto-restores)',
];
const buttons = ['/sessions', '/new', '/agents', '/models', '/commands', '/diff', '/permissions', '/questions', '/status', '/stop', '/ghost status'];
/** Only documented session APIs. Never shell-evaluate Telegram input or edit harness configuration. */
export function openCodeControls(client: Client) {
  const answers = new Map<string, Record<string, string | number | boolean | string[]>>();
  return async (sessionID: string, input: string, signal: AbortSignal): Promise<ControlResult> => {
    const match = /^\/([^\s@]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(input.trim());
    if (!match) return { text: 'Use /menu to see available controls.' };
    const name = match[1].toLowerCase(), arg = (match[2] ?? '').trim();
    const options = { signal };
    const current = () => client.session.get({ sessionID }, options);
    if (name === 'menu' || name === 'help') return { text: menu.join('\n'), buttons };
    if (name === 'sessions' || name === 'continue' && !arg) {
      const rows: string[] = []; let cursor: string | undefined;
      do {
        const page = await client.session.list({ cursor, limit: 100 }, options);
        rows.push(...page.data.map(s => `${s.id === sessionID ? 'Selected: ' : ''}${s.title ?? 'Untitled'}\n/continue ${s.id}`));
        cursor = page.cursor.next ?? undefined;
      } while (cursor);
      return { text: rows.join('\n\n') || 'No sessions found.' };
    }
    if (name === 'continue') {
      const target = await client.session.get({ sessionID: arg }, options);
      return { text: `Selected ${target.title ?? target.id}\nSession: ${target.id}\nOpen this same session in OpenCode to see the shared conversation.`, session: target.id };
    }
    if (name === 'new') {
      const old = await current();
      const created = await client.session.create({ location: old.location, title: arg || undefined, agent: old.agent, model: old.model }, options);
      return { text: `New chat: ${created.title ?? 'Untitled'}\nSession: ${created.id}\nIt is saved in OpenCode. Send your next task here.`, session: created.id };
    }
    if (name === 'status' || name === 'debug') {
      const s = await current();
      return { text: `${s.title ?? 'Untitled'}\nSession: ${s.id}\nProject: ${s.location.directory}\nAgent: ${s.agent ?? 'default'}\nModel: ${s.model ? s.model.providerID + '/' + s.model.id : 'default'}\nState: ${(s.time.busy ?? 0) > (s.time.idle ?? 0) ? 'Running' : 'Idle'}\nThe watcher and laptop must remain online.` };
    }
    if (name === 'agents' || name === 'agent') {
      if (!client.agent) return { text: 'Agent selection is unavailable in this adapter.' };
      const list = (await client.agent.list({ location: (await current()).location }, options)).data.filter(a => !a.hidden && a.mode !== 'subagent');
      if (name === 'agents' || !arg) return { text: list.map(a => `${a.name}${a.description ? ' — ' + a.description : ''}\n/agent ${a.id}`).join('\n\n') || 'No selectable agents.' };
      if (!list.some(a => a.id === arg)) return { text: 'Choose an available ID from /agents.' };
      await client.session.switchAgent({ sessionID, agent: arg }, options);
      return { text: `Agent selected: ${arg}` };
    }
    if (name === 'models' || name === 'model') {
      if (!client.model) return { text: 'Model selection is unavailable in this adapter.' };
      const list = (await client.model.list({ location: (await current()).location }, options)).data.filter(m => m.enabled);
      if (name === 'models' || !arg) return { text: list.map(m => `${m.name}\n/model ${m.providerID}/${m.id}`).join('\n\n') || 'No enabled models.' };
      const [ref, variant] = arg.split(/\s+/), slash = ref.indexOf('/');
      const providerID = ref.slice(0, slash), id = ref.slice(slash + 1);
      if (slash < 1 || !list.some(m => m.id === id && m.providerID === providerID)) return { text: 'Choose an enabled model from /models.' };
      await client.session.switchModel({ sessionID, model: { id, providerID, ...(variant ? { variant } : {}) } }, options);
      return { text: `Model selected: ${ref}${variant ? ' ' + variant : ''}` };
    }
    if (name === 'stop') { await client.session.interrupt({ sessionID }, options); return { text: 'Run interrupted. Pairing and the watcher remain connected.' }; }
    if (name === 'compact') { await client.session.compact({ sessionID, delivery: 'queue' }, options); return { text: 'Context compaction queued in this session.' }; }
    if (name === 'diff') {
      const files = await client.session.diff({ sessionID }, options);
      return { text: files.map(f => `${f.file} (+${f.additions} -${f.deletions})${f.more ? ' [OpenCode reports additional changes]' : ''}\n${f.patch}`).join('\n\n') || 'No session diff.' };
    }
    if (name === 'history' || name === 'copy') {
      const messages = await client.session.context({ sessionID }, options);
      const texts = messages.flatMap(m => m.type === 'user' ? [{ role: 'You', text: m.text }] : m.type === 'assistant' ? [{ role: 'Agent', text: m.content.filter(c => c.type === 'text').map(c => c.text).join('\n') }] : []);
      return { text: (name === 'copy' ? texts.filter(m => m.role === 'Agent').at(-1)?.text : texts.map(m => `${m.role}:\n${m.text}`).join('\n\n')) || 'No conversation text in the current context.' };
    }
    if (['permissions', 'approve', 'deny'].includes(name)) {
      if (!client.permission) return { text: 'Permission controls are unavailable.' };
      const pending = await client.permission.list({ sessionID }, options);
      if (name === 'permissions') return { text: pending.map(p => `${p.action}\n${p.resources.join('\n')}\n${p.message ?? ''}\n/approve ${p.id}\n/deny ${p.id}`).join('\n\n') || 'No pending permissions.' };
      if (!pending.some(p => p.id === arg && p.sessionID === sessionID)) return { text: 'That request is no longer pending in this session. Use /permissions.' };
      await client.permission.reply({ sessionID, requestID: arg, decision: name === 'approve' ? 'once' : 'reject' }, options);
      return { text: name === 'approve' ? 'Approved this request once.' : 'Request denied.' };
    }
    if (['questions', 'answer', 'submit', 'cancel'].includes(name)) {
      const forms = await client.session.form.list({ sessionID }, options);
      if (name === 'questions') return { text: forms.map(f => `${f.title}\nForm: ${f.id}\n${f.fields.map(field => describeField(field)).join('\n')}\n/answer ${f.id} FIELD VALUE\n/submit ${f.id}\n/cancel ${f.id}`).join('\n\n') || 'No pending questions.' };
      const [id, field, ...rest] = arg.split(/\s+/), form = forms.find(f => f.id === id && f.sessionID === sessionID);
      if (!form) return { text: 'That form is no longer pending. Use /questions.' };
      const key = sessionID + ':' + id;
      if (name === 'cancel') { await client.session.form.cancel({ sessionID, formID: id }, options); answers.delete(key); return { text: 'Question cancelled.' }; }
      if (name === 'answer') {
        if (!field || !rest.length || !form.fields.some(f => f.key === field)) return { text: 'Use /answer FORM FIELD VALUE with a field shown in /questions.' };
        const raw = rest.join(' '); let value: string | number | boolean | string[] = raw;
        try { const parsed: unknown = JSON.parse(raw); if (typeof parsed === 'string' || typeof parsed === 'number' || typeof parsed === 'boolean' || Array.isArray(parsed) && parsed.every(x => typeof x === 'string')) value = parsed as typeof value; } catch { /* Plain text is a valid answer. */ }
        const collected = answers.get(key) ?? {}; collected[field] = value; answers.set(key, collected);
        return { text: `Answer saved for ${field}. Use /submit ${id} when ready. Answers are temporary until submitted.` };
      }
      const answer = answers.get(key);
      if (!answer) return { text: 'Add answers with /answer first.' };
      await client.session.form.reply({ sessionID, formID: id, answer }, options); answers.delete(key);
      return { text: 'Answers submitted to OpenCode.' };
    }
    if (!client.command) return { text: 'Command discovery is unavailable. Use /menu.' };
    const available = (await client.command.list({ location: (await current()).location }, options)).data;
    if (name === 'commands') return { text: menu.join('\n') + '\n\nRegistered in this project:\n' + (available.map(c => `/run ${c.name}${c.description ? ' — ' + c.description : ''}`).join('\n') || 'None.') + '\n\nTerminal-only UI commands are not automatically remote APIs. /clear, /cd and /connect are only executable if listed above as registered commands.' };
    const command = name === 'run' ? arg.split(/\s+/)[0] : name;
    const text = name === 'run' ? arg.slice(command.length).trim() : arg;
    if (!available.some(c => c.name === command)) return { text: `/${command} is not exposed as a registered command. Use /commands for available controls. Nothing was sent as a prompt.` };
    await client.session.command({ sessionID, name: command, text }, options);
    return { text: `/${command} submitted to this OpenCode session.` };
  };
}

function describeField(field: { key: string; [key: string]: unknown }): string {
  const options = Array.isArray(field.options) ? field.options.map((o: any) => typeof o === 'string' ? o : `${o.value ?? o.id ?? ''}: ${o.label ?? ''}`).join(', ') : '';
  return `${field.key}: ${field.label ?? field.title ?? field.type ?? ''}${field.description ? ' — ' + field.description : ''}${options ? '\nChoices: ' + options : ''}`;
}
