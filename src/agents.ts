import { existsSync, readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { projectPath } from './lifecycle.js';
import { escapeHtml } from './protocol.js';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { followTranscript, transcriptRestored } from './transcript.js';
import { openCodeAdapter, type AgentAdapter } from './adapter.js';
import { readable, type Activity } from './activity.js';
import type { RawEvent } from './protocol.js';
import { remoteAgents, runtimeCatalog, sharedControls, type RuntimeId } from './catalog.js';

export const RUNTIMES = remoteAgents;
export const AGENTS = [...RUNTIMES, 'jsonl'];
export async function agentAdapter(name: string, options: { url?: string; events?: string; session?: string; observe?: boolean; signal?: AbortSignal; project?: string; fresh?: boolean } = {}): Promise<AgentAdapter> {
  if (name === 'codex' && (options.events || options.observe)) return codexAdapter(options.events);
  if (options.observe || (options.events && name !== 'jsonl')) throw new Error('File observation is available for Codex and JSONL only.');
  // The laptop owns the thread. A missing log or queue command must never
  // silently turn an attachment into a second Codex client.
  if (name === 'codex' && !options.fresh) return sharedCodexAdapter(options.project ?? process.cwd(), options.signal);
  if (name === 'opencode') return openCodeAdapter(options.url, options.project);
  if (Object.hasOwn(runtimeCatalog, name) && name !== 'opencode') {
    const { launchAcp, launchers } = await import('./acp.js');
    return launchAcp(launchers[name as Exclude<RuntimeId, 'opencode'>](), options.signal);
  }
  if (name === 'jsonl' && options.events) return logAdapter(resolve(options.events), 'external', options.session);
  throw new Error('Choose --agent ' + AGENTS.join('|') + ' (--events FILE required for jsonl).');
}
export function codexActivity(record: any, session: string): Activity | undefined {
  const p = record.payload ?? {}, a: Activity = { agent: 'Codex', session, id: p.call_id ?? p.id ?? p.turn_id ?? record.timestamp ?? 'event', kind: 'notice', root: true };
  if (record.type === 'event_msg') {
    if (p.thread_id && p.thread_id !== session) return;
    const states: Record<string, string> = { task_started: 'Running', task_complete: 'Completed', turn_aborted: 'Stopped', task_failed: 'Failed' };
    if (Object.hasOwn(states, p.type)) return { ...a, kind: 'status', state: states[p.type] };
    const start = p.type === 'item_started';
    const item = start || p.type === 'item_completed' ? p.item : undefined;
    if (item) {
      const type = String(item.type).replaceAll('_', '').toLowerCase();
      const id = String(item.id || a.id);
      if (type === 'reasoning') {
        // Only the public summary. Never serialize the rest of the reasoning item.
        const summary = item.summary_text ?? item.summary;
        const text = Array.isArray(summary) ? summary.filter(s => typeof s === 'string').join('\n') : '';
        return text ? { ...a, id, kind: 'thought', phase: 'end', text } : { ...a, id, kind: 'status', state: 'Thinking' };
      }
      const state = start ? 'Running' : /cancel|declin/i.test(item.status) ? 'Cancelled'
        : /fail|error/i.test(item.status) || failedExit(item.exit_code ?? item.exitCode)
          || item.error || item.result?.Err || item.result?.isError || item.result?.Ok?.isError ? 'Failed' : 'Completed';
      const tool = { ...a, id, kind: 'tool' as const, state };
      if (type === 'commandexecution') return { ...tool, title: 'Terminal',
        input: commandLine(item.command), text: terminalOutput(item) };
      if (type === 'mcptoolcall' || type === 'dynamictoolcall') {
        const title = type === 'mcptoolcall' ? 'MCP · ' + [item.server, item.tool].filter(Boolean).join(' / ') : item.tool;
        const content = item.tool === 'aethralive_setup' ? undefined : item.result?.content ?? item.result?.Ok?.content ?? item.contentItems;
        return { ...tool, title: String(title || 'Tool'), text: publicText(content) || (state === 'Failed' ? 'Tool failed' : undefined) };
      }
      if (type === 'filechange') {
        return { ...tool, title: 'Editing files', input: changedFiles(item.changes), text: terminalOutput(item) };
      }
      if (type === 'imageview') return { ...tool, title: 'View file', input: readable(item.path) };
      if (type === 'websearch' || (type === 'extension' && item.kind === 'web.search')) {
        return { ...tool, title: 'Web search', input: readable(item.query) };
      }
      // AgentMessage is also recorded as a response_item.
    }
    if (p.type === 'exec_command_begin' || p.type === 'exec_command_end') {
      return { ...a, kind: 'tool', title: 'Terminal', input: commandLine(p.command),
        state: p.type.endsWith('begin') ? 'Running' : failedExit(p.exit_code) ? 'Failed' : 'Completed',
        text: terminalOutput(p) };
    }
    if (p.type === 'patch_apply_begin' || p.type === 'patch_apply_end') {
      return { ...a, kind: 'tool', title: 'Editing files', input: changedFiles(p.changes), text: terminalOutput(p),
        state: p.type.endsWith('begin') ? 'Running' : p.success === false ? 'Failed' : 'Completed' };
    }
    if (p.type === 'web_search_begin' || p.type === 'web_search_end') {
      return { ...a, kind: 'tool', title: 'Web search', input: typeof p.query === 'string' ? p.query : undefined,
        state: p.type.endsWith('begin') ? 'Running' : 'Completed' };
    }
    if (p.type === 'mcp_tool_call_begin' || p.type === 'mcp_tool_call_end') {
      return { ...a, kind: 'tool', title: 'MCP · ' + [p.invocation?.server, p.invocation?.tool].filter(Boolean).join(' / '),
        state: p.type.endsWith('begin') ? 'Running' : p.result?.Err || p.result?.Ok?.isError ? 'Failed' : 'Completed',
        text: p.invocation?.tool === 'aethralive_setup' ? undefined : publicText(p.result?.Ok?.content) };
    }
    return;
  }
  if (record.type !== 'response_item') return;
  if (p.type === 'message' && p.role === 'assistant' && p.channel !== 'analysis') return { ...a, kind: 'text', phase: 'end', text: publicText(p.content) };
  if (p.type === 'reasoning') { const text = publicText(p.summary); return text ? { ...a, kind: 'thought', phase: 'end', text } : undefined; }
  if (['function_call', 'custom_tool_call'].includes(p.type)) {
    let input = p.arguments ?? p.input;
    if (typeof input === 'string') { try { input = JSON.parse(input); } catch {} }
    return { ...a, kind: 'tool', title: p.name, input: readable(input), state: 'Running' };
  }
  if (['function_call_output', 'custom_tool_call_output'].includes(p.type)) {
    let output = p.output;
    let failed = p.is_error === true || failedExit(p.exit_code);
    if (typeof output === 'string') {
      try {
        const parsed = JSON.parse(output);
        if (parsed?.output !== undefined) {
          failed ||= failedExit(parsed.metadata?.exit_code ?? parsed.exit_code);
          output = parsed.output;
        }
      } catch {
        failed ||= /^Process exited with code -?[1-9]\d*\s*$/m.test(output);
      }
    }
    return { ...a, kind: 'tool', text: readable(output), state: failed ? 'Failed' : 'Completed' };
  }
}
const failedExit = (code: unknown) => typeof code === 'number' && code !== 0;
function changedFiles(changes: any) {
  const paths = Array.isArray(changes) ? changes.map(c => c?.path) : Object.keys(changes ?? {});
  return paths.filter(s => typeof s === 'string').join('\n') || undefined;
}
function terminalOutput(item: any) {
  return readable(item.aggregated_output ?? item.aggregatedOutput) ||
    [item.stdout, item.stderr].filter(s => typeof s === 'string' && s).join('\n');
}
function publicText(content: unknown) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map(c => typeof c === 'string' ? c :
    (c?.type === undefined || ['text', 'summary_text', 'output_text'].includes(c.type)) && typeof c?.text === 'string' ? c.text : '').filter(Boolean).join('\n') : '';
}
function commandLine(command: unknown) {
  if (!Array.isArray(command)) return typeof command === 'string' ? command : undefined;
  const flag = command.findIndex(s => /^-(?:command|c|lc)$/i.test(s));
  return command.slice(flag + 1).join(' ');
}
function activityRecord(record: any): Activity | undefined {
  const a = record.activity ?? record;
  if (!a || !['text','thought','tool','status','notice'].includes(a.kind) || typeof a.agent !== 'string' || typeof a.session !== 'string' || typeof a.id !== 'string') return;
  for (const key of ['text', 'title', 'input', 'state']) if (a[key] !== undefined && typeof a[key] !== 'string') return;
  if (a.phase !== undefined && !['start','delta','end'].includes(a.phase)) return;
  return a;
}
export function logAdapter(path: string, mode: 'codex' | 'external', sessionHint = 'external'): AgentAdapter {
  let session = sessionHint, directory: string | undefined, parent: string | undefined;
  let model: string | undefined;
  if (mode === 'codex') {
    const fd = openSync(path, 'r');
    const chunks: Buffer[] = [];
    try {
      for (let size = 0; size < 16 * 1024 * 1024;) {
        const chunk = Buffer.allocUnsafe(65536);
        const length = readSync(fd, chunk, 0, chunk.length, null);
        const data = chunk.subarray(0, length), end = data.indexOf(10);
        chunks.push(end < 0 ? data : data.subarray(0, end));
        if (end >= 0 || !length) break;
        size += length;
      }
    } finally { closeSync(fd); }
    const meta = JSON.parse(Buffer.concat(chunks).toString('utf8')); session = meta.payload?.id ?? sessionHint;
    if (typeof meta.payload?.cwd === 'string') directory = meta.payload.cwd;
    if (meta.payload?.source?.subagent) parent = meta.payload.source.subagent.thread_spawn?.parent_thread_id || 'subagent';
  }
  return {
    details: () => ({ model }),
    label: mode === 'codex' ? 'Codex' : 'External agent',
    async sessions() { return [{ id: session, ...(parent ? { parent } : {}), ...(directory ? { directory, updated: statSync(path).mtimeMs } : {}), name: `${mode === 'codex' ? 'Codex' : 'External agent'} · ${basename(path)}` }]; },
    async *watch(selected, signal, onReady) {
      const wrappers = new Set<string>();
      const completed = new Set<string>();
      let working = false;
      for await (const record of followTranscript(path, signal, onReady)) {
        if (!record || record === transcriptRestored) {
          const state = !record ? 'Offline' : working ? 'Running' : 'Connected';
          yield { type: 'transcript.connection', created: Date.now(), activity: { agent: mode === 'codex' ? 'Codex' : 'External agent', session: selected, id: 'source', kind: 'status', state, root: true } };
          continue;
        }
        if (mode === 'codex' && record.type === 'turn_context' && typeof record.payload?.model === 'string') {
          model = record.payload.model.slice(0, 100);
          continue;
        }
        if (mode === 'codex' && record.type === 'response_item') {
          // The code-mode wrappers contain orchestration code and duplicate the
          // native tool results. Display the actual shell, file and MCP cards.
          const p = record.payload;
          if (p?.call_id && ((p.type === 'custom_tool_call' && p.name === 'exec') ||
              (p.type === 'function_call' && (p.name === 'wait' || /(?:^|__)aethralive_setup$/.test(p.name))))) {
            wrappers.add(p.call_id);
            if (wrappers.size > 512) wrappers.delete(wrappers.values().next().value!);
            continue;
          }
          if (p?.call_id && wrappers.delete(p.call_id)) continue;
        }
        const activity = mode === 'codex' ? codexActivity(record, session) : activityRecord(record);
        if (mode === 'codex' && activity && (activity.kind === 'tool' || activity.kind === 'thought')) {
          const key = activity.kind + ':' + activity.id;
          if (completed.has(key)) continue;
          if (activity.state !== 'Running') completed.add(key);
          if (completed.size > 1024) completed.delete(completed.values().next().value!);
        }
        if (activity && activity.session === selected) {
          if (activity.kind === 'status' && activity.root !== false) {
            working = ['Running', 'Thinking', 'Retrying', 'Waiting for permission'].includes(activity.state ?? '');
          }
          yield { type: 'activity', created: Date.parse(record.timestamp) || Date.now(), activity };
        }
      }
    },
  };
}
export function codexAdapter(explicit?: string, project?: string): AgentAdapter {
  if (explicit) return logAdapter(resolve(explicit), 'codex');
  const root = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
  if (!existsSync(root)) throw new Error('No Codex session logs found. Use --events FILE for an existing session log.');
  const bySession = new Map<string, AgentAdapter>();
  const filesByPath = new Map<string, AgentAdapter>();
  let watching: AgentAdapter | undefined;
  return {
    label: 'Codex',
    details: () => watching?.details?.() ?? {},
    async sessions() {
      bySession.clear();
      // Re-scan on /continue so chats created while muted can be followed.
      const files = readdirSync(root, { recursive: true }).filter(f => typeof f === 'string' && f.endsWith('.jsonl'))
        .flatMap(f => {
          const path = join(root, String(f));
          try { return [{ path, updated: statSync(path).mtimeMs }]; } catch { return []; }
        }).sort((a, b) => b.updated - a.updated);
      const paths = new Set(files.map(f => f.path));
      for (const path of filesByPath.keys()) if (!paths.has(path)) filesByPath.delete(path);
      const sessions = [];
      for (const file of files) {
        try {
          // Reading every large session header on every /sessions or /status
          // starves the same event loop that renews the Telegram lease.
          const adapter = filesByPath.get(file.path) ?? logAdapter(file.path, 'codex');
          filesByPath.set(file.path, adapter);
          const [session] = await adapter.sessions();
          if (project && (!session.directory || projectPath(project) !== projectPath(session.directory))) continue;
          bySession.set(session.id, adapter);
          sessions.push(session);
          if (!project && sessions.length >= 100) break;
        } catch { /* A newly created log may still have a partial header. */ }
      }
      return sessions;
    },
    watch(session, signal, onReady) {
      const adapter = bySession.get(session);
      if (!adapter) throw new Error('Codex session not found.');
      watching = adapter;
      return adapter.watch(session, signal, onReady);
    },
  };
}

