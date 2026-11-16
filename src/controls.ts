import type { OpenCode } from '@opencode/client';

export type ControlButton = { text: string; data: string };
export type ControlResult = { text: string; session?: string; buttons?: ControlButton[][] };
type Client = Pick<ReturnType<typeof OpenCode.make>, 'session'> & Partial<ReturnType<typeof OpenCode.make>>;
const PAGE_SIZE = 8;
const menuButtons: ControlButton[][] = [
  [{ text: 'Sessions', data: '/sessions' }, { text: 'Agents', data: '/agents' }],
  [{ text: 'Models', data: '/models' }, { text: 'Commands', data: '/commands' }],
  [{ text: 'New chat', data: '/confirm new' }, { text: 'Compact', data: '/confirm compact' }],
  [{ text: 'Diff', data: '/diff' }, { text: 'Permissions', data: '/permissions' }],
  [{ text: 'Questions', data: '/questions' }, { text: 'Status', data: '/status' }],
  [{ text: 'Ghost Mode', data: '/ghost' }, { text: 'Stop', data: '/confirm stop' }],
];

/** Uses documented OpenCode APIs only; Telegram input is never shell-evaluated. */
export function openCodeControls(client: Client) {
  const answers = new Map<string, Record<string, string | number | boolean | string[]>>();
  const actions = new Map<string, string>();
  let sequence = 0;
  const action = (command: string) => {
    const data = `/pick ${(++sequence).toString(36)}`;
    actions.set(data, command);
    if (actions.size > 1000) actions.delete(actions.keys().next().value!);
    return data;
  };
  const page = <T>(items: T[], requested: string) => {
    const count = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    const current = Math.min(count, Math.max(1, Number.parseInt(requested, 10) || 1));
    return { current, count, items: items.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE) };
  };
  const nav = (name: string, current: number, count: number): ControlButton[] => [
    ...(current > 1 ? [{ text: '◀ Previous', data: `/${name} ${current - 1}` }] : []),
    ...(current < count ? [{ text: 'Next ▶', data: `/${name} ${current + 1}` }] : []),
  ];
  const back = (): ControlButton[] => [{ text: '← Menu', data: '/menu' }];

  return async (sessionID: string, input: string, signal: AbortSignal): Promise<ControlResult> => {
    const match = /^\/([^\s@]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(input.trim());
    if (!match) return { text: 'Use /menu to see available controls.' };
    let name = match[1].toLowerCase(), arg = (match[2] ?? '').trim();
    if (name === 'pick') {
      const command = actions.get(`/pick ${arg}`);
      if (!command) return { text: 'This button expired. Open the menu again.', buttons: [back()] };
      const selected = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(command)!;
      name = selected[1].toLowerCase(); arg = (selected[2] ?? '').trim();
    }
    const options = { signal };
    const current = () => client.session.get({ sessionID }, options);
    if (name === 'menu' || name === 'help') return { text: 'AethraLive controls\nChoose what you want to manage:', buttons: menuButtons };
    if (name === 'confirm') {
      const confirmations: Record<string, { text: string; yes: string }> = {
        stop: { text: 'Interrupt the current agent run?', yes: '/stop' },
        new: { text: 'Create and switch to a new chat?', yes: '/new' },
        compact: { text: 'Compact the current chat context?', yes: '/compact' },
      };
      const confirmation = confirmations[arg];
      return confirmation ? { text: confirmation.text, buttons: [[{ text: '✅ Confirm', data: confirmation.yes }, { text: '❌ Cancel', data: '/menu' }]] } : { text: 'That confirmation expired.', buttons: [back()] };
    }

    if (name === 'sessions' || name === 'continue' && !arg) {
      const rows: Array<{ id: string; title: string }> = []; let cursor: string | undefined;
      do {
        const result = await client.session.list({ cursor, limit: 100 }, options);
        rows.push(...result.data.map(s => ({ id: s.id, title: s.title ?? 'Untitled' })));
        cursor = result.cursor.next ?? undefined;
      } while (cursor);
      const listed = page(rows, arg);
      return { text: rows.length ? `Sessions · page ${listed.current}/${listed.count}\nChoose a chat:` : 'No sessions found.', buttons: [
        ...listed.items.map(s => [{ text: `${s.id === sessionID ? '✓ ' : ''}${s.title}`.slice(0, 64), data: action(`/continue ${s.id}`) }]),
        nav('sessions', listed.current, listed.count), back(),
      ].filter(row => row.length) };
    }
    if (name === 'continue') {
      const target = await client.session.get({ sessionID: arg }, options);
      return { text: `Selected ${target.title ?? target.id}\nSession: ${target.id}\nOpen this same session in OpenCode to see the shared conversation.`, session: target.id, buttons: [back()] };
    }
    if (name === 'new') {
      const old = await current();
      const created = await client.session.create({ location: old.location, title: arg || undefined, agent: old.agent, model: old.model }, options);
      return { text: `New chat: ${created.title ?? 'Untitled'}\nSession: ${created.id}\nIt is saved in OpenCode. Send your next task here.`, session: created.id, buttons: [back()] };
    }
    if (name === 'status' || name === 'debug') {
      const s = await current();
      return { text: `${s.title ?? 'Untitled'}\nSession: ${s.id}\nProject: ${s.location.directory}\nAgent: ${s.agent ?? 'default'}\nModel: ${s.model ? s.model.providerID + '/' + s.model.id : 'default'}\nState: ${(s.time.busy ?? 0) > (s.time.idle ?? 0) ? 'Running' : 'Idle'}\nThe watcher and laptop must remain online.`, buttons: [back()] };
    }
    if (name === 'agents' || name === 'agent') {
      if (!client.agent) return { text: 'Agent selection is unavailable in this adapter.', buttons: [back()] };
      const list = (await client.agent.list({ location: (await current()).location }, options)).data.filter(a => !a.hidden && a.mode !== 'subagent');
      if (name === 'agents' || !arg) {
        const listed = page(list, name === 'agents' ? arg : '');
        return { text: list.length ? `Agents · page ${listed.current}/${listed.count}\nChoose an agent:` : 'No selectable agents.', buttons: [
          ...listed.items.map(a => [{ text: a.name.slice(0, 64), data: action(`/agent ${a.id}`) }]), nav('agents', listed.current, listed.count), back(),
        ].filter(row => row.length) };
      }
      if (!list.some(a => a.id === arg)) return { text: 'Choose an available agent from /agents.', buttons: [back()] };
      await client.session.switchAgent({ sessionID, agent: arg }, options);
      return { text: `Agent selected: ${arg}`, buttons: [back()] };
    }
    if (name === 'models' || name === 'model') {
      if (!client.model) return { text: 'Model selection is unavailable in this adapter.', buttons: [back()] };
      const list = (await client.model.list({ location: (await current()).location }, options)).data.filter(m => m.enabled);
      if (name === 'models' || !arg) {
        const listed = page(list, name === 'models' ? arg : '');
        return { text: list.length ? `Models · ${list.length} available · page ${listed.current}/${listed.count}\nChoose a model:` : 'No enabled models.', buttons: [
          ...listed.items.map(m => [{ text: m.name.slice(0, 64), data: action(`/model ${m.providerID}/${m.id}`) }]), nav('models', listed.current, listed.count), back(),
        ].filter(row => row.length) };
      }
      const [ref, variant] = arg.split(/\s+/), slash = ref.indexOf('/');
      const providerID = ref.slice(0, slash), id = ref.slice(slash + 1);
      if (slash < 1 || !list.some(m => m.id === id && m.providerID === providerID)) return { text: 'Choose an enabled model from /models.', buttons: [back()] };
      await client.session.switchModel({ sessionID, model: { id, providerID, ...(variant ? { variant } : {}) } }, options);
      return { text: `Model selected: ${ref}${variant ? ' ' + variant : ''}`, buttons: [back()] };
    }
    if (name === 'stop') { await client.session.interrupt({ sessionID }, options); return { text: 'Run interrupted. Pairing and the watcher remain connected.', buttons: [back()] }; }
    if (name === 'compact') { await client.session.compact({ sessionID, delivery: 'queue' }, options); return { text: 'Context compaction queued in this session.', buttons: [back()] }; }
    if (name === 'diff') {
      const files = await client.session.diff({ sessionID }, options);
      return { text: files.map(f => `${f.file} (+${f.additions} -${f.deletions})${f.more ? ' [OpenCode reports additional changes]' : ''}\n${f.patch}`).join('\n\n') || 'No session diff.', buttons: [back()] };
    }
    if (name === 'history' || name === 'copy') {
      const messages = await client.session.context({ sessionID }, options);
      const texts = messages.flatMap(m => m.type === 'user' ? [{ role: 'You', text: m.text }] : m.type === 'assistant' ? [{ role: 'Agent', text: m.content.filter(c => c.type === 'text').map(c => c.text).join('\n') }] : []);
      return { text: (name === 'copy' ? texts.filter(m => m.role === 'Agent').at(-1)?.text : texts.map(m => `${m.role}:\n${m.text}`).join('\n\n')) || 'No conversation text in the current context.', buttons: [back()] };
    }
    if (['permissions', 'approve', 'deny'].includes(name)) {
      if (!client.permission) return { text: 'Permission controls are unavailable.', buttons: [back()] };
      const pending = await client.permission.list({ sessionID }, options);
      if (name === 'permissions') return pending.length ? { text: pending.map((p, i) => `${i + 1}. ${p.action}\n${p.resources.join('\n')}\n${p.message ?? ''}`).join('\n\n'), buttons: [
        ...pending.map((p, i) => [{ text: `✅ Approve ${i + 1}`, data: action(`/approve ${p.id}`) }, { text: `❌ Deny ${i + 1}`, data: action(`/deny ${p.id}`) }]), back(),
      ] } : { text: 'No pending permissions.', buttons: [back()] };
      if (!pending.some(p => p.id === arg && p.sessionID === sessionID)) return { text: 'That request is no longer pending in this session. Use /permissions.', buttons: [back()] };
      await client.permission.reply({ sessionID, requestID: arg, decision: name === 'approve' ? 'once' : 'reject' }, options);
      return { text: name === 'approve' ? 'Approved this request once.' : 'Request denied.', buttons: [back()] };
    }
    if (['questions', 'answer', 'submit', 'cancel'].includes(name)) {
      const forms = await client.session.form.list({ sessionID }, options);
      if (name === 'questions') return forms.length ? { text: forms.map((f, i) => `${i + 1}. ${f.title}\n${f.fields.map(field => describeField(field)).join('\n')}\nType: /answer ${f.id} FIELD VALUE`).join('\n\n'), buttons: [
        ...forms.flatMap(form => form.fields.flatMap(field => 'options' in field && Array.isArray(field.options) ? field.options.slice(0, 12).map((option: any) => {
          const value = typeof option === 'string' ? option : option.value ?? option.id ?? option.label;
          const label = typeof option === 'string' ? option : option.label ?? String(value);
          return [{ text: `${field.key}: ${label}`.slice(0, 64), data: action(`/answer ${form.id} ${field.key} ${JSON.stringify(value)}`) }];
        }) : [])),
        ...forms.map((f, i) => [{ text: `✅ Submit ${i + 1}`, data: action(`/submit ${f.id}`) }, { text: `❌ Cancel ${i + 1}`, data: action(`/cancel ${f.id}`) }]), back(),
      ] } : { text: 'No pending questions.', buttons: [back()] };
      const [id, field, ...rest] = arg.split(/\s+/), form = forms.find(f => f.id === id && f.sessionID === sessionID);
      if (!form) return { text: 'That form is no longer pending. Use /questions.', buttons: [back()] };
      const key = sessionID + ':' + id;
      if (name === 'cancel') { await client.session.form.cancel({ sessionID, formID: id }, options); answers.delete(key); return { text: 'Question cancelled.', buttons: [back()] }; }
      if (name === 'answer') {
        if (!field || !rest.length || !form.fields.some(f => f.key === field)) return { text: 'Use /answer FORM FIELD VALUE with a field shown in /questions.', buttons: [back()] };
        const raw = rest.join(' '); let value: string | number | boolean | string[] = raw;
        try { const parsed: unknown = JSON.parse(raw); if (typeof parsed === 'string' || typeof parsed === 'number' || typeof parsed === 'boolean' || Array.isArray(parsed) && parsed.every(x => typeof x === 'string')) value = parsed as typeof value; } catch { /* Plain text is valid. */ }
        const collected = answers.get(key) ?? {}; collected[field] = value; answers.set(key, collected);
        return { text: `Answer saved for ${field}.`, buttons: [[{ text: '✅ Submit answers', data: action(`/submit ${id}`) }, { text: '❌ Cancel', data: action(`/cancel ${id}`) }], back()] };
      }
      const answer = answers.get(key);
      if (!answer) return { text: 'Add answers with /answer first.', buttons: [back()] };
      await client.session.form.reply({ sessionID, formID: id, answer }, options); answers.delete(key);
      return { text: 'Answers submitted to OpenCode.', buttons: [back()] };
    }
    if (!client.command) return { text: 'Command discovery is unavailable. Use /menu.', buttons: [back()] };
    const available = (await client.command.list({ location: (await current()).location }, options)).data;
    if (name === 'commands') {
      const listed = page(available, arg);
      return { text: available.length ? `Project commands · page ${listed.current}/${listed.count}\nChoose a command:` : 'No registered project commands.', buttons: [
        ...listed.items.map(c => [{ text: c.name.slice(0, 64), data: action(`/run ${c.name}`) }]), nav('commands', listed.current, listed.count), back(),
      ].filter(row => row.length) };
    }
    const command = name === 'run' ? arg.split(/\s+/)[0] : name;
    const text = name === 'run' ? arg.slice(command.length).trim() : arg;
    if (!available.some(c => c.name === command)) return { text: `/${command} is not exposed as a registered command. Use /commands for available controls. Nothing was sent as a prompt.`, buttons: [back()] };
    await client.session.command({ sessionID, name: command, text }, options);
    return { text: `/${command} submitted to this OpenCode session.`, buttons: [back()] };
  };
}

function describeField(field: { key: string; [key: string]: unknown }): string {
  const options = Array.isArray(field.options) ? field.options.map((o: any) => typeof o === 'string' ? o : `${o.value ?? o.id ?? ''}: ${o.label ?? ''}`).join(', ') : '';
  return `${field.key}: ${field.label ?? field.title ?? field.type ?? ''}${field.description ? ' — ' + field.description : ''}${options ? '\nChoices: ' + options : ''}`;
}
