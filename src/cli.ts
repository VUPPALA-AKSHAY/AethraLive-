#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { hostname, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import QRCode from 'qrcode';
import { Journal, readJson, saveJson } from './local.js';
import { agentAdapter, AGENTS } from './agents.js';
import { LiveQueue } from './lifecycle.js';
import { ghostOn, ghostOff, ghostStatus, handleGhost } from './ghost.js';
import { installTasks, removeTasks, taskStatus } from './ghost-tasks.js';
import { handleScreen, runScreenStandalone } from './screen.js';
import { resolveLiveConfig, handleLive, liveStartupLine } from './live.js';
import type { Action } from './protocol.js';
import { printBanner } from './banner.js';
import { cleanUi } from './display.js';
import { activityFor } from './activity.js';

type Config = { relay: string; credential: string; device: string; journal: string; session?: string; agent?: string; botUrl?: string };
class ApiError extends Error { constructor(public status: number, message: string, public retryAfter = 1) { super(message); } }
function secureRelay(value: string) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Relay must be an origin URL without credentials, query, or path.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('Remote relays must use HTTPS.');
  return url.origin;
}
async function request(relay: string, path: string, method = 'GET', credential?: string, body?: unknown, signal?: AbortSignal) {
  const response = await fetch(relay + path, { method, headers: { ...(credential ? { authorization: `Bearer ${credential}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(55_000)]) : AbortSignal.timeout(55_000) }).catch(error => {
      if (signal?.aborted) throw error;
      throw new Error('Cannot reach the AethraLive relay. Check your internet connection and try again. Your saved pairing and session have been kept.');
    });
  const result = await response.json().catch(() => { throw new Error('The relay returned an unexpected response. Try again shortly; your saved pairing has been kept.'); }) as any;
  if (!response.ok) throw new ApiError(response.status, result.error ?? 'Relay request failed.', result.retryAfter ?? 1);
  return result;
}
async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    relay: { type: 'string' }, session: { type: 'string' }, 'select-session': { type: 'boolean' }, 'opencode-url': { type: 'string' }, agent: { type: 'string' }, events: { type: 'string' }, name: { type: 'string' }, home: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) { console.log('aethralive [connect|status|stop|unpair|agents|ghost|screen] [--agent opencode|codex|jsonl] [--events FILE] [--relay URL] [--session ID] [--select-session] [--home DIR]\nRun without a command to pair by QR/code, then resume the last session automatically. Use connect to pair without an agent. Node.js 24+ required.'); return; }
  const command = positionals[0] ?? 'watch';
  if (command === 'watch' || command === 'connect') printBanner();
  if (command === 'agents') { console.log(AGENTS.join('\n')); return; }
  if (!['watch', 'connect', 'status', 'stop', 'unpair', 'ghost', 'screen'].includes(command)) throw new Error(`Unknown command: ${command}`);
  const directory = resolve(values.home ?? process.env.AETHRALIVE_HOME ?? join(homedir(), '.aethralive'));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const configPath = join(directory, 'config.json'), lockPath = join(directory, 'watcher.json');
  const pairingPath = join(directory, 'pending-pairing.json');
  let config = readJson<Config | undefined>(configPath, undefined);
  const resumePath = join(directory, 'resume.json');
  const remember = (c: Config) => { if (c.session && c.agent) saveJson(resumePath, { session: c.session, agent: c.agent }); };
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
    console.log(JSON.stringify({ paired: Boolean(config), running, session: config?.session, pending }, null, 2)); return;
  }
  if (command === 'stop') {
    if (running) { writeFileSync(join(directory, `stop-${lock!.instance}`), 'stop'); console.log('Stop requested.'); }
    else console.log('No watcher is running.'); return;
  }
  if (command === 'ghost') {
    const action = (positionals[1] ?? 'status').toLowerCase();
    if (!['on', 'off', 'status', 'install', 'remove'].includes(action)) throw new Error(`Unknown ghost action: ${action}. Use on, off, status, install or remove.`);
    if (action === 'install') console.log(await installTasks(directory));
    else if (action === 'remove') console.log(await removeTasks());
    else if (action === 'status') console.log(`${await ghostStatus(directory)}\n${await taskStatus()}`);
    else {
      const context = { home: directory, pid: running && lock ? lock.pid : process.pid, instance: lock?.instance ?? 'manual' };
      console.log(action === 'on' ? await ghostOn(directory, context) : await ghostOff(directory));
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
      console.log(`Live view ended after ${status.frames} frames.`);
    } catch (error) {
      if (!(error instanceof Error && /Stopped|aborted/i.test(error.message))) throw error;
      console.log('Live view stopped.');
    }
    return;
  }
  if ((command === 'connect' || command === 'watch') && running) {
    if (!config) {
      const pending = readJson<{ url: string; code?: string; expires: number } | undefined>(pairingPath, undefined);
      if (pending && pending.expires > Date.now()) {
        console.log(await QRCode.toString(pending.url, { type: 'terminal', small: true }));
        console.log(`Pairing is waiting in your original terminal.\n${pending.url}\n${pending.code ? 'Send this code to the bot: ' + pending.code : 'Scan the QR and tap Start.'}`); return;
      }
      throw new Error('Pairing is already waiting in the original terminal. Use its QR code or link.');
    }
    let restart = false;
    try {
      const device = await request(config.relay, '/device', 'GET', config.credential);
      if (config.session || command === 'connect') {
        console.log(`Already connected to Telegram. Your watcher keeps running.\n${device.botUrl ?? config.botUrl ?? 'Open your paired bot in Telegram.'}\nSend /start in Telegram to check its status. No new QR is needed.`);
        return;
      }
      restart = true; console.log('Finishing setup: replacing the watcher waiting for a session selection.');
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
    console.log('Unpaired. Local activity history remains on this laptop.'); return;
  }
  const instance = randomUUID();
  const fd = openSync(lockPath, 'wx', 0o600); writeFileSync(fd, JSON.stringify({ pid: process.pid, instance })); closeSync(fd);
  const stopPath = join(directory, `stop-${instance}`);
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  const timer = setInterval(() => { if (existsSync(stopPath)) stop(); }, 250);
  try {
    if (config && values.relay && secureRelay(values.relay) !== config.relay) throw new Error('Unpair before switching relays.');
    const savedRelay = config?.relay;
    if (config) {
      try { const device = await request(config.relay, '/device', 'GET', config.credential, undefined, abort.signal); config.botUrl = device.botUrl ?? config.botUrl; }
      catch (error) { if (error instanceof ApiError && error.status === 401) { unlinkSync(configPath); config = undefined; console.log('Previous access was revoked. Create a new connection below; your last session is saved.'); } else throw error; }
      if (config) console.log('Telegram is already paired. No new QR is needed; resuming your session.');
    }
    while (!config && !abort.signal.aborted) {
      const relay = secureRelay(values.relay ?? savedRelay ?? process.env.AETHRALIVE_RELAY ?? 'https://standing-armadillo-358.convex.site');
      const pairing = await request(relay, '/pairings', 'POST', undefined, { name: values.name ?? hostname() }, abort.signal);
      const qrPath = join(directory, 'pairing.png');
      saveJson(pairingPath, { url: pairing.url, code: pairing.code, expires: pairing.expires });
      await QRCode.toFile(qrPath, pairing.url, { width: 360, margin: 2 });
      console.log('\nConnect AethraLive to Telegram\n');
      console.log(await QRCode.toString(pairing.url, { type: 'terminal', small: true }));
      console.log(`Scan the QR above, or open this Telegram link:\n${pairing.url}\n\nQR image: ${qrPath}\nTap Start in Telegram to finish. This code expires in 10 minutes.\nIf the link does not open, find the bot in Telegram and send:\n/start ${pairing.token}`);
      if (pairing.code) console.log(`\nNo link needed: open @${new URL(pairing.url).pathname.slice(1)} in Telegram and send this code:\n\n  ${pairing.code}\n\nWaiting for you to pair. Keep this terminal open.\n`);
      while (!abort.signal.aborted) {
        let result;
        try { result = await request(relay, '/pairings/status', 'GET', pairing.poll, undefined, abort.signal); }
        catch (error) {
          if (error instanceof ApiError && error.status === 410) { console.log('Code expired or revoked. Generating a fresh QR and code...'); break; }
          if (abort.signal.aborted) throw error;
          console.log('Waiting for relay connection; your pairing code is still shown above.');
          await delay(2000, undefined, { signal: abort.signal }); continue;
        }
        if (result.paired) {
          const bot = new URL(pairing.url); bot.search = '';
          config = { relay, credential: pairing.credential, device: result.device, journal: `history-${randomUUID()}`, botUrl: bot.toString(), ...previous };
          saveJson(configPath, config);
          if (existsSync(qrPath)) unlinkSync(qrPath);
          if (existsSync(pairingPath)) unlinkSync(pairingPath);
          console.log('Telegram connected successfully.'); break;
        }
        await delay(1000, undefined, { signal: abort.signal });
      }
    }
    if (!config || abort.signal.aborted) return;
    if (command === 'connect') {
      console.log(`Connected to Telegram.\n${config.botUrl ?? 'Open your paired bot in Telegram.'}\nRun aethralive when your agent is ready to start monitoring.`);
      return;
    }
    const agent = values.agent ?? config.agent ?? 'opencode';
    const adapter = await agentAdapter(agent, { url: values['opencode-url'], events: values.events, session: values.session });
    const sessions = await adapter.sessions();
    let session = values.session;
    if (session && !sessions.some(s => s.id === session)) throw new Error(`Selected session was not found for ${agent}.`);
    if (!session && !values['select-session'] && config.agent === agent && sessions.some(s => s.id === config?.session)) {
      session = config.session; console.log(`Resuming your last session: ${sessions.find(s => s.id === session)!.name}`);
    }
    if (!session) {
      if (!sessions.length) throw new Error(`No ${agent} sessions found. Start your agent first; Telegram pairing has been saved.`);
      if (sessions.length === 1) session = sessions[0].id;
      else if (!values['select-session']) {
        const roots = sessions.filter(s => !s.parent);
        const here = roots.filter(s => s.directory && resolve(s.directory).toLowerCase() === resolve(process.cwd()).toLowerCase());
        const candidates = here.length ? here : roots.length ? roots : sessions;
        session = [...candidates].sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0))[0].id;
        console.log(`Selected recent session: ${sessions.find(s => s.id === session)!.name}\nUse /sessions in Telegram to change chats, or --select-session for the terminal picker.`);
      }
      else {
        if (!process.stdin.isTTY) throw new Error('Multiple sessions found. Pass --session ID. Telegram pairing has been saved.');
        sessions.forEach((s, i) => console.log(`${i + 1}. ${s.name} (${s.id})`));
        const input = createInterface({ input: process.stdin, output: process.stdout });
        try { const answer = await input.question('Session number: ', { signal: abort.signal }); session = sessions[Number(answer) - 1]?.id; } finally { input.close(); }
        if (!session) throw new Error('Invalid session selection.');
      }
    }
    const active = config;
    const displayPath = join(directory, 'display.json');
    const display = readJson(displayPath, { columns: 2, cards: true });
    let agentWorking = false;
    active.session = session; active.agent = agent; saveJson(configPath, active); remember(active);
    const journal = new Journal(join(directory, active.journal));
    const live = new LiveQueue(journal, session!);
    let syncedEpoch: number | undefined;
    const syncEpoch = async () => { const epoch = live.epoch; if (syncedEpoch === epoch) return; await request(active.relay, '/stream', 'POST', active.credential, { epoch }, abort.signal); syncedEpoch = epoch; };
    await syncEpoch();
    live.receive({ type: 'activity', created: Date.now(), activity: { agent: agent === 'opencode' ? 'OpenCode' : agent === 'codex' ? 'Codex' : 'External agent', session: session!, kind: 'status', id: 'connected', state: 'Connected' } });
    console.log(`Streaming ${session}. Press Ctrl+C to stop. Activity remains queued locally during relay outages.`);
    try { console.log(liveStartupLine(resolveLiveConfig(directory))); } catch { /* Live share config is optional. */ }
    let fatal: unknown;
    let activeSession = session!, pendingSession: string | undefined;
    let finishSwitch: (() => void) | undefined;
    let turn = new AbortController();
    const watching = (async () => {
      while (!abort.signal.aborted) {
        let switched = false;
        try {
          for await (const event of adapter.watch(activeSession, AbortSignal.any([abort.signal, turn.signal]))) {
            const observed = activityFor(event);
            if (observed?.kind === 'status' && observed.session === activeSession) agentWorking = ['Running', 'Retrying'].includes(observed.state ?? '');
            if (live.receive(event)) void syncEpoch().catch(() => {});
            if (pendingSession && pendingSession !== activeSession) { switched = true; break; }
          }
        } catch { /* Reconnection is handled inside adapter.watch; a turn abort ends the pass. */ }
        if (abort.signal.aborted) return;
        if (!switched && !(pendingSession && pendingSession !== activeSession)) {
          await delay(2000, undefined, { signal: abort.signal }).catch(() => {});
          continue;
        }
        const next = pendingSession!; pendingSession = undefined;
        agentWorking = false;
        live.switchRoot(next);
        activeSession = next; active.session = next; saveJson(configPath, active); remember(active);
        turn = new AbortController();
        // The switch is complete as soon as the active session and its journal
        // root move; SSE readiness must not hold the Telegram reply hostage.
        finishSwitch?.(); finishSwitch = undefined;
        console.log(`Now streaming ${next}. New chats keep streaming here.`);
      }
    })();
    const heartbeat = (async () => {
      if (agent !== 'opencode') return;
      while (!abort.signal.aborted) {
        try {
          await request(active.relay, '/commands/poll', 'POST', active.credential, { agent, session: activeSession, controls: Boolean(adapter.control), heartbeatOnly: true, typing: agentWorking }, abort.signal);
        } catch (error) {
          if (error instanceof ApiError && error.status === 401) { fatal = error; stop(); return; }
          if (error instanceof ApiError && error.status === 404) return;
          console.error('Presence heartbeat delayed; Telegram may briefly report this laptop offline.');
        }
        await delay(4000, undefined, { signal: abort.signal }).catch(() => {});
      }
    })();
    const commands = (async () => {
      if (agent !== 'opencode' || (!adapter.prompt && !adapter.control)) return;
      while (!abort.signal.aborted) {
        try {
          const result = await request(active.relay, '/commands/poll', 'POST', active.credential, { agent, session: activeSession, controls: Boolean(adapter.control) }, abort.signal);
          if (typeof result.text === 'string' && result.text.trim()) {
            let ok = false, reply: string | undefined, format: 'html' | undefined;
            let buttons: Array<Array<{ text: string; data?: string; url?: string }>> | undefined;
            try {
              const text = result.text.trim();
              if (/^\/(settings|ui)(\s|$)/i.test(text)) {
                const option = text.split(/\s+/)[1];
                if (option === 'one') display.columns = 1;
                if (option === 'two') display.columns = 2;
                if (option === 'plain') display.cards = false;
                if (option === 'cards') display.cards = true;
                saveJson(displayPath, display);
                reply = `Display settings\nModels: ${display.columns} per row\nControls: ${display.cards ? 'formatted cards' : 'plain text'}\nChat colours and fonts are controlled in Telegram settings.\nOther views: /menu, /questions, /app`;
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
                const live = handleLive(result.user, resolveLiveConfig(directory));
                ok = true;
                reply = live.reply;
                buttons = live.buttons.length ? live.buttons : undefined;
                if (!buttons) format = undefined; else format = 'html';
              } else if (/^\/screen(\s|$)/i.test(text)) {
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
                if (control.session && control.session !== activeSession && !abort.signal.aborted) {
                  pendingSession = control.session;
                  let connected = false;
                  const ready = new Promise<void>(resolve => { finishSwitch = () => { connected = true; resolve(); }; });
                  turn.abort(); // Ends this watch pass; the watching loop performs the switch.
                  await Promise.race([ready, delay(15000, undefined, { signal: abort.signal })]);
                  if (!connected || activeSession !== control.session) { reply = undefined; ok = false; throw new Error('Session switch is still reconnecting. Check /status before sending a task.'); }
                  await request(active.relay, '/commands/poll', 'POST', active.credential, { agent, session: activeSession, controls: Boolean(adapter.control), heartbeatOnly: true }, abort.signal);
                }
              } else if (adapter.prompt) {
                await adapter.prompt(activeSession, text, abort.signal);
                ok = true;
                console.log('Telegram task submitted to the selected OpenCode session.');
              }
            } catch (error) {
              if (!abort.signal.aborted) {
                console.error('A Telegram task could not be submitted to OpenCode. Send it again after checking the session.');
                if (reply === undefined && error instanceof Error) { format = undefined; reply = `The command could not be executed.\n${error.message}`.slice(0, 4000); }
              }
            }
            if (reply) reply = cleanUi(reply);
            if (buttons) buttons = buttons.map(row => row.map(button => ({ ...button, text: cleanUi(button.text) })));
            if (!display.cards && format && reply) { reply = reply.replace(/<[^>]*>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'); format = undefined; }
            if (typeof result.id === 'string' && !abort.signal.aborted) await request(active.relay, '/commands/result', 'POST', active.credential, { id: result.id, ok, ...(reply ? { text: reply } : {}), ...(buttons ? { buttons } : {}), ...(format ? { format } : {}) }, abort.signal).catch(error => { if (!(error instanceof ApiError && error.status === 404)) console.error('A command result could not be delivered to Telegram. It will not appear in the chat.', error instanceof Error ? error.message : error); });
          }
        } catch (error) {
          if (abort.signal.aborted) return;
          if (error instanceof ApiError && error.status === 404) { console.log('This relay does not support Telegram tasks. Streaming continues.'); return; }
          if (error instanceof ApiError && error.status === 401) { fatal = error; stop(); return; }
          console.error('Telegram task polling delayed.');
        }
        await delay(2000, undefined, { signal: abort.signal }).catch(() => {});
      }
    })();
    const delivery = (async () => {
      while (!abort.signal.aborted) {
        try {
          const generation = live.epoch, turn = live.controller.signal;
          await syncEpoch();
          try {
            await journal.drain((action: Action) => request(active.relay, '/activity', 'POST', active.credential, { ...action, epoch: generation }, AbortSignal.any([abort.signal, turn])), AbortSignal.any([abort.signal, turn]));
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
        console.log('Telegram access was revoked. Run npx aethralive for a fresh QR/code. Your last session is saved.');
      }
    }
    if (fatal) throw fatal;
    console.log(`Stopped. ${journal.pending} source events pending delivery.`);
  } finally {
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
  console.error(error instanceof ApiError ? error.message : 'AethraLive could not start or continue. Check the relay, OpenCode service, and writable home directory.');
  // Configuration errors contain no bot credentials and help first-run setup.
  if (error instanceof Error && !/fetch|https?:|authorization|Bearer/i.test(error.message)) console.error(error.message);
  process.exitCode = 1;
});
