import * as acp from '@agentclientprotocol/sdk/unstable';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, on } from 'node:events';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { AgentAdapter } from './adapter.js';
import type { Activity } from './activity.js';
import type { RawEvent } from './protocol.js';
import { AcpControls } from './acp-controls.js';
import { runtimeCatalog, type RuntimeId } from './catalog.js';

export interface Launch { label: string; command: string; args: string[]; env?: Record<string, string> }
function bundled(label: string, pkg: string): Launch {
  const entry = fileURLToPath(new URL('./index.js', import.meta.resolve('@agentclientprotocol/' + pkg)));
  return { label, command: process.execPath, args: [entry] };
}

// Only local configuration can choose an executable or its arguments.
export const launchers = {
  codex(): Launch {
    const spec = bundled(runtimeCatalog.codex.label, 'codex-acp');
    // Prefer an existing installation when available on Windows.
    if (process.platform === 'win32' && process.env.APPDATA && !process.env.CODEX_PATH) {
      const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
      const root = join(process.env.APPDATA, 'npm', 'node_modules', '@openai', 'codex');
      const exe = join(root, 'node_modules', '@openai', 'codex-win32-' + process.arch, 'vendor', arch + '-pc-windows-msvc', 'bin', 'codex.exe');
      if (existsSync(exe)) spec.env = { CODEX_PATH: exe };
    }
    return spec;
  },
  claude: () => bundled(runtimeCatalog.claude.label, 'claude-agent-acp'),
  antigravity: () => ({ label: runtimeCatalog.antigravity.label, command: process.env.AETHRALIVE_AGY_PATH || 'agy', args: ['acp'] }),
  acp(): Launch {
    let argv: unknown;
    try { argv = JSON.parse(process.env.AETHRALIVE_ACP_COMMAND || 'null'); } catch {}
    if (!Array.isArray(argv) || !argv[0] || !argv.every(v => typeof v === 'string')) {
      throw new Error('Set AETHRALIVE_ACP_COMMAND to a JSON array of executable and arguments.');
    }
    return { label: runtimeCatalog.acp.label, command: argv[0], args: argv.slice(1) };
  },
} satisfies Record<Exclude<RuntimeId, 'opencode'>, () => Launch>;

export async function launchAcp(spec: Launch, signal?: AbortSignal) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...spec.env };
  for (const key of Object.keys(env)) {
    if (/^(TELEGRAM_|AETHRALIVE_|CONVEX_|VDO_|ADMIN_USER_ID$)/i.test(key)) delete env[key];
  }
  // Runtime subprocesses can load the same global MCP config as the desktop host.
  env.AETHRALIVE_BRIDGE_CHILD = '1';
  const child = spawn(spec.command, spec.args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const startup = new Promise<never>((_, reject) => child.once('error', () =>
    reject(new Error('Cannot start ' + spec.label + '. Check its executable and PATH.'))));
  child.stdin.on('error', () => {}); // A failed launch can close stdin before initialize.
  const stream = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
  const adapter = new AcpAdapter(spec.label, app => app.connect(stream), process.cwd(), () => {
    child.stdin.end();
    setTimeout(() => { if (child.exitCode === null) child.kill(); }, 1500).unref();
  });
  try {
    await Promise.race([startup, adapter.initialize(signal)]);
    return adapter;
  } catch (error) { adapter.close(); throw error; }
}

const deadline = (signal?: AbortSignal) => ({
  cancellationSignal: AbortSignal.any([AbortSignal.timeout(45000), ...(signal ? [signal] : [])]),
  stopWaitingOnCancel: true,
});
type Session = Awaited<ReturnType<AgentAdapter['sessions']>>[number];
type Snapshot = { commands: acp.AvailableCommand[]; options: acp.SessionConfigOption[] };

/** One ACP connection, scoped to the launch directory. Session loads may replay
 * a transcript. Only publish output belonging to a turn started here. */
