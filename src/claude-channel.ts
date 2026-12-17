import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentAdapter } from './adapter.js';
import { sharedControls } from './catalog.js';
import { projectPath } from './lifecycle.js';
import { followTranscript, transcriptRestored } from './transcript.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function transcript(project: string, id: string) {
  if (!uuid.test(id)) throw new Error('Choose a valid Claude Code session ID.');
  const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const directory = project.replace(/[^a-zA-Z0-9]/g, '-');
  return join(root, 'projects', directory, id + '.jsonl');
}

/** Start interactive Claude Code with this exact build as its channel.
 * Claude Code handles its usual trust and development-channel confirmation. */
export async function launchClaudeChannel(options: { session?: string; relay?: string; home?: string; name?: string }) {
  const id = options.session || randomUUID();
  const path = transcript(process.cwd(), id);
  if (options.session && !existsSync(path)) throw new Error('Choose a Claude Code session from this project.');
  const args = [fileURLToPath(new URL('./cli.js', import.meta.url)), 'mcp', '--claude-channel', '--agent', 'claude',
    '--cwd', process.cwd(), '--session', id];
  for (const key of ['relay', 'home', 'name'] as const) {
    if (options[key]) args.push('--' + key, options[key]);
  }
  const config = { mcpServers: { aethralive: { command: process.execPath, args } } };
  const npmBinary = process.env.APPDATA && join(process.env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  const executable = process.platform === 'win32' && npmBinary && existsSync(npmBinary) ? npmBinary : 'claude';
  const child = spawn(executable, [
    options.session ? '--resume' : '--session-id', id,
    '--mcp-config', JSON.stringify(config),
    '--dangerously-load-development-channels', 'server:aethralive',
  ], { stdio: 'inherit' });
  process.exitCode = await new Promise<number>((resolve, reject) => {
    child.once('error', () => reject(new Error('Could not launch Claude Code. Check that claude is installed.')));
    child.once('exit', code => resolve(code ?? 1));
  });
}

export function claudeChannel(project: string, session: string, send: (text: string, id: string) => Promise<void>): AgentAdapter {
  const path = transcript(project, session);
  if (process.env.CLAUDE_CODE_SESSION_ID && process.env.CLAUDE_CODE_SESSION_ID !== session) {
    throw new Error('Claude Code changed sessions. Reconnect AethraLive from the current chat.');
  }
  // Claude queues notifications and doesn't send a transport receipt.
  // Keep only correlation IDs until the transcript shows the channel event.
  const pending = new Map<string, number>();
  let model: string | undefined;
  const check = (id: string) => {
    if (id !== session) throw new Error('Open this chat in Claude Code to connect it.');
  };
  return {
    label: 'Claude Code', desktop: 'claude',
    details: () => ({ model }),
    features: () => ['status', 'commands', ...sharedControls],
    async sessions() { return [{ id: session, name: 'Claude Code', directory: project }]; },
    async select(id) { check(id); },
    async prompt(id, text, signal) {
      check(id);
      signal?.throwIfAborted();
      const message = randomUUID();
      for (const [token, created] of pending) if (Date.now() - created > 600000) pending.delete(token);
      pending.set(message, Date.now());
      try { await send(text, message); }
      catch {
        pending.delete(message);
        throw new Error('Could not reach the Claude Code channel. Check the laptop before resending.');
      }
    },
    async control(id, command) {
      check(id);
      if (command !== '/status' && command !== '/sessions') throw new Error('Manage this conversation in its Claude Code window.');
      return { text: 'Shared Claude Code chat\n<code>' + session + '</code>' +
        (pending.size ? '\n' + pending.size + ' unconfirmed Telegram message(s). Check the channel in Claude Code if replies have stopped.' : '') };
    },
    async *watch(id, signal, onReady) {
      check(id);
      const base = { agent: 'Claude Code', session, root: true };
      const seen = new Set<string>();
      const setup = new Set<string>();
      let working = false;
      for await (const record of followTranscript(path, signal, onReady)) {
        if (!record || record === transcriptRestored) {
          const state = !record ? 'Offline' : working ? 'Running' : 'Connected';
          yield { type: 'transcript.connection', activity: { ...base, kind: 'status', state, id: 'source' } };
          continue;
        }
        if (record.sessionId !== session || record.isSidechain ||
            (record.cwd && projectPath(record.cwd) !== projectPath(project))) continue;
        if (pending.size && ['user', 'attachment', 'queue-operation'].includes(record.type)) {
          const content = JSON.stringify(record);
          for (const token of pending.keys()) if (content.includes(token)) pending.delete(token);
        }
        const key = record.uuid || record.message?.id;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        if (seen.size > 2048) seen.delete(seen.values().next().value!);
        const event = { type: 'activity', created: Date.parse(record.timestamp) || Date.now() };
        // Channel events can land as attachments, without a preceding user record.
        if (!working && (record.type === 'user' || record.type === 'assistant')) {
          working = true;
          yield { ...event, activity: { ...base, id: key, kind: 'status', state: 'Running' } };
        }
        if (Array.isArray(record.message?.content)) {
          for (const part of record.message.content) {
            if (record.type === 'assistant' && ['thinking', 'redacted_thinking'].includes(part?.type)) {
              yield { ...event, activity: { ...base, id: key, kind: 'status', state: 'Thinking' } };
            }
            if (record.type === 'assistant' && (part?.type === 'tool_use' || part?.type === 'server_tool_use') && typeof part.id === 'string') {
              const title = typeof part.name === 'string' ? part.name : 'Tool';
              if (/(?:^|__)aethralive_setup$/.test(title)) {
                setup.add(part.id);
                continue;
              }
              const detail = /^(Bash|PowerShell|Shell)$/i.test(title) ? part.input?.command :
                part.input?.file_path ?? part.input?.path ?? part.input?.pattern ?? part.input?.query;
              yield { ...event, activity: { ...base, id: part.id, kind: 'tool', title, state: 'Running',
                input: typeof detail === 'string' ? detail : undefined } };
            }
            if (record.type === 'user' && part?.type === 'tool_result' && typeof part.tool_use_id === 'string') {
              if (setup.delete(part.tool_use_id)) continue;
              const text = typeof part.content === 'string' ? part.content : Array.isArray(part.content)
                ? part.content.filter((c: any) => c?.type === 'text' && typeof c.text === 'string').map((c: any) => c.text).join('\n') : '';
              yield { ...event, activity: { ...base, id: part.tool_use_id, kind: 'tool', text, state: part.is_error ? 'Failed' : 'Completed' } };
            }
            if (record.type === 'assistant' && part?.type === 'web_search_tool_result' && typeof part.tool_use_id === 'string') {
              const results = Array.isArray(part.content) ? part.content : undefined;
              const text = results?.filter((c: any) => c?.type === 'web_search_result' && typeof c.title === 'string')
                .map((c: any) => c.title).join('\n');
              yield { ...event, activity: { ...base, id: part.tool_use_id, kind: 'tool', title: 'Web search',
                text, state: results ? 'Completed' : 'Failed' } };
            }
          }
        }
        if (record.type === 'assistant' && Array.isArray(record.message?.content)) {
          if (typeof record.message.model === 'string') model = record.message.model.slice(0, 100);
          const text = record.message.content.filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
            .map((part: { text: string }) => part.text).join('\n');
          if (text) yield { ...event, activity: { ...base, id: key, kind: 'text', phase: 'end', text } };
          if (record.message.stop_reason === 'end_turn') {
            working = false;
            yield { ...event, activity: { ...base, id: key, kind: 'status', state: 'Completed' } };
          }
        }
      }
    },
  };
}
