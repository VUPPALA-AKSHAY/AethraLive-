#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { hostname, homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import QRCode from 'qrcode';
import { Journal, readJson, saveJson } from './local.js';
import { agentAdapter, AGENTS, RUNTIMES, CodexConnectionError } from './agents.js';
import type { AgentAdapter } from './adapter.js';
import { runtimeCatalog, type ControlId } from './catalog.js';
import { terminalChat as startTerminal } from './terminal-chat.js';
import { AgentView, menuPage, panelCommand, panelKey } from './telegram-ui.js';
import { CommandBrowser, discovery } from './command-browser.js';
import { LiveQueue, projectPath, resumeChat } from './lifecycle.js';
import { ghostOn, ghostOff, ghostStatus, handleGhost } from './ghost.js';
import { installTasks, removeTasks, taskStatus } from './ghost-tasks.js';
import { handleScreen, runScreenStandalone } from './screen.js';
import { resolveLiveConfig, handleLive, liveStartupLine, launchHostCapture, stopHostCapture } from './live.js';
import type { Action } from './protocol.js';
import { printBanner } from './banner.js';
import { cleanUi } from './display.js';
import { resumeCommand } from './pairing.js';
import { activityFor } from './activity.js';

import { ApiError, request, secureRelay } from './relay-client.js';
import type { McpWatch } from './mcp.js';
const defaultRelay = 'https://standing-armadillo-358.convex.site';
type Config = { relay: string; credential: string; device: string; journal: string; session?: string; agent?: string; botUrl?: string; sessions?: Record<string, string>; observe?: boolean };
async function main(args = process.argv.slice(2), mcp?: McpWatch): Promise<void> {
  // stdout belongs exclusively to the protocol transport in MCP mode.
  const log = mcp ? () => {} : console.log;
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    cwd: { type: 'string' }, observe: { type: 'boolean' }, new: { type: 'boolean' }, 'claude-channel': { type: 'boolean' },
    relay: { type: 'string' }, session: { type: 'string' }, 'select-session': { type: 'boolean' }, 'opencode-url': { type: 'string' }, agent: { type: 'string' }, events: { type: 'string' }, name: { type: 'string' }, home: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) { log('aethralive [connect|status|stop|unpair|agents|ghost|screen|mcp|claude|antigravity] [--agent ' + AGENTS.join('|') + '] [--observe] [--new] [--events FILE] [--relay URL] [--session ID] [--select-session] [--home DIR] [--cwd PROJECT]\nRun without a command to pair by QR/code, then resume the last session automatically. Use connect to pair without an agent. Use claude to open Claude Code with the AethraLive development channel. Use antigravity for one shared terminal and Telegram chat. Node.js 24+ required.'); return; }
  const command = positionals[0] ?? 'watch';
  if (values.cwd) process.chdir(resolve(values.cwd));
  if (command === 'claude') {
    const { launchClaudeChannel } = await import('./claude-channel.js');
    return launchClaudeChannel(values);
  }
  const terminal = command === 'antigravity';
  if (command === 'mcp' || terminal) {
    const { serveMcp } = await import('./mcp.js');
    return serveMcp({
      relay: secureRelay(values.relay ?? process.env.AETHRALIVE_RELAY ?? defaultRelay),
      name: values.name ?? hostname(), home: resolve(values.home ?? process.env.AETHRALIVE_HOME ?? join(homedir(), '.aethralive')),
      terminal, agent: terminal ? 'antigravity' : values.agent, session: values.session,
      fresh: terminal ? !values.session : values.new, claudeChannel: values['claude-channel'],
      prepare: (agent, signal) => agentAdapter(agent, { url: values['opencode-url'], signal, project: process.cwd(), fresh: values.new }),
      watch: (input, directory) => main(['watch', '--home', directory, '--agent', input.agent,
        ...(input.session ? ['--session', input.session] : []), ...(input.fresh ? ['--new'] : []),
        ...(values['opencode-url'] ? ['--opencode-url', values['opencode-url']] : [])], input),
    });
  }
  if (!mcp && (command === 'watch' || command === 'connect')) printBanner();
  if (command === 'agents') { log(AGENTS.join('\n')); return; }
  if (!['watch', 'connect', 'status', 'stop', 'unpair', 'ghost', 'screen'].includes(command)) throw new Error(`Unknown command: ${command}`);
  const directory = resolve(values.home ?? process.env.AETHRALIVE_HOME ?? join(homedir(), '.aethralive'));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const configPath = join(directory, 'config.json'), lockPath = join(directory, 'watcher.json');
  const pairingPath = join(directory, 'pending-pairing.json');
  let config: Config | undefined = mcp ? { ...mcp.config, journal: 'history' } : readJson<Config | undefined>(configPath, undefined);
  const resumePath = join(directory, 'resume.json');
  const remember = (c: Config) => { if (!mcp && c.session && c.agent) saveJson(resumePath, { session: c.session, agent: c.agent, sessions: c.sessions, observe: c.observe }); };
  if (config) remember(config);
  const previous = readJson<{ session?: string; agent?: string }>(resumePath, {});
  let lock = readJson<{ pid: number; instance: string } | undefined>(lockPath, undefined);
  let running = false;
  if (lock) { try { process.kill(lock.pid, 0); running = true; } catch (error: any) { running = error.code === 'EPERM'; } }
  if (command === 'status') {
    let pending = 0;
    if (config) {
      const journalDir = join(directory, config.journal), eventPath = join(journalDir, 'events.jsonl');
      const count = existsSync(eventPath) ? readFileSync(eventPath, 'utf8').split('\n').length - 1 : 0;
      pending = count - readJson(join(journalDir, 'checkpoint.json'), { next: 0 }).next;
    }
    log(JSON.stringify({ paired: Boolean(config), running, agent: config?.agent, session: config?.session, pending }, null, 2)); return;
  }
  if (command === 'stop') {
    if (running) { writeFileSync(join(directory, `stop-${lock!.instance}`), 'stop'); log('Stop requested.'); }
    else log('No watcher is running.'); return;
  }
  if (command === 'ghost') {
    const action = (positionals[1] ?? 'status').toLowerCase();
    if (!['on', 'off', 'status', 'install', 'remove'].includes(action)) throw new Error(`Unknown ghost action: ${action}. Use on, off, status, install or remove.`);
    if (action === 'install') log(await installTasks(directory));
    else if (action === 'remove') log(await removeTasks());
    else if (action === 'status') log(`${await ghostStatus(directory)}\n${await taskStatus()}`);
    else {
      const context = { home: directory, pid: running && lock ? lock.pid : process.pid, instance: lock?.instance ?? 'manual' };
      log(action === 'on' ? await ghostOn(directory, context) : await ghostOff(directory));
    }
    return;
  }
  if (command === 'screen') {
    if (!config) throw new Error('Pair with Telegram first: run aethralive or aethralive connect.');
    const signal = new AbortController();
    process.once('SIGINT', () => signal.abort());
    process.once('SIGTERM', () => signal.abort());
    try {
      const status = await runScreenStandalone(directory, config.relay, config.credential, signal.signal);
      log(`Live view ended after ${status.frames} frames.`);
    } catch (error) {
      if (!(error instanceof Error && /Stopped|aborted/i.test(error.message))) throw error;
      log('Live view stopped.');
    }
    return;
  }
  if ((command === 'connect' || command === 'watch') && running) {
    if (!config) {
      const pending = readJson<{ url: string; code?: string; expires: number } | undefined>(pairingPath, undefined);
      if (pending && pending.expires > Date.now()) {
        log(await QRCode.toString(pending.url, { type: 'terminal', small: true }));
        log(`Pairing is waiting in your original terminal.\n${pending.url}\n${pending.code ? 'Send this code to the bot: ' + pending.code : 'Scan the QR and tap Start.'}`); return;
      }
      throw new Error('Pairing is already waiting in the original terminal. Use its QR code or link.');
    }
    let restart = false;
    try {
      const device = await request(config.relay, '/device', 'GET', config.credential);
      if (values.agent && values.agent !== config.agent) {
        log('Watcher already running. Use /runtimes in Telegram, or run aethralive stop before changing agents locally.');
        return;
      }
      if (config.session || command === 'connect') {
        log(`Already connected to Telegram. Your watcher keeps running.\n${device.botUrl ?? config.botUrl ?? 'Open your paired bot in Telegram.'}\nSend /start in Telegram to check its status. No new QR is needed.`);
        return;
      }
      restart = true; log('Finishing setup: replacing the watcher waiting for a session selection.');
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) throw error;
      restart = true;
    }
    if (restart) {
      // Ask our existing watcher to exit; never kill an arbitrary PID from a stale lock.
      writeFileSync(join(directory, `stop-${lock!.instance}`), 'stop');
      for (let i = 0; i < 40 && existsSync(lockPath); i++) await delay(250);
      if (existsSync(lockPath)) throw new Error('The revoked watcher is still shutting down. Retry npx aethralive in a few seconds.');
      running = false; lock = undefined;
    }
  }
  if (running) throw new Error('A watcher is already running. Use aethralive stop first.');
  if (lock) unlinkSync(lockPath);
  if (command === 'unpair') {
    if (config) { await request(config.relay, '/device', 'DELETE', config.credential).catch(error => { if (!(error instanceof ApiError && error.status === 401)) throw error; }); unlinkSync(configPath); }
    log('Unpaired. Local activity history remains on this laptop.'); return;
  }
  const instance = randomUUID();
  const fd = openSync(lockPath, 'wx', 0o600); writeFileSync(fd, JSON.stringify({ pid: process.pid, instance })); closeSync(fd);
  const stopPath = join(directory, `stop-${instance}`);
  const abort = new AbortController();
  let current: AgentAdapter | undefined;
  const stop = () => { abort.abort(); if (mcp) current?.close?.(); };
  if (mcp) {
    mcp.signal.addEventListener('abort', stop, { once: true });
    if (mcp.signal.aborted) stop();
  } else { process.once('SIGINT', stop); process.once('SIGTERM', stop); }
  const timer = setInterval(() => { if (existsSync(stopPath)) stop(); }, 250);
  let dashboard = true;
  try {
    if (mcp) dashboard = mcp.dashboard;
    if (config && values.relay && secureRelay(values.relay) !== config.relay) throw new Error('Unpair before switching relays.');
    const savedRelay = config?.relay;
    if (config && !mcp) {
      try { const device = await request(config.relay, '/device', 'GET', config.credential, undefined, abort.signal); config.botUrl = device.botUrl ?? config.botUrl; dashboard = device.dashboard !== false; }
      catch (error) { if (error instanceof ApiError && error.status === 401) { unlinkSync(configPath); config = undefined; log('Previous access was revoked. Create a new connection below; your last session is saved.'); } else throw error; }
      if (config) log('Telegram is already paired. No new QR is needed; resuming your session.');
    }
    while (!mcp && !config && !abort.signal.aborted) {
      const relay = secureRelay(values.relay ?? savedRelay ?? process.env.AETHRALIVE_RELAY ?? defaultRelay);
      const pairing = await request(relay, '/pairings', 'POST', undefined, { name: values.name ?? hostname() }, abort.signal);
      const qrPath = join(directory, 'pairing.png');
      saveJson(pairingPath, { url: pairing.url, code: pairing.code, expires: pairing.expires });
      await QRCode.toFile(qrPath, pairing.url, { width: 360, margin: 2 });
      log('\nConnect AethraLive to Telegram\n');
      log(await QRCode.toString(pairing.url, { type: 'terminal', small: true }));
      log(`Scan the QR above, or open this Telegram link:\n${pairing.url}\n\nQR image: ${qrPath}\nTap Start in Telegram to finish. This code expires in 10 minutes.\nIf the link does not open, find the bot in Telegram and send:\n/start ${pairing.token}`);
      if (pairing.code) log(`\nNo link needed: open @${new URL(pairing.url).pathname.slice(1)} in Telegram and send this code:\n\n  ${pairing.code}\n\nWaiting for you to pair. Keep this terminal open.\n`);
      while (!abort.signal.aborted) {
        let result;
        try { result = await request(relay, '/pairings/status', 'GET', pairing.poll, undefined, abort.signal); }
        catch (error) {
          if (error instanceof ApiError && error.status === 410) { log('Code expired or revoked. Generating a fresh QR and code...'); break; }
          if (abort.signal.aborted) throw error;
          log('Waiting for relay connection; your pairing code is still shown above.');
          await delay(2000, undefined, { signal: abort.signal }); continue;
        }
        if (result.paired) {
          dashboard = result.dashboard !== false;
          const bot = new URL(pairing.url); bot.search = '';
          config = { relay, credential: pairing.credential, device: result.device, journal: `history-${randomUUID()}`, botUrl: bot.toString(), ...previous };
          saveJson(configPath, config);
          if (existsSync(qrPath)) unlinkSync(qrPath);
          if (existsSync(pairingPath)) unlinkSync(pairingPath);
          log('Telegram connected successfully.'); break;
        }
        await delay(1000, undefined, { signal: abort.signal });
      }
    }
    if (!config || abort.signal.aborted) return;
    if (command === 'connect') {
      log(`Connected to Telegram.\n${config.botUrl ?? 'Open your paired bot in Telegram.'}\nRun aethralive when your agent is ready to start monitoring.`);
      return;
    }
    let agent = values.agent ?? config.agent ?? 'opencode';
    const observe = values.observe || (!values.agent && agent === 'codex' && config.observe !== false);
    abort.signal.throwIfAborted();
    const project = mcp ? process.cwd() : undefined;
    const openAgent = async (name: string, fresh = false, session?: string) => {
      if (name === 'claude' && mcp?.sharedClaude && !fresh) return mcp.sharedClaude();
      return agentAdapter(name, { url: values['opencode-url'], events: values.events, session, observe, signal: abort.signal, project, fresh });
    };
    let adapter = mcp?.prepared ?? await openAgent(agent, values.new, values.session);
    current = adapter;
    abort.signal.throwIfAborted();
    const listed = values.new ? [] : await adapter.sessions(abort.signal);
    const sessions = mcp && !values.session ? listed.filter(s => !s.parent && s.directory && projectPath(s.directory) === projectPath(process.cwd())) : listed;
    abort.signal.throwIfAborted();
    let session = values.session;
    const hostThread = (name: string, target: AgentAdapter, chats: typeof listed) =>
      name === 'codex' && target.telegramMode === 'shared' ? chats.find(chat => chat.id === process.env.CODEX_THREAD_ID)?.id : undefined;
    if (!session && !values['select-session']) session = hostThread(agent, adapter, sessions);
    if (session && !sessions.some(s => s.id === session)) throw new Error(`Selected session was not found for ${agent}.`);
    // A previous Codex selection may be an inactive thread from an old bridge.
    // Follow the host or the most recent project chat unless the user pins one.
    const saved = agent === 'codex' && adapter.telegramMode === 'shared' ? undefined
      : config.agent === agent ? config.session : config.sessions?.[agent];
    if (values.new) {
      if (session || values['select-session'] || !adapter.create) throw new Error('Use --new alone with an ACP agent.');
      session = await adapter.create();
    }
    if (!session && !values['select-session'] && saved && sessions.some(s => s.id === saved)) {
      session = saved; log(`Resuming your last session: ${sessions.find(s => s.id === session)!.name}`);
    }
    if (!session && !sessions.length && adapter.create) session = await adapter.create();
    if (!session) {
      if (!sessions.length) throw new Error(`No ${agent} sessions found. Start your agent first; Telegram pairing has been saved.`);
      if (sessions.length === 1) session = sessions[0].id;
      else if (!values['select-session']) {
        const roots = sessions.filter(s => !s.parent);
        const here = roots.filter(s => s.directory && projectPath(s.directory) === projectPath(process.cwd()));
        const candidates = here.length ? here : roots.length ? roots : sessions;
        session = [...candidates].sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0))[0].id;
        log(`Selected recent session: ${sessions.find(s => s.id === session)!.name}\nUse /sessions in Telegram to change chats, or --select-session for the terminal picker.`);
      }
      else {
        if (!process.stdin.isTTY) throw new Error('Multiple sessions found. Pass --session ID. Telegram pairing has been saved.');
        sessions.forEach((s, i) => log(`${i + 1}. ${s.name} (${s.id})`));
        const input = createInterface({ input: process.stdin, output: process.stdout });
        try { const answer = await input.question('Session number: ', { signal: abort.signal }); session = sessions[Number(answer) - 1]?.id; } finally { input.close(); }
        if (!session) throw new Error('Invalid session selection.');
      }
    }
    abort.signal.throwIfAborted();
    const active = config;
    const displayPath = join(directory, 'display.json');
    const display = readJson(displayPath, { columns: 2, cards: true });
    let agentWorking = false;
    const activate = async (target: AgentAdapter, id: string, allowNew: boolean) =>
      await target.select?.(id, allowNew) ?? id;
    const hasTerminal = () => !!mcp?.terminal || (!mcp && agent === 'antigravity' && process.stdin.isTTY);
    const sessionMode = () => hasTerminal() ? 'shared' as const : adapter.telegramMode ?? 'shared';
    const telegramDetail = () => sessionMode() === 'shared' ? '' : adapter.telegramMode === 'copy'
      ? 'Telegram is using a copy of the chat. Your laptop chat stays separate. '
      : 'Telegram is using a new chat in this project without earlier messages. ';
    session = await activate(adapter, session!, !values.session && !values['select-session']);
    abort.signal.throwIfAborted();
    const saveSelection = (id: string) => {
      active.session = id; active.agent = agent; active.observe = !adapter.prompt;
      if (mcp) { mcp.agent = agent; mcp.session = id; mcp.fresh = false; }
      active.sessions = { ...active.sessions, [agent]: id };
      if (!mcp) { saveJson(configPath, active); remember(active); }
    };
    saveSelection(session!);
    const journal = new Journal(join(directory, active.journal));
    const live = new LiveQueue(journal, session!);
    if (mcp?.pausedAt !== undefined) live.pausedAt = mcp.pausedAt;
    const setPaused = async (paused: boolean) => {
      if (paused) {
        adapter.onPause?.();
        live.setPaused(true);
        if (mcp) mcp.pausedAt = live.pausedAt;
        await mcp?.rememberPause?.(true);
      } else {
        await mcp?.rememberPause?.(false);
        live.setPaused(false);
        if (mcp) { mcp.pausedAt = undefined; mcp.resumedHandoff = false; }
      }
    };
    let syncedEpoch: number | undefined;
    let syncing: Promise<void> | undefined;
    const syncEpoch = async () => {
      // A chat switch, pause and interrupted turn can all invalidate delivery
      // together. Never let a slower, older /stream write race the new epoch.
      while (syncedEpoch !== live.epoch) {
        const epoch = live.epoch;
        syncing ??= request(active.relay, '/stream', 'POST', active.credential, { epoch }, abort.signal)
          .then(() => {
            syncedEpoch = epoch;
            if (mcp) { mcp.epoch = epoch; mcp.pausedAt = live.pausedAt; }
          }).finally(() => { syncing = undefined; });
        await syncing;
      }
    };
    await syncEpoch();
    const connected = () => live.receive({ type: 'activity', created: Date.now(), activity: { agent: adapter.label, session: live.root, kind: 'status', id: 'connected', state: 'Connected' } });
    if (!mcp) connected();
    log(adapter.label + (adapter.prompt ? ' · Telegram controls enabled' : ' · Observation only'));
    log(`Streaming ${session}. Press Ctrl+C to stop. Activity remains queued locally during relay outages.`);
    try { log(liveStartupLine(resolveLiveConfig(directory))); } catch { /* Live share config is optional. */ }
    let fatal: unknown;
    let activeSession = session!;
    let turn = new AbortController();
    const attachTerminal = () => hasTerminal() ? startTerminal(
      () => ({ adapter, session: activeSession }), AbortSignal.any([abort.signal, turn.signal]), mcp?.terminal ?? stop,
    ) : undefined;
    let terminalChat = attachTerminal();
    const fileOnly = !adapter.prompt && !adapter.control;
    let legacyMenu = false;
    const features = (): ControlId[] | undefined => {
      const ids: ControlId[] = adapter.features?.().filter(id => (dashboard || id !== 'screen') && (!mcp?.terminal || id !== 'runtimes')) ?? [];
      if (adapter.desktop) ids.push('history', 'copy');
      if (fileOnly && agent === 'codex' && !values.events) ids.push('sessions');
      if (!legacyMenu) ids.unshift(live.pausedAt === undefined ? 'pause' : 'continue');
      return ids;
    };
    let view = new AgentView();
    let browser = new CommandBrowser();
    let panels = false, widgets = false, lastPanel = '', token = '', nextPanel = 0;
    const currentView = () => view.render({
      label: adapter.label, project: mcp ? basename(process.cwd()) : undefined,
      features: features() ?? [], details: adapter.details?.(), readOnly: fileOnly,
      mode: mcp || adapter.telegramMode ? sessionMode() : undefined, connectionHint: adapter.connectionHint?.(),
      paused: live.pausedAt !== undefined, busy: adapter.busy?.() || agentWorking,
      columns: display.columns, cards: display.cards,
    });
    const signature = (data: ReturnType<typeof currentView>) => JSON.stringify([agent, activeSession, live.epoch, data.signature]);
    // Update one card per device. Coalesce fast tool events and do not send
    // the prompt, raw tool arguments or individual skill names in presence.
    const refreshPanel = async (initial = false) => {
      if (!panels || (!initial && Date.now() < nextPanel)) return;
      const data = currentView(), key = signature(data);
      nextPanel = Date.now() + 500;
      if (lastPanel === key) return;
      const nonce = randomUUID().replaceAll('-', '').slice(0, 24);
      const signal = AbortSignal.any([abort.signal, live.controller.signal, AbortSignal.timeout(initial ? 15000 : 4500)]);
      try {
        await request(active.relay, '/activity', 'POST', active.credential, {
          kind: 'text', key: panelKey, id: 'panel-' + nonce, text: data.text, epoch: live.epoch,
          panel: { token: nonce, columns: data.columns, actions: data.actions, cards: data.cards },
        }, signal);
        lastPanel = key; token = nonce;
        nextPanel = Date.now() + 1200;
      } catch (error) {
        if (initial || (error instanceof ApiError && error.status === 401)) throw error;
        // A delayed optional edit must not stop transcript delivery.
        nextPanel = Date.now() + 1000 * Math.max(3, error instanceof ApiError ? error.retryAfter : 0);
      }
    };
    const presence = () => ({ agent, session: activeSession, controls: !!adapter.control || fileOnly, features: features(), epoch: live.epoch, panel: true,
      ...discovery(adapter) });
    const subscribed = Promise.withResolvers<void>();
    const negotiated = Promise.withResolvers<void>();
    const poll = async (extra: { heartbeatOnly?: boolean; typing?: boolean } = {}, signal = abort.signal) => {
      // Only heartbeat-only polls may be retried on a short deadline. A normal
      // poll can claim a task and must not be abandoned on a slow response.
      const result = await request(active.relay, '/commands/poll', 'POST', active.credential, { ...presence(), ...extra }, signal);
      panels = result.panel === true;
      widgets = result.widgets === true;
      negotiated.resolve();
      if (mcp) {
        if (mcp.lastSeen && Date.now() - mcp.lastSeen > 20000) lastPanel = '';
        mcp.lastSeen = Date.now();
      }
      return result;
    };
    const switchTo = async (next: string, target = adapter, name = agent) => {
      next = await activate(target, next, target !== adapter);
      if (abort.signal.aborted) throw new Error('Watcher stopped.');
      const old = adapter;
      turn.abort();
      turn = new AbortController();
      adapter = current = target;
      view = new AgentView();
      browser = new CommandBrowser();
      agentWorking = false;
      live.switchRoot(next, name !== agent);
      agent = name; activeSession = next;
      terminalChat = attachTerminal();
      if (old !== adapter) old.close?.();
      let saved = true;
      try { saveSelection(next); } catch { saved = false; }
      connected();
      await syncEpoch();
      await poll({ heartbeatOnly: true });
      terminalChat?.ready();
      log('Now streaming ' + adapter.label + ' · ' + next);
      if (!saved) throw new Error('Chat switched, but the laptop could not save the selection for restart. Check /status.');
    };
    const watching = (async () => {
      while (!abort.signal.aborted) {
        const pass = turn;
        const signal = AbortSignal.any([abort.signal, pass.signal, ...(adapter.disconnected ? [adapter.disconnected] : [])]);
        try {
          for await (const event of adapter.watch(activeSession, signal, subscribed.resolve)) {
            if (signal.aborted) break;
            const observed = activityFor(event);
            if (observed && observed.session === activeSession) {
              view.observe(observed);
              if (adapter.desktop && live.pausedAt === undefined) browser.observe(observed);
              terminalChat?.observe(observed);
            }
            if (observed?.kind === 'status' && observed.session === activeSession) agentWorking = ['Running', 'Retrying', 'Thinking'].includes(observed.state ?? '');
            if (live.receive(event)) void syncEpoch().catch(() => {});
          }
        } catch { /* Reconnection is handled inside adapter.watch; a turn abort ends the pass. */ }
        if (abort.signal.aborted) return;
        if (pass !== turn) continue;
        if (adapter.disconnected?.aborted) {
          if (mcp) { mcp.retry = true; mcp.pausedAt = live.pausedAt; }
          fatal = new Error(adapter.label + ' disconnected. Restart the watcher to resume.'); stop(); return;
        }
        await delay(2000, undefined, { signal }).catch(() => {});
      }
    })();
    if (!mcp) {
      if (telegramDetail()) log(telegramDetail().trim());
      terminalChat?.ready();
    }
    if (mcp) {
      // A valid link proves pairing only. Verify the agent stream and the
      // authenticated command channel before announcing readiness.
      const deadline = AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]);
      try {
        await Promise.race([subscribed.promise, new Promise<never>((_, reject) => {
          deadline.throwIfAborted();
          deadline.addEventListener('abort', () => reject(deadline.reason), { once: true });
        })]);
        await poll({ heartbeatOnly: true });
        abort.signal.throwIfAborted();
        const detail = telegramDetail();
        if (live.pausedAt !== undefined && mcp.announcePaused) {
          await request(active.relay, '/activity', 'POST', active.credential, {
            kind: 'text', id: 'ready-' + instance, key: 'mcp-ready-' + instance, epoch: live.epoch,
            text: 'Connected to ' + adapter.label + ' in ' + basename(process.cwd()) + '. Updates are still paused. ' + (adapter.connectionHint?.() ?? 'Use /continue to resume.'),
          }, abort.signal);
          mcp.announcePaused = false;
        } else if (live.pausedAt === undefined) {
          await syncEpoch();
          if (panels) await refreshPanel(true);
          else await request(active.relay, '/activity', 'POST', active.credential, {
            kind: 'text', id: 'ready-' + instance, key: 'mcp-ready-' + instance, epoch: live.epoch,
            text: 'Connected to ' + adapter.label + ' · ' + basename(process.cwd()) + '\n' + detail + 'Ready for your task. Use /menu for controls.',
          }, abort.signal);
        }
        abort.signal.throwIfAborted();
        terminalChat?.ready();
        mcp.status = () => ({ agent, session: activeSession, paused: live.pausedAt !== undefined, sessionMode: sessionMode() });
      } catch (error) {
        stop();
        await watching;
        throw fatal ?? error;
      }
    }
    const heartbeat = (async () => {
      while (!abort.signal.aborted) {
        const started = Date.now();
        let interval = 4000;
        try {
          await poll({ heartbeatOnly: true, typing: live.pausedAt === undefined && agentWorking },
            AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]));
          interval = Math.max(750, 4000 - (Date.now() - started));
        } catch (error) {
          if (abort.signal.aborted) return;
          if (error instanceof ApiError && error.status === 401) { fatal = error; stop(); return; }
          if (error instanceof ApiError && error.status === 404) return;
          interval = 750;
          console.error('Presence heartbeat delayed; Telegram may briefly report this laptop offline.');
        }
        await delay(interval, undefined, { signal: abort.signal }).catch(() => {});
      }
    })();
    const commands = (async () => {
      while (!abort.signal.aborted) {
        let interval = 2000;
        try {
          const result = await poll();
          if (typeof result.text === 'string' && result.text.trim()) {
            // Keep the idle polling rate low. While the user is navigating,
            // process the next update promptly, still spacing Telegram replies.
            interval = 1000;
            let ok = false, reply: string | undefined, format: 'html' | undefined;
            let buttons: Array<Array<{ text: string; data?: string; url?: string }>> | undefined;
            try {
              let text = result.text.trim().replace(/^\/(\w+)@\w+(?=\s|$)/, '/$1');
              if (/^\/panel(?:\s|$)/.test(text)) {
                const data = currentView();
                const resolved = panels && lastPanel === signature(data) && panelCommand(text, token, data);
                if (!resolved) throw new Error('These controls changed. Open /menu for the current agent.');
                text = resolved;
              }
              const resolved = text.startsWith('/') ? await browser.resolve(text, adapter, currentView(), abort.signal) : text;
              if (typeof resolved === 'string') text = resolved;
              if (typeof resolved !== 'string') {
                reply = resolved.text; buttons = resolved.buttons; format = 'html'; ok = true;
              } else if (/^\/menu(?: \d+)?$/i.test(text)) {
                const page = menuPage(currentView(), Number(text.split(' ')[1]));
                reply = page.text; buttons = page.buttons; format = 'html'; ok = true;
              } else if (/^\/pause$/i.test(text)) {
                browser = new CommandBrowser();
                let handoffReady = true;
                try { await setPaused(true); } catch { handoffReady = false; }
                await syncEpoch();
                reply = 'Updates paused. Work can continue on your laptop. Use /continue to follow the latest chat in this project. Skipped activity will stay muted.';
                if (mcp) reply = handoffReady
                  ? 'Updates paused. Open this project in another MCP-connected agent and send /continue here. Telegram will resume in that agent.'
                  : 'Updates paused in this app. The relay could not save the handoff. Retry /pause before closing the app.';
                buttons = [[{ text: 'Continue updates', data: '/continue' }, ...(features()?.includes('sessions') ? [{ text: 'Choose chat', data: '/sessions' }] : [])]];
                ok = true;
              } else if (live.pausedAt !== undefined && resumeCommand.test(text)) {
                const hint = adapter.connectionHint?.();
                if (hint) throw new Error('Updates are still paused. ' + hint);
                const chats = await adapter.sessions();
                // Codex can start MCP before writing the new desktop thread.
                // Re-scan at /continue unless the host already identified a thread.
                const sharedCodex = agent === 'codex' && adapter.telegramMode === 'shared';
                const pinned = sharedCodex && (values.session === activeSession || process.env.CODEX_THREAD_ID === activeSession);
                const keepSession = mcp?.terminal || pinned || !!adapter.create || (mcp?.resumedHandoff && !sharedCodex);
                const next = keepSession
                  ? chats.find(chat => chat.id === activeSession) ?? { id: activeSession, name: activeSession }
                  : resumeChat(chats, activeSession, live.pausedAt);
                if (!next) {
                  reply = 'Updates are still paused. Choose the chat to continue in /sessions.';
                  buttons = [[{ text: 'Choose chat', data: '/sessions' }]];
                } else {
                  if (next.id !== activeSession) await switchTo(next.id);
                  await setPaused(false);
                  await syncEpoch();
                  reply = 'Updates resumed in ' + adapter.label + ' · ' + next.name.slice(0, 140) + '. ' + telegramDetail() + 'Only new activity will appear.';
                  buttons = [[...(features()?.includes('sessions') ? [{ text: 'Change chat', data: '/sessions' }] : []), { text: 'Pause', data: '/pause' }]];
                }
                ok = true;
              } else if (fileOnly) {
                // Never route file watcher input to an agent or machine control.
                if (agent === 'codex' && !values.events && /^\/sessions(?: \d+)?$/.test(text)) {
                  const chats = await adapter.sessions();
                  const page = Math.min(Math.max(1, Number(text.split(' ')[1]) || 1), Math.max(1, Math.ceil(chats.length / 8)));
                  reply = 'Choose a read-only Codex chat. Page ' + page;
                  buttons = chats.slice((page - 1) * 8, page * 8).filter(s => /^[a-zA-Z0-9_-]{1,50}$/.test(s.id))
                    .map(s => [{ text: s.name.slice(-60), data: '/continue ' + s.id }]);
                  if (page > 1) buttons.push([{ text: 'Previous', data: '/sessions ' + (page - 1) }]);
                  if (page * 8 < chats.length) buttons.push([{ text: 'Next', data: '/sessions ' + (page + 1) }]);
                  if (!buttons.length) buttons = undefined;
                } else if (agent === 'codex' && !values.events && text.startsWith('/continue ')) {
                  const chat = (await adapter.sessions()).find(s => s.id === text.slice(10));
                  if (!chat) throw new Error('Chat unavailable. Refresh /sessions.');
                  if (chat.id !== activeSession) await switchTo(chat.id);
                  await setPaused(false);
                  await syncEpoch();
                  reply = 'Updates resumed in ' + chat.name + '.';
                } else throw new Error('Read-only activity feed. Use /pause or /continue.');
                ok = true;
              } else if (/^\/runtimes?(\s|$)/i.test(text)) {
                if (mcp?.terminal) throw new Error('This terminal is attached to Antigravity. Use /pause before switching apps.');
                const available = RUNTIMES.filter(id => id !== 'acp' || process.env.AETHRALIVE_ACP_COMMAND);
                const [, requested, confirm] = text.split(/\s+/);
                const choice = available.find(id => id === requested);
                if (!choice || choice === agent) {
                  reply = 'Current agent · ' + adapter.label + '\nChoose an agent for this project. Each keeps its own chats.';
                  buttons = [...available.map(id => [{ text: (id === agent ? '✓ ' : '') + runtimeCatalog[id].label, data: '/runtime ' + id }]), [{ text: 'Menu', data: '/menu' }]];
                } else if (confirm !== 'confirm' && confirm !== 'fresh') {
                  reply = 'Switch to ' + runtimeCatalog[choice].label + '? ' + (choice === 'codex'
                    ? 'Keep your laptop chat open to share it. New chat starts a separate Telegram conversation.'
                    : choice === 'antigravity' || choice === 'claude'
                      ? 'Telegram will use a copy or a new chat and leave the laptop conversation open.'
                      : 'AethraLive will use a chat in this project.');
                  buttons = [[{ text: 'Switch', data: '/runtime ' + choice + ' confirm' },
                    ...(runtimeCatalog[choice].protocol === 'acp' ? [{ text: 'New chat', data: '/runtime ' + choice + ' fresh' }] : []),
                    { text: 'Cancel', data: '/menu' }]];
                } else {
                  if (agentWorking || adapter.busy?.()) throw new Error('Wait for the run to finish or use /stop.');
                  const target = await openAgent(choice, confirm === 'fresh');
                  try {
                    const list = confirm === 'fresh' ? [] : (await target.sessions()).filter(s => !s.parent && s.directory && projectPath(s.directory) === projectPath(process.cwd()));
                    const preferred = choice === 'codex' ? hostThread(choice, target, list) : active.sessions?.[choice];
                    const next = confirm === 'fresh' ? await target.create?.() : list.find(s => s.id === preferred)?.id ??
                      list.sort((x, y) => (y.updated ?? 0) - (x.updated ?? 0))[0]?.id ?? await target.create?.();
                    if (!next) throw new Error('Open a chat in this project locally first.');
                    await switchTo(next, target, choice);
                  } finally { if (current !== target) target.close?.(); }
                  reply = 'Connected to ' + adapter.label + '. ' + telegramDetail() + 'Send a task or open /menu.';
                  buttons = menuPage(currentView(), 1).buttons;
                }
                ok = true;
              } else if (/^\/(settings|ui)(\s|$)/i.test(text)) {
                const option = text.split(/\s+/)[1];
                if (option === 'one') display.columns = 1;
                if (option === 'two') display.columns = 2;
                if (option === 'plain') display.cards = false;
                if (option === 'cards') display.cards = true;
                saveJson(displayPath, display);
                reply = `Display settings\nControls and models · ${display.columns} per row\nStyle · ${display.cards ? 'formatted cards' : 'plain text'}\nTelegram controls chat colours and fonts.\nOpen /menu for all controls.`;
                buttons = [[{ text: 'One per row', data: '/ui one' }, { text: 'Two per row', data: '/ui two' }], [{ text: 'Plain text', data: '/ui plain' }, { text: 'Formatted cards', data: '/ui cards' }]];
                ok = true;
              } else if (/^\/ghost(\s|$)/i.test(text)) {
                const ghostArg = text.split(/\s+/)[1]?.toLowerCase();
                const status = (await handleGhost(ghostArg ? text : '/ghost status', { home: directory, pid: lock?.pid ?? process.pid, instance: lock?.instance ?? instance })).slice(0, 3800);
                reply = `<b>👻  GHOST MODE</b>\n<blockquote>${status.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</blockquote>\n<i>Lid closed keeps working · /ghost off restores power settings</i>`;
                buttons = [[{ text: '👻 Turn ON', data: '/ghost on' }, { text: '💤 Turn OFF', data: '/ghost off' }], [{ text: '🔄 Refresh', data: '/ghost status' }, { text: '🎛 Menu', data: '/menu' }]];
                format = 'html';
                ok = true;
              } else if (/^\/live(\s|$)/i.test(text)) {
                const liveConfig = resolveLiveConfig(directory);
                // Only the allowed viewer may pop or close the capture window on the laptop.
                const allowed = !liveConfig.adminUserId || result.user === liveConfig.adminUserId;
                const action = text.split(/\s+/)[1]?.toLowerCase();
                if (allowed && ['off', 'end', 'stop'].includes(action ?? '')) {
                  const stopped = stopHostCapture();
                  ok = true;
                  reply = `<b>LIVE SCREEN SHARE</b>\n<blockquote>${stopped ? 'Live sharing stopped. The capture window was closed.' : 'No live share is running.'}</blockquote>`;
                  buttons = [[{ text: 'Watch Live Screen', url: liveConfig.viewUrl }], [{ text: 'Start again', data: '/live' }, { text: 'Menu', data: '/menu' }]];
                  format = 'html';
                } else {
                  const launch = allowed ? launchHostCapture(directory, liveConfig) : undefined;
                  const live = handleLive(result.user, liveConfig, launch);
                  ok = true;
                  reply = live.reply;
                  buttons = live.buttons.length ? live.buttons : undefined;
                  if (!buttons) format = undefined; else format = 'html';
                }
              } else if (/^\/screen(\s|$)/i.test(text)) {
                if (!dashboard) throw new Error('Screen streaming requires the Convex dashboard.');
                const reply0 = await handleScreen(text, { home: directory, relay: active.relay, credential: active.credential, signal: abort.signal });
                const running0 = /^Live view is running/.test(reply0);
                reply = `<b>LIVE VIEW</b>\n<blockquote>${reply0.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</blockquote>\n<i>The mini app (/app) shows the live screen while it runs</i>`;
                buttons = [[{ text: 'Start stream', data: '/screen on' }, { text: 'Stop stream', data: '/screen off' }], [{ text: 'Refresh', data: '/screen status' }, { text: 'Menu', data: '/menu' }]];
                if (running0) buttons = [[{ text: 'Stop stream', data: '/screen off' }, { text: 'Refresh', data: '/screen status' }]];
                format = 'html';
                ok = true;
              } else if (text.startsWith('/') && adapter.control) {
                const control = await adapter.control(activeSession, text, abort.signal);
                ok = true;
                reply = control.text.slice(0, 4600);
                buttons = control.buttons;
                if (buttons && display.columns === 1 && /^\/(models|model)(\s|$)/.test(text)) buttons = buttons.flat().map(button => [button]);
                format = 'html';
                if (text === '/status' && telegramDetail()) reply += '\n' + telegramDetail().trim();
                if (control.session && !abort.signal.aborted) {
                  if (control.session !== activeSession) await switchTo(control.session);
                  if (telegramDetail()) reply += '\n' + telegramDetail().trim();
                  if (live.pausedAt !== undefined) {
                    await setPaused(false);
                    await syncEpoch();
                    reply += '\nUpdates resumed. Only new activity will appear.';
                  }
                }
              } else if (text.startsWith('/')) {
                throw new Error('Commands are unavailable for this agent.');
              } else if (adapter.prompt) {
                if (live.pausedAt !== undefined) throw new Error('Updates are paused. Use /continue or choose a chat in /sessions before sending a task.');
                if (adapter.enqueue) {
                  const position = await adapter.enqueue(activeSession, text, abort.signal);
                  terminalChat?.incoming(text);
                  if (position) reply = 'Queued after the current turn (' + position + '). /stop cancels the run and queued messages.';
                } else {
                  await adapter.prompt(activeSession, text, abort.signal);
                  if (agent === 'codex' && adapter.telegramMode === 'shared') {
                    reply = 'Queued in Codex. Keep the selected chat open on your laptop.';
                  }
                }
                ok = true;
                log('Telegram task submitted to ' + adapter.label + '.');
              }
            } catch (error) {
              if (!abort.signal.aborted) {
                ok = false; buttons = undefined; format = undefined;
                console.error('A Telegram request failed. Check the selected agent and session.');
                reply = error instanceof Error && !('syscall' in error) && (error.constructor === Error || error instanceof CodexConnectionError) && !/https?:|authorization|Bearer/i.test(error.message)
                  ? error.message.slice(0, 1000) : 'Request failed. Check the local agent and /status.';
              }
            }
            if (reply) reply = cleanUi(reply);
            if (buttons) buttons = buttons.map(row => row.map(button => ({ ...button, text: cleanUi(button.text) })));
            if (!display.cards && format && reply) { reply = reply.replace(/<[^>]*>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'); format = undefined; }
            if (typeof result.id === 'string' && !abort.signal.aborted) await request(active.relay, '/commands/result', 'POST', active.credential, { id: result.id, ok, ...(reply ? { text: reply } : {}), ...(buttons ? { buttons } : {}), ...(format ? { format } : {}) }, abort.signal).catch(error => { if (!(error instanceof ApiError && error.status === 404)) console.error('A command result could not be delivered to Telegram. It will not appear in the chat.', error instanceof Error ? error.message : error); });
          }
        } catch (error) {
          if (abort.signal.aborted) return;
          if (error instanceof ApiError && error.status === 404) { log('This relay does not support Telegram tasks. Streaming continues.'); return; }
          // Older relays reject unknown control IDs. Keep their existing CLI menu
          // working while the deployment is upgraded. Typed /pause still works.
          if (fileOnly && error instanceof ApiError && error.status === 400) return;
          if (!mcp && !legacyMenu && error instanceof ApiError && error.status === 400) {
            legacyMenu = true;
            continue;
          }
          if (error instanceof ApiError && error.status === 400) { fatal = new Error('Relay rejected this agent. Update the Convex relay and retry.'); stop(); return; }
          if (error instanceof ApiError && error.status === 401) { fatal = error; stop(); return; }
          console.error('Telegram task polling delayed.');
        }
        await delay(interval, undefined, { signal: abort.signal }).catch(() => {});
      }
    })();
    const delivery = (async () => {
      // Give the first poll a chance to negotiate the live card before
      // sending the legacy Connected message. A slow relay cannot block it.
      await Promise.race([negotiated.promise, delay(800, undefined, { ref: false })]);
      while (!abort.signal.aborted) {
        try {
          const generation = live.epoch, turn = live.controller.signal;
          await syncEpoch();
          if (turn.aborted) continue;
          try {
            await refreshPanel();
            await journal.drain(async (action: Action) => {
              if (action.kind === 'status' && panels && lastPanel && !widgets) return;
              await request(active.relay, '/activity', 'POST', active.credential, { ...action, epoch: generation }, AbortSignal.any([abort.signal, turn]));
            }, AbortSignal.any([abort.signal, turn]));
          } catch (error) { if (!turn.aborted) throw error; }
          await delay(50, undefined, { signal: abort.signal });
        } catch (error) {
          if (abort.signal.aborted) return;
          if (error instanceof ApiError && [400, 401, 403, 409, 413].includes(error.status)) { fatal = error; stop(); return; }
          console.error('Delivery delayed; original activity is retained locally.');
          await delay(error instanceof ApiError ? Math.max(1000, error.retryAfter * 1000) : 2000, undefined, { signal: abort.signal }).catch(() => {});
        }
      }
    })();
    try {
      await watching;
    }
    finally {
      stop(); await Promise.all([delivery, commands, heartbeat]).catch(() => {});
      // Revocation removes all remote control, so an active Ghost Mode session must
      // restore the original power settings immediately, not at its expiry deadline.
      if (fatal instanceof ApiError && fatal.status === 401) {
        remember(active);
        if (existsSync(configPath)) unlinkSync(configPath);
        await ghostOff(directory).catch(() => {});
        log('Telegram access was revoked. Run npx aethralive for a fresh QR/code. Your last session is saved.');
      }
    }
    if (fatal) throw fatal;
    log(`Stopped. ${journal.pending} source events pending delivery.`);
  } finally {
    current?.close?.();
    if (mcp) { mcp.signal.removeEventListener('abort', stop); await ghostOff(directory).catch(() => {}); }
    stopHostCapture();
    clearInterval(timer); process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    if (existsSync(lockPath)) unlinkSync(lockPath);
    if (existsSync(stopPath)) unlinkSync(stopPath);
    const qrPath = join(directory, 'pairing.png');
    if (existsSync(qrPath)) unlinkSync(qrPath);
    if (existsSync(pairingPath)) unlinkSync(pairingPath);
  }
}
main().catch(error => {
  if (error?.name === 'AbortError') return;
  console.error(error instanceof ApiError ? error.message : 'AethraLive could not start or continue. Check the relay, selected agent, and writable home directory.');
  // Configuration errors contain no bot credentials and help first-run setup.
  if (error instanceof Error && !/fetch|https?:|authorization|Bearer/i.test(error.message)) console.error(error.message);
  process.exitCode = 1;
});