export class AcpAdapter implements AgentAdapter {
  private readonly connection: acp.ClientConnection;
  private readonly events = new EventEmitter();
  private readonly chats = new Map<string, Session>();
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly loaded = new Set<string>();
  private readonly created = new Map<string, 'copy' | 'new'>();
  private caps: acp.AgentCapabilities = {};
  private running?: string;
  private block = '';
  private active = '';
  private readonly ui = new AcpControls(this);
  private closed = false;
  constructor(readonly label: string, connect: (app: acp.ClientApp) => acp.ClientConnection, readonly cwd: string, private readonly dispose = () => {}) {
    const app = acp.client({ name: 'aethralive' })
      .onNotification('session/update', ({ params }) => this.update(params))
      .onRequest('session/request_permission', ({ params, signal }) => {
        if (params.sessionId !== this.active || !this.running) return { outcome: { outcome: 'cancelled' as const } };
        return this.ui.ask(params, signal);
      });
    this.connection = connect(app);
    this.connection.closed.then(() => this.close()).catch(() => this.close());
  }
  get disconnected() { return this.connection.signal; }
  private get agent() { return this.connection.agent; }
  get session() { return this.active; }
  get telegramMode() { return this.created.get(this.active); }
  get snapshot() { return this.state(this.active); }
  get canFork() { return !!this.caps.sessionCapabilities?.fork; }
  busy() { return !!this.running; }
  features() { return this.ui.features(); }
  details() { return this.ui.details(); }
  control(id: string, input: string, signal: AbortSignal) {
    if (id !== this.active || signal.aborted) throw new Error('Session changed. Open /menu again.');
    return this.ui.control(input);
  }
  private state(id: string): Snapshot {
    if (!this.snapshots.has(id)) this.snapshots.set(id, { commands: [], options: [] });
    return this.snapshots.get(id)!;
  }
  async initialize(signal?: AbortSignal) {
    try {
      const info = await this.agent.request('initialize', {
        protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'aethralive', version: '0.4.0' },
      }, deadline(signal));
      if (info.protocolVersion !== 1) throw new Error();
      this.caps = info.agentCapabilities ?? {};
    } catch { throw new Error(this.label + ' could not initialize ACP v1. Check installation and sign in locally.'); }
  }
  async sessions() {
    const caps = this.caps.sessionCapabilities;
    if (caps?.list && (this.caps.loadSession || caps.resume || caps.fork)) {
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const result: acp.ListSessionsResponse = await this.agent.request('session/list', { cwd: this.cwd, cursor }, deadline());
        for (const s of result.sessions) {
          if (s.archived || !s.sessionId || s.sessionId.length > 200 || !sameDirectory(s.cwd, this.cwd)) continue;
          this.chats.set(s.sessionId, { id: s.sessionId, name: s.title?.trim() || s.sessionId, directory: s.cwd, updated: Date.parse(s.updatedAt ?? '') || 0 });
          seen.add(s.sessionId);
        }
        cursor = result.nextCursor || undefined;
      } while (cursor);
      for (const id of this.chats.keys()) if (!seen.has(id) && !this.loaded.has(id)) this.chats.delete(id);
    }
    return [...this.chats.values()].sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
  }
  async create(fork = false) {
    return this.createFrom(fork ? this.active : undefined);
  }
  private async createFrom(source?: string) {
    if (this.running) throw new Error('Wait for this run to finish or use /stop.');
    if (source !== undefined && (!this.canFork || !this.chats.has(source))) throw new Error('Cannot copy this chat.');
    const args = { cwd: this.cwd, mcpServers: [] };
    const info = source !== undefined
      ? await this.agent.request<acp.ForkSessionResponse, acp.ForkSessionRequest>('session/fork', { ...args, sessionId: source }, deadline())
      : await this.agent.request<acp.NewSessionResponse, acp.NewSessionRequest>('session/new', args, deadline());
    const id = info.sessionId;
    if (!id || id.length > 200 || this.chats.has(id)) throw new Error('Agent did not return a separate session.');
    this.created.set(id, source !== undefined ? 'copy' : 'new');
    this.chats.set(id, { id, name: source !== undefined ? 'Fork' : 'New chat', directory: this.cwd, updated: Date.now() });
    this.loaded.add(id);
    if (info.configOptions) this.state(id).options = info.configOptions;
    return id;
  }
  /** Loading a desktop session can transfer its ownership even when the
   * request succeeds. Only activate chats created by this ACP connection. */
  async selectForTelegram(id: string, allowNew: boolean) {
    if (this.running) throw new Error('Wait for this run to finish or use /stop.');
    if (!this.chats.has(id)) throw new Error('Session unavailable. Refresh /sessions.');
    if (!this.created.has(id)) {
      try { id = await this.createFrom(id); }
      catch {
        if (!allowNew || this.disconnected.aborted) {
          throw new Error('Cannot copy this chat safely. The desktop chat was left alone. Choose another chat in /sessions or use /new.');
        }
        id = await this.create();
      }
    }
    // createFrom records the new id as loaded. No load/resume of the source.
    await this.select(id);
    return id;
  }
  async select(id: string) {
    if (this.running) throw new Error('Wait for this run to finish or use /stop.');
    if (!this.chats.has(id)) throw new Error('Session unavailable. Refresh /sessions.');
    if (!this.loaded.has(id)) {
      const args = { sessionId: id, cwd: this.cwd, mcpServers: [] };
      const info = await (this.caps.sessionCapabilities?.resume
        ? this.agent.request<acp.ResumeSessionResponse, acp.ResumeSessionRequest>('session/resume', args, deadline())
        : this.agent.request<acp.LoadSessionResponse, acp.LoadSessionRequest>('session/load', args, deadline())
      ).catch(error => {
        if (/in use by another|already in use|session is locked/i.test(String(error))) {
          throw new Error('That chat is open in another client. Close it there or choose another chat with /sessions. On startup, use --select-session or --new.');
        }
        throw new Error('Cannot resume this chat. Check your local sign-in and choose another session.');
      });
      if (info?.configOptions) this.state(id).options = info.configOptions;
      this.loaded.add(id);
    }
    this.active = id;
    this.ui.reset();
  }
  async setModel(configId: string, value: string) {
    const result = await this.agent.request('session/set_config_option', { sessionId: this.active, configId, value }, deadline());
    this.snapshot.options = result.configOptions;
  }
  async *watch(id: string, signal: AbortSignal, onReady?: () => void) {
    const events = on(this.events, 'event', { signal });
    onReady?.();
    try {
      for await (const [event] of events) if (event.activity.session === id) yield event as RawEvent;
    } catch (error) { if (!signal.aborted) throw error; }
  }
  private emit(event: Omit<Activity, 'session' | 'agent'>) {
    this.events.emit('event', { type: 'activity', created: Date.now(), activity: { ...event, session: this.active, agent: this.label, root: true } });
  }
  status(state: string, text?: string) { this.emit({ kind: 'status', id: this.running ?? 'session', state, text }); }
  private update({ sessionId, update: u }: acp.SessionNotification) {
    if (u.sessionUpdate === 'available_commands_update') {
      this.state(sessionId).commands = u.availableCommands.filter(c => c.name && !/[\s/\x00-\x1f]/.test(c.name));
      return;
    }
    if (u.sessionUpdate === 'config_option_update') { this.state(sessionId).options = u.configOptions; return; }
    if (u.sessionUpdate === 'session_info_update') {
      const chat = this.chats.get(sessionId);
      if (chat && u.title) chat.name = u.title;
      return;
    }
    if (sessionId !== this.active || !this.running) return;
    if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
      this.block ||= randomUUID();
      this.emit({ kind: 'text', id: this.running + ':' + (u.messageId || this.block), phase: 'delta', text: u.content.text });
    } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      this.block = '';
      const text = u.content?.map(c => c.type === 'content' && c.content.type === 'text' ? c.content.text :
        c.type === 'diff' ? [c.path, c.newText].join('\n') : '').filter(Boolean).join('\n');
      const state = u.status === 'completed' ? 'Completed' : u.status === 'failed' ? 'Failed' : 'Running';
      // ACP updates often omit the name. Preserve the original card title.
      const name = u.name || u.kind;
      this.emit({ kind: 'tool', id: this.running + ':' + u.toolCallId, title: name?.slice(0, 100), input: u.title || undefined, state, text });
    } else if (u.sessionUpdate === 'notice') {
      this.emit({ kind: 'notice', id: randomUUID(), title: u.title, text: u.description ?? undefined });
    }
  }
  async prompt(id: string, text: string, signal?: AbortSignal) {
    if (signal?.aborted || id !== this.active || !id || this.disconnected.aborted) throw new Error('Session unavailable. Check /status.');
    if (this.running) throw new Error('A run is active. Wait for it to finish or use /stop, then resend.');
    const input = this.ui.prepare(text);
    this.running = randomUUID();
    this.block = '';
    this.status('Running');
    // ACP responds only when the turn ends. Keep polling for /stop and approvals.
    void this.agent.request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: input }] })
      .then(({ stopReason }) => {
        if (stopReason === 'end_turn') this.status('Completed');
        else if (stopReason === 'cancelled') this.status('Stopped');
        else this.status('Failed', 'Agent stopped: ' + stopReason);
      }, () => this.status('Failed', this.label + ' could not finish this task. Check the local agent and sign-in.'))
      .finally(() => { this.running = undefined; this.ui.clearRequests(); });
  }
  async stop() {
    if (this.running) {
      await this.agent.notify('session/cancel', { sessionId: this.active });
      this.ui.clearRequests();
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.ui.reset();
    this.connection.close();
    this.dispose();
  }
}

function sameDirectory(a: string, b: string) {
  const normalize = (s: string) => process.platform === 'win32' ? resolve(s).toLowerCase() : resolve(s);
  return normalize(a) === normalize(b);
}
