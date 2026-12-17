import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { HttpError, Store, hash, type Device } from './store.js';
import { MAX_TEXT, escapeHtml, type Action } from './protocol.js';
import { activityDelivery } from './telegram-format.js';
import { panelKey, panelMarkup, panelText, validPanel } from './telegram-ui.js';
import { TelegramError, type TelegramApi } from './telegram.js';
import { WIDGET_HTML, widgetData, type WidgetStatus } from './widget.js';
import { validHandoff, pairingInput, pairingHelp } from './pairing.js';
import { LocalCommands } from './local-commands.js';
import { telegramInput } from './catalog.js';

async function json(req: IncomingMessage): Promise<any> {
  let size = 0; const chunks: Buffer[] = [];
  if (Number(req.headers['content-length']) > 2 * 1024 * 1024) { req.resume(); throw new HttpError(413, 'Request too large.'); }
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) { req.resume(); throw new HttpError(413, 'Request too large.'); }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { throw new HttpError(400, 'Invalid JSON.'); }
}
function respond(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value));
}
function equal(a: string, b: string) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }
function action(input: any): Action {
  if (!input || typeof input !== 'object' || Object.keys(input).some(k => !['kind', 'id', 'key', 'text', 'filename', 'base64', 'status', 'format', 'title', 'epoch', 'panel'].includes(k))) throw new HttpError(400, 'Invalid action.');
  if (input.panel !== undefined && (input.kind !== 'text' || input.key !== panelKey || !validPanel(input.panel))) throw new HttpError(400, 'Invalid panel.');
  if (input.epoch !== undefined && (!Number.isSafeInteger(input.epoch) || input.epoch < 0)) throw new HttpError(400, 'Invalid stream generation.');
  if (input.format !== undefined && !['plain', 'thought', 'tool'].includes(input.format)) throw new HttpError(400, 'Invalid text format.');
  if (input.title !== undefined && (typeof input.title !== 'string' || input.title.length > 200)) throw new HttpError(400, 'Invalid title.');
  if (typeof input.id !== 'string' || !/^[\w:.-]{1,150}$/.test(input.id)) throw new HttpError(400, 'Invalid operation ID.');
  if (input.kind === 'text' && typeof input.key === 'string' && /^[\w:.-]{1,150}$/.test(input.key) && typeof input.text === 'string' && input.text.length > 0 && input.text.length <= MAX_TEXT) return input;
  if (input.kind === 'document' && typeof input.filename === 'string' && /^[\w.-]{1,150}$/.test(input.filename) && typeof input.base64 === 'string' && input.base64.length <= 750_000 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.base64)) return input;
  if (input.kind === 'status' && input.status && typeof input.status === 'object' && !Array.isArray(input.status)) {
    const fields = ['session', 'state', 'event', 'detail', 'at'];
    if (Object.keys(input.status).length === fields.length && fields.every(k => typeof input.status[k] === 'string') &&
      Buffer.byteLength(JSON.stringify(input.status)) <= 800 && input.status.session.length > 0) return input;
  }
  throw new HttpError(400, 'Invalid action payload.');
}

