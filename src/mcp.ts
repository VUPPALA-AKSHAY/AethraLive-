import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { remoteAgents, runtimeCatalog } from './catalog.js';
import { ApiError, request } from './relay-client.js';

export type McpWatch = {
  agent: string; session?: string; fresh?: boolean; signal: AbortSignal; dashboard: boolean;
  config: { relay: string; credential: string; device: string };
  status?: () => { agent: string; session: string; paused: boolean };
  fallback?: boolean;
};
type Options = {
  relay: string; home: string; name: string; agent?: string; session?: string; fresh?: boolean;
  watch: (input: McpWatch, directory: string) => Promise<void>;
};
type Pair = { poll: string; credential: string; url: string; expires: number; mcp: true };
type Connection = {
  abort: AbortController; agent: string; pair?: Pair; watcher?: McpWatch; done?: Promise<void>;
  revoked?: boolean; revoking?: Promise<void>;
};
const result = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], isError });

/** One stdio client owns exactly one temporary Telegram device. No background
 * process, global watcher lock, permanent config or second command consumer. */
export async function serveMcp(options: Options) {
  const server = new McpServer({ name: 'aethralive', version: '0.4.0' });
  const { relay, home } = options;
  let current: Connection | undefined;
  let last = 'Disconnected. Call aethralive_setup to connect Telegram.';
  let closing = false;

  async function revoke(c: Connection) {
    if (!c.pair) return;
    const path = c.watcher ? '/device' : '/pairings';
    const token = c.watcher ? c.pair.credential : c.pair.poll;
    try {
      await request(relay, path, 'DELETE', token, undefined, AbortSignal.timeout(3500));
      c.revoked = true;
    } catch (e) { c.revoked = e instanceof ApiError && e.status === 401; }
  }

  async function follow(c: Connection, pair: Pair) {
    const { signal } = c.abort;
    while (!signal.aborted && Date.now() < pair.expires) {
      let state;
      try { state = await request(relay, '/pairings/status', 'GET', pair.poll, undefined, signal); }
      catch (error) {
        if (signal.aborted || (error instanceof ApiError && error.status < 500 && error.status !== 429)) throw error;
        await delay(2000, undefined, { signal });
        continue;
      }
      if (signal.aborted) return;
      if (!state.paired) { await delay(1000, undefined, { signal }); continue; }
      const watcher: McpWatch = {
        config: { relay, credential: pair.credential, device: state.device },
        agent: c.agent, signal, session: options.session, fresh: options.fresh, dashboard: state.dashboard !== false,
      };
      c.watcher = watcher;
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const directory = mkdtempSync(join(home, 'mcp-'));
      try { await options.watch(watcher, directory); }
      finally {
        if (dirname(resolve(directory)) === resolve(home)) rmSync(directory, { recursive: true, force: true });
      }
      return;
    }
    last = 'The link expired. Call aethralive_setup for a new link.';
  }

  async function disconnect() {
    const c = current;
    if (!c) return result('Already disconnected.');
    c.abort.abort();
    c.revoking ??= revoke(c);
    await c.done;
    return c.revoked === false
      ? result('Watcher stopped. Relay cancellation was unreachable. Active access expires within two minutes. Do not use an outstanding link.', true)
      : result('Disconnected from Telegram. Other devices are unchanged.');
  }

  server.registerTool('aethralive_setup', {
    description: 'When the user asks to connect Telegram, start a temporary AethraLive connection. Choose the current coding agent. Show the private link only to this user. They must tap Start themselves. Never open, forward or log the link.',
    inputSchema: { agent: z.enum(remoteAgents).optional().describe('The coding agent for this project. Defaults to the recognized MCP client.') },
  }, async ({ agent }, extra) => {
    if (closing) return result('The MCP client is closing.', true);
    const client = server.server.getClientVersion()?.name.toLowerCase() ?? '';
    const selected = options.agent ?? agent ?? remoteAgents.find(id => id !== 'acp' && client.includes(id));
    if (!selected || !Object.hasOwn(runtimeCatalog, selected)) return result('Choose an agent: ' + remoteAgents.join(', '), true);
    if (options.fresh && (options.session || selected === 'opencode')) return result('--new requires an ACP agent and cannot be combined with --session.', true);
    if (current) return result('Setup already active for ' + current.agent + '. Check aethralive_status or disconnect before starting again.');
    const c: Connection = { abort: new AbortController(), agent: selected };
    current = c;
    const ready = Promise.withResolvers<ReturnType<typeof result>>();
    c.done = (async () => {
      try {
        const pair: Pair = await request(relay, '/pairings', 'POST', undefined,
          { name: ('MCP ' + selected + ' - ' + options.name).slice(0, 100), mcp: true },
          AbortSignal.any([c.abort.signal, extra.signal]));
        if (!pair.mcp) {
          ready.resolve(result('This relay needs the AethraLive MCP update before setup can continue.', true));
          return;
        }
        c.pair = pair;
        if (!/^https:\/\/t\.me\/\w{5,32}\?start=[\w-]{43}$/.test(pair.url) || !pair.poll || !pair.credential || !Number.isFinite(pair.expires)) throw new Error();
        if (c.abort.signal.aborted || extra.signal.aborted) return;
        ready.resolve(result('Open this private link and tap Start to allow Telegram to control ' + selected +
          ' on this laptop. It expires in 10 minutes. Never share it.\n[Connect AethraLive to Telegram](' + pair.url + ')\nKeep this MCP connection open. Use /pause and /continue in Telegram.'));
        await follow(c, pair);
      } catch (error) {
        if (!c.abort.signal.aborted) {
          last = error instanceof ApiError && [401, 410].includes(error.status)
            ? 'Pairing expired or revoked. Run setup again.'
            : c.watcher ? 'Watcher could not continue. Check the local agent, project directory, sign-in and session availability, then run setup again.'
            : 'Could not connect to the AethraLive relay. Check the relay and try setup again.';
        }
      } finally {
        ready.resolve(result('Setup stopped. Check aethralive_status.', true));
        await (c.revoking ??= revoke(c));
        if (c.abort.signal.aborted) last = 'Disconnected.';
        if (current === c) current = undefined;
      }
    })();
    return ready.promise;
  });
  server.registerTool('aethralive_status', {
    description: 'Check pairing, agent, session and pause state for this connection only.',
    annotations: { readOnlyHint: true },
  }, async () => {
    if (!current) return result(last);
    if (current.abort.signal.aborted) return result('Disconnecting.');
    const state = current.watcher?.status?.();
    return result(state ? JSON.stringify({ connected: true, ...state, newChatDueToLock: !!current.watcher?.fallback })
      : current.watcher ? 'Paired. Starting watcher.' : 'Waiting for Telegram Start.');
  });
  server.registerTool('aethralive_disconnect', {
    description: 'Cancel pending setup or disconnect just this MCP connection from Telegram.',
  }, disconnect);

  const transport = new StdioServerTransport();
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void disconnect().finally(() => server.close());
  };
  process.stdin.once('end', shutdown);
  process.stdin.once('close', shutdown);
  process.stdout.once('error', shutdown);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  server.server.onclose = shutdown;
  await server.connect(transport);
}