const run = promisify(execFile);
const threadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export class CodexConnectionError extends Error {}

/** Submit to the desktop thread's native queue. Its existing owner runs the turn. */
export async function sharedCodexAdapter(project: string, signal?: AbortSignal): Promise<AgentAdapter> {
  let feed: AgentAdapter;
  try { feed = codexAdapter(undefined, project); }
  catch { throw new CodexConnectionError('Open a Codex chat in this project and send a message before connecting Telegram.'); }
  let executable = process.env.CODEX_PATH || 'codex';
  let prefix: string[] = [];
  if (!process.env.CODEX_PATH && process.platform === 'win32' && process.env.APPDATA) {
    const launcher = join(process.env.APPDATA, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (existsSync(launcher)) { executable = process.execPath; prefix = [launcher]; }
  }
  const invoke = (args: string[], abort?: AbortSignal) => run(executable, [...prefix, 'queue', ...args], {
    cwd: project, signal: abort, windowsHide: true, timeout: 15000, maxBuffer: 262144,
  });
  try {
    const { stdout } = await invoke(['--help'], signal);
    if (!stdout.includes('--thread') || !stdout.includes('--message')) throw new Error();
  } catch {
    signal?.throwIfAborted();
    throw new CodexConnectionError('Shared chat requires codex queue. Update the Codex CLI or set CODEX_PATH to its executable. Your laptop chat is unchanged.');
  }

  const sessions = async () => {
    const chats = (await feed.sessions()).filter(chat => !chat.parent && threadId.test(chat.id));
    const titles = new Map<string, string>();
    const index = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'session_index.jsonl');
    let names = '';
    try { names = readFileSync(index, 'utf8'); } catch { /* Titles are optional. */ }
    for (const line of names.split('\n')) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (typeof row.thread_name === 'string') titles.set(row.id, row.thread_name);
      } catch { /* A concurrently appended title may be incomplete. */ }
    }
    return chats.map(chat => ({ ...chat, name: titles.get(chat.id) || chat.id }));
  };
  let selected: string | undefined, chatName: string | undefined;
  let skill: string | undefined;
  const skills = () => {
    const names = new Set<string>();
    for (const folder of [join(project, '.agents', 'skills'), join(homedir(), '.agents', 'skills'),
      join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'skills')]) {
      try {
        for (const entry of readdirSync(folder, { withFileTypes: true })) {
          if (/^[a-zA-Z0-9_-]{1,64}$/.test(entry.name) && existsSync(join(folder, entry.name, 'SKILL.md'))) names.add(entry.name);
        }
      } catch { /* The project or user may have no local skills directory. */ }
    }
    return [...names].sort().map(name => ({ name: '$' + name, description: 'Local Codex skill', skill: true }));
  };
  return {
    label: 'Codex', desktop: 'codex', telegramMode: 'shared', sessions, watch: feed.watch,
    features: () => ['sessions', 'status', 'commands', 'skills', ...sharedControls],
    availableCommands: skills,
    details: () => ({ ...feed.details?.(), chatName, selectedSkill: skill }),
    async select(id) {
      const chat = (await sessions()).find(chat => chat.id === id);
      if (!chat) throw new Error('Choose a Codex chat in this project.');
      chatName = chat.name;
      skill = undefined;
      selected = id;
    },
    async prompt(id, text, abort) {
      if (selected !== id || !threadId.test(id)) throw new Error('Codex chat changed. Check /status.');
      if (skill) {
        const use = skill;
        skill = undefined;
        if (!skills().some(c => c.name === use)) throw new Error('Skill unavailable. Refresh /skills.');
        text = use + ' ' + text;
      }
      try { await invoke(['--thread', id, '--message=' + text], abort); }
      catch { throw new Error('Codex could not confirm queueing this message. Check the laptop chat before resending.'); }
    },
    async control(id, command) {
      if (command === '/unskill') { skill = undefined; return { text: 'Skill selection cleared.' }; }
      if (command.startsWith('/skill ')) {
        const name = command.slice(7).replace(/^\$?/, '$');
        if (selected !== id || !skills().some(c => c.name === name)) throw new Error('Skill unavailable. Refresh /skills.');
        skill = name;
        return { text: 'Your next task will mention ' + name + '.', buttons: [[{ text: 'Clear selection', data: '/unskill' }]] };
      }
      const chats = await sessions();
      if (command === '/status') return { text: 'Shared Codex chat \u00b7 ' + escapeHtml(chats.find(c => c.id === id)?.name ?? id) + '\n' + id };
      if (command.startsWith('/continue ')) {
        const chat = chats.find(c => c.id === command.slice(10));
        if (!chat) throw new Error('Chat unavailable in this project. Refresh /sessions.');
        return { session: chat.id, text: 'Shared Codex chat \u00b7 ' + escapeHtml(chat.name) };
      }
      if (!/^\/sessions(?: \d+)?$/.test(command)) throw new Error('Use /sessions to choose a chat. Manage this Codex run in its laptop window.');
      const page = Math.min(Math.max(1, Number(command.split(' ')[1]) || 1), Math.max(1, Math.ceil(chats.length / 8)));
      const buttons = chats.slice((page - 1) * 8, page * 8).map(c => [{ text: (c.id === id ? '\u2713 ' : '') + c.name.slice(0, 60), data: '/continue ' + c.id }]);
      if (page > 1) buttons.push([{ text: 'Previous', data: '/sessions ' + (page - 1) }]);
      if (page * 8 < chats.length) buttons.push([{ text: 'Next', data: '/sessions ' + (page + 1) }]);
      return { text: 'Choose a shared Codex chat \u00b7 page ' + page, buttons };
    },
  };
}