/** One relay owns the bot's outgoing requests and incoming updates. */
export function createRelay(store: Store, telegram: TelegramApi, username: string, webhookSecret?: string, widgets = true) {
  let tail = Promise.resolve();
  let pending = 0;
  const sending = new Map<string, AbortController>();
  function setEpoch(device: Device, epoch: number) {
    const previous = store.epoch(device.id);
    store.setEpoch(device.id, epoch);
    if (previous !== epoch) sending.get(device.id)?.abort();
  }
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (pending >= 100) return Promise.reject(new HttpError(503, 'Relay busy; retry locally.'));
    pending++;
    const result = tail.then(fn);
    tail = result.then(() => {}, () => {}).finally(() => { pending--; });
    return result;
  }
  async function deliver(device: Device, a: Action) {
    return exclusive(async () => {
      const row = store.db.prepare('SELECT revoked FROM devices WHERE id=?').get(device.id) as any;
      if (!row || row.revoked) throw new HttpError(401, 'Device revoked.');
      if (store.epoch(device.id) !== undefined && a.epoch !== store.epoch(device.id)) return;
      const controller = new AbortController();
      sending.set(device.id, controller);
      try {
      const fingerprint = hash(JSON.stringify(a));
      if (store.received(device.id, a.id, fingerprint)) return;
      if (a.kind === 'text') {
        const message = store.message(device.id, a.key);
        const { rich, basic } = activityDelivery(a, device.chat, message, a.panel && panelMarkup(a.panel));
        if (a.panel) basic.data.text = panelText(a.text, a.panel.cards);
        const first = a.panel ? basic : rich ?? basic;
        const result = await telegram.call(first.method, first.data, controller.signal).catch(error => {
          if (a.panel || !rich || !(error instanceof TelegramError) || ![400, 404].includes(error.code)) throw error;
          return telegram.call(basic.method, basic.data, controller.signal);
        });
        if (message === undefined) store.setMessage(device.id, a.key, result.message_id);
      } else if (a.kind === 'document') await telegram.call('sendDocument', { chat_id: device.chat, filename: a.filename, base64: a.base64 }, controller.signal);
      else {
        const shown = widgets && store.setting(`widget-disabled:${device.id}`) !== 'true' && await statusWidget(device, a.status, controller.signal);
        if (!shown) await statusText(device, a.status, controller.signal);
      }
      store.record(device.id, a.id, fingerprint);
      } finally { if (sending.get(device.id) === controller) sending.delete(device.id); }
    });
  }
  async function statusText(device: Device, status: WidgetStatus, signal?: AbortSignal) {
    const key = `status-v2-${hash(status.session).slice(0, 32)}`, message = store.message(device.id, key);
    const text = `<b>${escapeHtml(status.event || 'Agent')} · ${escapeHtml(status.state)}</b>` +
      (status.detail && status.detail !== status.state ? `\n${escapeHtml(status.detail)}` : '');
    const result = await telegram.call(message === undefined ? 'sendMessage' : 'editMessageText', {
      chat_id: device.chat, ...(message === undefined ? {} : { message_id: message }), text, parse_mode: 'HTML', disable_notification: true,
    }, signal);
    if (message === undefined) store.setMessage(device.id, key, result.message_id);
  }
  async function statusWidget(device: Device, status: WidgetStatus, signal?: AbortSignal): Promise<boolean> {
    const key = `widget-v2-${hash(status.session).slice(0, 32)}`;
    const message = store.message(device.id, key);
    const data = widgetData(status, device.name);
    try {
      const result = await telegram.call(message === undefined ? 'sendWidget' : 'editMessageWidgetData', {
        chat_id: device.chat, ...(message === undefined ? { html: WIDGET_HTML, allow_queries: false,
          caption: 'AethraLive · latest observed session state. Full activity streams in the chat.', disable_notification: true } : { message_id: message }),
        chat_data: data,
      }, signal);
      if (message === undefined) store.setMessage(device.id, key, result.message_id);
      return true;
    } catch (error) {
      if (error instanceof TelegramError && [400, 404].includes(error.code)) {
        // Supplemental UI must not break the lossless text pipeline on older Bot API deployments.
        store.setSetting(`widget-disabled:${device.id}`, 'true');
        console.error('AethraLive widget unavailable for a device; continuing the full text stream.');
        return false;
      } else throw error;
    }
  }
  const pairAttempts = new Map<string, { count: number; expires: number }>();
  const commands = new LocalCommands(store, telegram);
  async function update(update: any) {
    const callback = update?.callback_query;
    const m = callback?.message ?? update?.message;
    const from = callback?.from ?? m?.from;
    if (!m || m.chat?.type !== 'private' || !from || from.is_bot || !Number.isSafeInteger(m.chat.id) || m.chat.id !== from.id) return;
    const text = telegramInput(m, callback?.data);
    if (callback) {
      if (typeof callback.id !== 'string' || !text.startsWith('/') || Buffer.byteLength(text) > 64 || !Number.isSafeInteger(m.message_id)) return;
      await telegram.call('answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
      await commands.enqueue(String(from.id), text, update.update_id, text.startsWith('/panel ') ? undefined : m.message_id);
      return;
    }
    const start = pairingInput(text);
    if (start) {
      for (const [key, value] of pairAttempts) if (value.expires < Date.now()) pairAttempts.delete(key);
      const key = String(m.from.id), attempt = pairAttempts.get(key) ?? { count: 0, expires: Date.now() + 60000 };
      pairAttempts.set(key, attempt);
      if (++attempt.count > 10 || pairAttempts.size > 10000) { await telegram.call('sendMessage', { chat_id: m.chat.id, text: 'Too many code attempts. Wait one minute and try again.' }); return; }
      const paired = store.pair(start.code ?? start.token!, String(m.chat.id), key);
      await telegram.call('sendMessage', { chat_id: m.chat.id, text: paired ? commands.mcpStatus(key) ?? 'AethraLive paired. Use /pause to mute updates and /continue to resume. Use /revoke to disconnect all your devices.' : 'Pairing expired or already used. Ask your MCP agent for a fresh link or restart pairing on your laptop.' });
    } else if (text === '/revoke') {
      store.revokeUser(String(m.from.id));
      await telegram.call('sendMessage', { chat_id: m.chat.id, text: 'All your AethraLive devices have been revoked.' });
    } else if (text === '/start' || text === '/help') {
      await telegram.call('sendMessage', { chat_id: m.chat.id, text: commands.mcpStatus(String(from.id)) ?? pairingHelp });
    } else if (text) await commands.enqueue(String(from.id), text, update.update_id);
  }
  const recentPairs = new Map<string, { count: number; expires: number }>();
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (req.method === 'GET' && path === '/health') return respond(res, 200, { ok: true });
      if (req.method === 'POST' && path === '/pairings') {
        const address = req.socket.remoteAddress ?? 'unknown';
        const now = Date.now();
        for (const [key, entry] of recentPairs) if (entry.expires < now) recentPairs.delete(key);
        const entry = recentPairs.get(address) ?? { count: 0, expires: now + 60_000 };
        if (++entry.count > 10 || recentPairs.size > 10_000) throw new HttpError(429, 'Too many pairing attempts.');
        recentPairs.set(address, entry);
        const body = await json(req);
        if (typeof body?.name !== 'string' || !body.name.trim()) throw new HttpError(400, 'Device name required.');
        const pair = store.createPair(body.name, body.mcp === true);
        if (body.mcp === true) return respond(res, 201, { mcp: true, poll: pair.poll, credential: pair.credential, expires: pair.expires, url: 'https://t.me/' + username + '?start=' + pair.token });
        return respond(res, 201, { ...pair, url: `https://t.me/${username}?start=${pair.token}` });
      }
      if (req.method === 'DELETE' && path === '/pairings') {
        const poll = req.headers.authorization?.replace(/^Bearer /, '');
        if (!poll) throw new HttpError(401, 'Missing pairing authorization.');
        store.cancelMcp(poll);
        return respond(res, 200, { ok: true });
      }
      if (req.method === 'GET' && path === '/pairings/status') {
        const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
        return respond(res, 200, { ...store.poll(token), dashboard: false });
      }
      if (req.method === 'POST' && path === '/telegram/webhook') {
        if (!webhookSecret || !equal(String(req.headers['x-telegram-bot-api-secret-token'] ?? ''), webhookSecret)) throw new HttpError(401, 'Invalid webhook secret.');
        await exclusive(() => updateBody(req));
        return respond(res, 200, { ok: true });
      }
      if (req.method === 'POST' && path === '/handoff') {
        const body = await json(req);
        if (!validHandoff(body)) throw new HttpError(400, 'Invalid handoff.');
        const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
        if (!token) throw new HttpError(401, 'Missing authorization.');
        return respond(res, 200, { ...store.handoff(token, body), dashboard: false });
      }
      const device = store.authenticate(req.headers.authorization?.replace(/^Bearer /, '') ?? '');
      if (req.method === 'POST' && path === '/commands/poll') {
        const body = await json(req);
        const result = await commands.poll(device, body);
        return respond(res, 200, body?.panel === true ? { ...result, panel: true, widgets } : result);
      }
      if (req.method === 'POST' && path === '/commands/result') return respond(res, 200, await commands.result(device, await json(req)));
      if (req.method === 'POST' && path === '/stream') {
        const body = await json(req);
        if (!Number.isSafeInteger(body?.epoch) || body.epoch < 0) throw new HttpError(400, 'Invalid stream generation.');
        setEpoch(device, body.epoch); return respond(res, 200, { ok: true });
      }
      if (req.method === 'GET' && path === '/device') return respond(res, 200, { id: device.id, name: device.name, botUrl: `https://t.me/${username}`, dashboard: false });
      if (req.method === 'DELETE' && path === '/device') { store.revoke(device.id); return respond(res, 200, { ok: true }); }
      if (req.method === 'POST' && path === '/activity') {
        await deliver(device, action(await json(req))); return respond(res, 200, { ok: true });
      }
      throw new HttpError(404, 'Not found.');
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof TelegramError) return respond(res, error.code === 429 ? 429 : 502, { error: error.message, retryAfter: error.retryAfter });
      respond(res, error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.message : 'Relay request failed.' });
    }
  });
  async function updateBody(req: IncomingMessage) { await update(await json(req)); }
  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  return { server, update: (value: unknown) => exclusive(() => update(value)), deliver, setEpoch };
}
