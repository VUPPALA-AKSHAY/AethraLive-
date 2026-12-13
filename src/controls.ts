import type { OpenCode } from '@opencode/client';
import { randomBytes } from 'node:crypto';
import { controlButtons, sharedControls, type ControlId } from './catalog.js';

export type ControlButton = { text: string; data: string };
export type ControlResult = { text: string; session?: string; buttons?: ControlButton[][] };
type Client = Pick<ReturnType<typeof OpenCode.make>, 'session'> & Partial<ReturnType<typeof OpenCode.make>>;
const PAGE_SIZE = 8;
export function openCodeFeatures(client: Client): ControlId[] {
  const ids: ControlId[] = ['sessions', 'new', 'fork', 'commands', 'status', 'stop', 'compact', 'diff', 'history', 'copy'];
  if (client.agent) ids.push('agents');
  if (client.model) ids.push('models');
  if (client.skill) ids.push('skills');
  if (client.plugin) ids.push('plugins');
  if (client.mcp) ids.push('mcps');
  if (client.permission) ids.push('permissions');
  if (client.session.form) ids.push('questions');
  return [...ids, ...sharedControls];
}

/** Uses documented OpenCode APIs only; Telegram input is never shell-evaluated. */
export function openCodeControls(client: Client, allowed: (directory?: string) => boolean = () => true) {
  const checkProject = (directory?: string) => {
    if (!allowed(directory)) throw new Error('Chat unavailable in the connected project. Choose a chat in /sessions.');
  };
  const answers = new Map<string, Record<string, string | number | boolean | string[]>>();
  const actions = new Map<string, string>();
  const actionPrefix = randomBytes(6).toString('hex');
  let sequence = 0;
  const action = (command: string) => {
    const data = `/pick ${actionPrefix}${(++sequence).toString(36)}`;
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
  const back = (): ControlButton[] => [{ text: '🎛 Menu', data: '/menu' }];
  const esc = (value: unknown) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();
  const clip = (value: string, max: number) => value.length > max ? value.slice(0, max - 1) + '…' : value;
  /** One Telegram card: bold header, quoted body, muted footer. All values must be escaped by the caller. */
  const card = (icon: string, title: string, body: string, footer?: string) => {
    const head = `<b>${icon}  ${title}</b>\n<blockquote>`;
    const tail = `</blockquote>` + (footer ? `\n<i>${footer}</i>` : '');
    const room = 4400 - head.length - tail.length;
    let safe = body;
    if (safe.length > room) {
      safe = body.slice(0, Math.max(0, room - 1));
      const amp = safe.lastIndexOf('&');
      if (amp >= 0 && !safe.slice(amp).includes(';')) safe = safe.slice(0, amp);
      safe += '…';
    }
    return head + safe + tail;
  };
  const refresh = (command: string): ControlButton[][] => [[{ text: '🔄 Refresh', data: command }], back()];

  return async (sessionID: string, input: string, signal: AbortSignal): Promise<ControlResult> => {
    const match = /^\/([^\s@]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(input.trim());
    if (!match) return { text: card('🎛', 'AETHRALIVE', 'Use /menu to see the available controls.', 'Tap a button below ↓'), buttons: [back()] };
    let name = match[1].toLowerCase(), arg = (match[2] ?? '').trim();
    if (name === 'pick') {
      const command = actions.get(`/pick ${arg}`);
      if (!command) return { text: card('⌛', 'BUTTON EXPIRED', 'This control belongs to an older menu.', 'Open the menu again to continue'), buttons: [back()] };
      const selected = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(command)!;
      name = selected[1].toLowerCase(); arg = (selected[2] ?? '').trim();
    }
    const options = { signal };
    const current = () => client.session.get({ sessionID }, options);
    if (name === 'plugins') {
      if (!client.plugin) return { text: 'Plugins are unavailable in this OpenCode service.', buttons: [back()] };
      const plugins = (await client.plugin.list({ location: (await current()).location }, options)).data;
      const listed = page(plugins, arg);
      return { text: `<b>Plugins · page ${listed.current}/${listed.count}</b>\n${listed.items.map(p => esc(p.id)).join('\n') || 'No plugins installed.'}\nManage installation and authorization in OpenCode.`, buttons: [nav('plugins', listed.current, listed.count), back()].filter(row => row.length) };
    }
    if (name === 'skills' || name === 'skill') {
      if (!client.skill) return { text: 'Skills are unavailable in this OpenCode service.', buttons: [back()] };
      const skills = (await client.skill.list({ location: (await current()).location }, options)).data;
      if (name === 'skill') {
        if (!skills.some(s => s.id === arg)) return { text: 'Skill unavailable. Refresh /skills.', buttons: [back()] };
        await client.session.skill({ sessionID, id: arg }, options);
        return { text: `Skill loaded: ${esc(arg)}`, buttons: [back()] };
      }
      const listed = page(skills, arg);
      return { text: `Skills · page ${listed.current}/${listed.count}\nChoose a skill to load into this session.`, buttons: [
        ...Array.from({ length: Math.ceil(listed.items.length / 2) }, (_, row) => listed.items.slice(row * 2, row * 2 + 2).map(s => ({ text: String(s.name || s.id).slice(0, 64), data: action(`/skill ${s.id}`) }))),
        nav('skills', listed.current, listed.count), back(),
      ].filter(row => row.length) };
    }
    if (['mcps', 'mcp_connect', 'mcp_disconnect'].includes(name)) {
      if (!client.mcp) return { text: 'MCP servers are unavailable in this OpenCode service.', buttons: [back()] };
      const servers = (await client.mcp.list({ location: (await current()).location }, options)).data;
      if (name !== 'mcps') {
        const server = servers.find(s => s.name === arg);
        if (!server) return { text: 'Server no longer available. Refresh /mcps.', buttons: refresh('/mcps') };
        await client.mcp[name === 'mcp_connect' ? 'connect' : 'disconnect']({ server: server.name, location: (await current()).location }, options);
        return { text: 'MCP connection updated. Use Refresh to check its status. Servers needing authorization must be signed in through OpenCode.', buttons: refresh('/mcps') };
      }
      const listed = page(servers, arg);
      return { text: `<b>MCP servers · page ${listed.current}/${listed.count}</b>\n${servers.length ? listed.items.map(s => `<b>${esc(s.title || s.name)}</b>\n${esc(s.status.status.replaceAll('_', ' '))}`).join('\n\n') : 'No MCP servers configured.'}`, buttons: [
        ...listed.items.map(s => [{ text: `${s.status.status === 'connected' ? 'Disconnect' : 'Connect'} ${s.title || s.name}`.slice(0, 64), data: action(`/${s.status.status === 'connected' ? 'mcp_disconnect' : 'mcp_connect'} ${s.name}`) }]),
        nav('mcps', listed.current, listed.count), ...refresh('/mcps'),
      ].filter(row => row.length) };
    }
    if (name === 'clear') name = 'new';
    if (['resume', 'open', 'project', 'projects'].includes(name)) name = 'sessions';
    if (name === 'summarize') name = 'compact';
    if (name === 'fork') {
      const forked = await client.session.fork({ sessionID }, options);
      checkProject(forked.location?.directory);
      return { text: `Fork created: ${esc(forked.title ?? forked.id)}`, session: forked.id, buttons: [back()] };
    }
    if (name === 'btw') {
      if (!arg) return { text: 'Use /btw followed by your question. The answer does not enter the session history.', buttons: [back()] };
      return { text: esc((await client.session.generate({ sessionID, prompt: arg }, options)).text), buttons: [back()] };
    }
    if (name === 'cd') {
      if (!arg) return { text: `Current directory: ${esc((await current()).location.directory)}\nUse /cd ABSOLUTE_PATH to change it.`, buttons: [back()] };
      await client.session.move({ sessionID, directory: arg, delivery: 'queue' }, options);
      return { text: 'Directory change queued for this session.', buttons: [back()] };
    }
    if (name === 'undo') {
      const messages = await client.session.context({ sessionID }, options);
      const user = messages.filter(m => m.type === 'user').at(-1);
      if (!user) return { text: 'No user message to undo.', buttons: [back()] };
      if (arg !== 'confirm') return { text: 'Undo the latest user message and its file changes?', buttons: [[{ text: 'Confirm undo', data: '/undo confirm' }, { text: 'Cancel', data: '/menu' }]] };
      await client.session.revert.stage({ sessionID, messageID: user.id, files: true }, options);
      return { text: 'Latest turn reverted. Use /redo to restore it.', buttons: [back()] };
    }
    if (name === 'redo') { await client.session.revert.clear({ sessionID }, options); return { text: 'Reverted turn restored.', buttons: [back()] }; }
    if (name === 'menu' || name === 'help') return {
      text: card('🎛', 'AETHRALIVE CONTROL', [
        'Manage this OpenCode session from anywhere.',
        '',
        '• <b>Sessions</b> — switch chats',
        '• <b>Models / Agents</b> — change the runtime',
        '• <b>Diff / Permissions</b> — review the work',
        '• <b>Ghost Mode</b> — keep the laptop awake',
      ].join('\n'), 'Select an option below ↓'),
      buttons: controlButtons(openCodeFeatures(client)),
    };
    if (name === 'confirm') {
      const confirmations: Record<string, { text: string; yes: string }> = {
        stop: { text: 'Interrupt the current agent run?', yes: '/stop' },
        new: { text: 'Create and switch to a new chat?', yes: '/new' },
        compact: { text: 'Compact the current chat context?', yes: '/compact' },
      };
      const confirmation = confirmations[arg];
      return confirmation
        ? { text: card('⚠️', 'CONFIRM ACTION', confirmation.text, 'Choose confirm or cancel below'), buttons: [[{ text: '✅ Confirm', data: confirmation.yes }, { text: '❌ Cancel', data: '/menu' }]] }
        : { text: card('⌛', 'CONFIRMATION EXPIRED', 'That action is no longer pending.', 'Open the menu again'), buttons: [back()] };
    }

    if (name === 'sessions' || name === 'continue' && !arg) {
      const rows: Array<{ id: string; title: string }> = []; let cursor: string | undefined;
      do {
        const result = await client.session.list({ cursor, limit: 100 }, options);
        rows.push(...result.data.filter(s => allowed(s.location?.directory)).map(s => ({ id: s.id, title: s.title ?? 'Untitled' })));
        cursor = result.cursor.next ?? undefined;
      } while (cursor);
      const listed = page(rows, arg);
      return {
        text: rows.length
          ? card('🗂', `SESSIONS · page ${listed.current}/${listed.count}`, listed.items.map(s =>
              `${s.id === sessionID ? '✓' : '•'} <b>${esc(clip(oneLine(s.title), 46))}</b>\n<code>${esc(s.id)}</code>`
            ).join('\n\n'), 'Tap a chat to switch · ✓ is the live one')
          : card('🗂', 'SESSIONS', 'No sessions found.', 'Create one below'),
        buttons: [
          ...listed.items.map(s => [{ text: `${s.id === sessionID ? '✓ ' : ''}${s.title}`.slice(0, 64), data: action(`/continue ${s.id}`) }]),
          nav('sessions', listed.current, listed.count),
          [{ text: '✨ New chat', data: '/confirm new' }], back(),
        ].filter(row => row.length),
      };
    }
    if (name === 'continue') {
      const target = await client.session.get({ sessionID: arg }, options);
      checkProject(target.location?.directory);
      return {
        text: card('✅', 'CHAT SELECTED', [
          `<b>${esc(clip(oneLine(target.title ?? target.id), 60))}</b>`,
          `<code>${esc(target.id)}</code>`,
          '',
          'Open this same session in OpenCode to see the shared conversation.',
        ].join('\n'), 'The watcher is now streaming this chat'),
        session: target.id,
        buttons: [[{ text: '📊 Status', data: '/status' }, { text: '🗂 Sessions', data: '/sessions' }], back()],
      };
    }
    if (name === 'new') {
      const old = await current();
      checkProject(old.location?.directory);
      const created = await client.session.create({ location: old.location, title: arg || undefined, agent: old.agent, model: old.model }, options);
      checkProject(created.location?.directory);
      return {
        text: card('✨', 'NEW CHAT CREATED', [
          `<b>${esc(clip(oneLine(created.title ?? 'Untitled'), 60))}</b>`,
          `<code>${esc(created.id)}</code>`,
          '',
          'The new chat is saved in OpenCode.',
        ].join('\n'), 'Now streaming here · send your next task'),
        session: created.id,
        buttons: [[{ text: '📊 Status', data: '/status' }, { text: '🗂 Sessions', data: '/sessions' }], back()],
      };
    }
    if (name === 'status' || name === 'debug') {
      const s = await current();
      const running = (s.time.busy ?? 0) > (s.time.idle ?? 0);
      return {
        text: card('📊', 'LIVE SESSION', [
          `<b>Chat</b>\n${esc(clip(oneLine(s.title ?? 'Untitled'), 60))}`,
          `<b>Session</b>\n<code>${esc(s.id)}</code>`,
          `<b>Project</b>\n<code>${esc(s.location.directory)}</code>`,
          `<b>Agent · Model</b>\n${esc(s.agent ?? 'default')} · ${esc(s.model ? s.model.providerID + '/' + s.model.id : 'default')}`,
          `<b>State</b>\n${running ? '🟠 Running' : '🟢 Idle'}`,
        ].join('\n\n'), 'Watcher online · keep the laptop awake'),
        buttons: [[{ text: '🔄 Refresh', data: '/status' }, { text: '👻 Ghost Mode', data: '/ghost' }], [{ text: '🗂 Sessions', data: '/sessions' }, { text: '🧾 Diff', data: '/diff' }], back()],
      };
    }
    if (name === 'agents' || name === 'agent') {
      if (!client.agent) return { text: 'Agent selection is unavailable in this adapter.', buttons: [back()] };
      const list = (await client.agent.list({ location: (await current()).location }, options)).data.filter(a => !a.hidden && a.mode !== 'subagent');
      if (name === 'agents' || !arg) {
        const listed = page(list, name === 'agents' ? arg : '');
        return {
          text: list.length
            ? card('🤖', `AGENTS · page ${listed.current}/${listed.count}`, `<b>${list.length} selectable</b>\nChoose the agent that runs this chat.`, 'Tap an agent to switch')
            : card('🤖', 'AGENTS', 'No selectable agents in this runtime.', 'Open the menu to go back'),
          buttons: [
            ...listed.items.map(a => [{ text: a.name.slice(0, 64), data: action(`/agent ${a.id}`) }]), nav('agents', listed.current, listed.count), back(),
          ].filter(row => row.length),
        };
      }
      if (!list.some(a => a.id === arg)) return { text: card('⚠️', 'AGENT NOT AVAILABLE', `Choose an available agent from /agents.`, 'Nothing was changed'), buttons: [back()] };
      await client.session.switchAgent({ sessionID, agent: arg }, options);
      return { text: card('✅', 'AGENT SELECTED', `<b>${esc(arg)}</b>`, 'New tasks in this chat use it'), buttons: refresh('/agents') };
    }
    if (name === 'models' || name === 'model') {
      if (!client.model) return { text: card('⚠️', 'MODELS UNAVAILABLE', 'Model selection is unavailable in this adapter.', undefined), buttons: [back()] };
      const list = (await client.model.list({ location: (await current()).location }, options)).data.filter(m => m.enabled);
      if (name === 'models' || !arg) {
        const listed = page(list, name === 'models' ? arg : '');
        return {
          text: list.length
            ? card('🧠', `MODELS · page ${listed.current}/${listed.count}`, `<b>${list.length} enabled</b>\nChoose the model for this chat.`, 'Tap a model to switch')
            : card('🧠', 'MODELS', 'No enabled models.', 'Open the menu to go back'),
          buttons: [
            ...Array.from({ length: Math.ceil(listed.items.length / 2) }, (_, row) => listed.items.slice(row * 2, row * 2 + 2).map(m => ({ text: m.name.slice(0, 64), data: action(`/model ${m.providerID}/${m.id}`) }))), nav('models', listed.current, listed.count), back(),
          ].filter(row => row.length),
        };
      }
      const [ref, variant] = arg.split(/\s+/), slash = ref.indexOf('/');
      const providerID = ref.slice(0, slash), id = ref.slice(slash + 1);
      if (slash < 1 || !list.some(m => m.id === id && m.providerID === providerID)) return { text: card('⚠️', 'MODEL NOT AVAILABLE', 'Choose an enabled model from /models.', 'Nothing was changed'), buttons: [back()] };
      await client.session.switchModel({ sessionID, model: { id, providerID, ...(variant ? { variant } : {}) } }, options);
      return { text: card('✅', 'MODEL SELECTED', `<b>${esc(ref)}${variant ? ' ' + esc(variant) : ''}</b>`, 'New tasks in this chat use it'), buttons: refresh('/models') };
    }
    if (name === 'stop') { await client.session.interrupt({ sessionID }, options); return { text: card('⏹', 'RUN INTERRUPTED', 'The current agent run was stopped.', 'Pairing and the watcher stay connected'), buttons: [[{ text: '📊 Status', data: '/status' }], back()] }; }
    if (name === 'compact') { await client.session.compact({ sessionID, delivery: 'queue' }, options); return { text: card('🧹', 'COMPACTION QUEUED', 'Context compaction was queued in this session.', 'The reply continues when it finishes'), buttons: [[{ text: '📊 Status', data: '/status' }], back()] }; }
    if (name === 'diff') {
      const files = await client.session.diff({ sessionID }, options);
      const total = files.reduce((n, f) => ({ add: n.add + f.additions, del: n.del + f.deletions }), { add: 0, del: 0 });
      const detail = files.length
        ? `\n<pre><code>${esc(clip(files.map(f => `${f.file} (+${f.additions} -${f.deletions})${f.more ? ' [OpenCode reports additional changes]' : ''}\n${f.patch}`).join('\n\n'), 2600))}</code></pre>`
        : '';
      return {
        text: files.length
          ? card('🧾', 'SESSION DIFF', `<b>${files.length} file${files.length === 1 ? '' : 's'}</b> · <b>+${total.add} −${total.del}</b>`, undefined) + detail + '\n<i>Tap refresh for the latest</i>'
          : card('🧾', 'SESSION DIFF', 'No changes in this session.', 'Tap refresh to check again'),
        buttons: [[{ text: '🔄 Refresh', data: '/diff' }], back()],
      };
    }
    if (name === 'history' || name === 'copy') {
      const messages = await client.session.context({ sessionID }, options);
      const texts = messages.flatMap(m => m.type === 'user' ? [{ role: 'You', text: m.text }] : m.type === 'assistant' ? [{ role: 'Agent', text: m.content.filter(c => c.type === 'text').map(c => c.text).join('\n') }] : []);
      if (name === 'copy') {
        const last = texts.filter(m => m.role === 'Agent').at(-1)?.text;
        return {
          text: card('📋', 'LAST REPLY', last ? esc(clip(last, 3300)) : 'No agent reply in the current context.', last ? 'Latest text from this session' : undefined),
          buttons: [[{ text: '📜 History', data: '/history' }, { text: '🔄 Refresh', data: '/copy' }], back()],
        };
      }
      return {
        text: texts.length
          ? card('📜', 'CONVERSATION', clip(texts.map(m => `<b>${m.role}</b>\n${esc(clip(m.text, 900))}`).join('\n\n'), 3300), 'Latest messages in this session')
          : card('📜', 'CONVERSATION', 'No conversation text in the current context.', undefined),
        buttons: [[{ text: '📋 Last reply', data: '/copy' }, { text: '🔄 Refresh', data: '/history' }], back()],
      };
    }
    if (['permissions', 'approve', 'deny'].includes(name)) {
      if (!client.permission) return { text: card('⚠️', 'PERMISSIONS UNAVAILABLE', 'Permission controls are unavailable in this adapter.', undefined), buttons: [back()] };
      const pending = await client.permission.list({ sessionID }, options);
      if (name === 'permissions') return pending.length ? {
        text: card('🔐', 'PENDING PERMISSIONS', pending.map((p, i) =>
          `<b>${i + 1}. ${esc(p.action)}</b>\n<code>${esc(clip(p.resources.join('\n'), 320))}</code>${p.message ? `\n${esc(clip(p.message, 320))}` : ''}`
        ).join('\n\n'), 'Approve or deny each request below'),
        buttons: [
          ...pending.map((p, i) => [{ text: `✅ Approve ${i + 1}`, data: action(`/approve ${p.id}`) }, { text: `❌ Deny ${i + 1}`, data: action(`/deny ${p.id}`) }]), back(),
        ],
      } : { text: card('🔐', 'PERMISSIONS', 'No pending permissions.', 'The agent is not waiting on you'), buttons: [back()] };
      if (!pending.some(p => p.id === arg && p.sessionID === sessionID)) return { text: card('⌛', 'REQUEST EXPIRED', 'That request is no longer pending in this session.', 'Open /permissions again'), buttons: [back()] };
      await client.permission.reply({ sessionID, requestID: arg, decision: name === 'approve' ? 'once' : 'reject' }, options);
      return { text: card(name === 'approve' ? '✅' : '❌', name === 'approve' ? 'APPROVED ONCE' : 'REQUEST DENIED', name === 'approve' ? 'The agent can continue this step.' : 'The agent was told no.', 'Pairing stays connected'), buttons: refresh('/permissions') };
    }
    if (['questions', 'answer', 'submit', 'cancel'].includes(name)) {
      const forms = await client.session.form.list({ sessionID }, options);
      if (name === 'questions') return forms.length ? {
        text: card('📝', 'PENDING QUESTIONS', forms.map((f, i) =>
          `<b>${i + 1}. ${esc(clip(oneLine(f.title), 80))}</b>\n${f.fields.map(field => `• ${esc(clip(describeField(field), 240))}`).join('\n')}`
        ).join('\n\n'), 'Answer with a button, or type /answer FORM FIELD VALUE'),
        buttons: [
          ...forms.flatMap(form => form.fields.flatMap(field => 'options' in field && Array.isArray(field.options) ? field.options.slice(0, 12).map((option: any) => {
            const value = typeof option === 'string' ? option : option.value ?? option.id ?? option.label;
            const label = typeof option === 'string' ? option : option.label ?? String(value);
            return [{ text: `${field.key}: ${label}`.slice(0, 64), data: action(`/answer ${form.id} ${field.key} ${JSON.stringify(value)}`) }];
          }) : [])),
          ...forms.map((f, i) => [{ text: `✅ Submit ${i + 1}`, data: action(`/submit ${f.id}`) }, { text: `❌ Cancel ${i + 1}`, data: action(`/cancel ${f.id}`) }]), back(),
        ],
      } : { text: card('📝', 'QUESTIONS', 'No pending questions.', 'The agent is not waiting on you'), buttons: [back()] };
      const [id, field, ...rest] = arg.split(/\s+/), form = forms.find(f => f.id === id && f.sessionID === sessionID);
      if (!form) return { text: card('⌛', 'FORM EXPIRED', 'That form is no longer pending.', 'Open /questions again'), buttons: [back()] };
      const key = sessionID + ':' + id;
      if (name === 'cancel') { await client.session.form.cancel({ sessionID, formID: id }, options); answers.delete(key); return { text: card('❌', 'QUESTION CANCELLED', 'The form was cancelled.', 'The agent can continue'), buttons: [back()] }; }
      if (name === 'answer') {
        if (!field || !rest.length || !form.fields.some(f => f.key === field)) return { text: card('⚠️', 'ANSWER NEEDED', 'Use /answer FORM FIELD VALUE with a field shown in /questions.', 'Nothing was submitted'), buttons: [back()] };
        const raw = rest.join(' '); let value: string | number | boolean | string[] = raw;
        try { const parsed: unknown = JSON.parse(raw); if (typeof parsed === 'string' || typeof parsed === 'number' || typeof parsed === 'boolean' || Array.isArray(parsed) && parsed.every(x => typeof x === 'string')) value = parsed as typeof value; } catch { /* Plain text is valid. */ }
        const collected = answers.get(key) ?? {}; collected[field] = value; answers.set(key, collected);
        return { text: card('💾', 'ANSWER SAVED', `<b>${esc(field)}</b>\n${esc(clip(raw, 500))}`, 'Submit when every field is answered'), buttons: [[{ text: '✅ Submit answers', data: action(`/submit ${id}`) }, { text: '❌ Cancel', data: action(`/cancel ${id}`) }], back()] };
      }
      const answer = answers.get(key);
      if (!answer) return { text: card('⚠️', 'NO ANSWERS YET', 'Add answers with /answer first.', 'Nothing was submitted'), buttons: [back()] };
      await client.session.form.reply({ sessionID, formID: id, answer }, options); answers.delete(key);
      return { text: card('✅', 'ANSWERS SUBMITTED', 'The form was sent to OpenCode.', 'The agent can continue'), buttons: [back()] };
    }
    const available = client.command ? (await client.command.list({ location: (await current()).location }, options)).data : [];
    if (name === 'commands') {
      const builtin = [...openCodeFeatures(client).filter(id => !sharedControls.includes(id) && id !== 'commands'), 'continue', 'btw', 'cd', 'undo', 'redo'];
      const entries = [...builtin.map(name => ({ name, command: `/${name}` })), ...available.filter(c => !builtin.includes(c.name)).map(c => ({ name: c.name, command: `/run ${c.name}` }))];
      const listed = page(entries, arg);
      return {
        text: card('', `COMMANDS · page ${listed.current}/${listed.count}`, `<b>${entries.length} available</b>\nSession controls and registered project commands.`, 'Choose a command below'),
        buttons: [
          ...Array.from({ length: Math.ceil(listed.items.length / 2) }, (_, row) => listed.items.slice(row * 2, row * 2 + 2).map(c => ({ text: c.name.slice(0, 64), data: action(c.command) }))), nav('commands', listed.current, listed.count), back(),
        ].filter(row => row.length),
      };
    }
    const command = name === 'run' ? arg.split(/\s+/)[0] : name;
    const text = name === 'run' ? arg.slice(command.length).trim() : arg;
    if (!available.some(c => c.name === command)) return { text: card('⚠️', 'UNKNOWN COMMAND', `/${esc(command)} is not a registered project command.`, 'Nothing was sent as a prompt'), buttons: [back()] };
    await client.session.command({ sessionID, name: command, text }, options);
    return { text: card('⌘', `/${esc(command)} SUBMITTED`, 'The command is running in this OpenCode session.', 'Results stream back to this chat'), buttons: [[{ text: '📊 Status', data: '/status' }], back()] };
  };
}

function describeField(field: { key: string; [key: string]: unknown }): string {
  const options = Array.isArray(field.options) ? field.options.map((o: any) => typeof o === 'string' ? o : `${o.value ?? o.id ?? ''}: ${o.label ?? ''}`).join(', ') : '';
  return `${field.key}: ${field.label ?? field.title ?? field.type ?? ''}${field.description ? ' — ' + field.description : ''}${options ? '\nChoices: ' + options : ''}`;
}
