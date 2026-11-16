import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { pairingCode, normalizeCode, pairingInput, pairingHelp } from "../src/pairing";

const http = httpRouter();
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const bearer = (req: Request) => /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.get("authorization") ?? "")?.[1];
async function digest(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}
function secret() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
async function smallJson(req: Request, max = 4096) {
  const contentLength = Number(req.headers.get("content-length") ?? 0);
  if (contentLength > max) throw new Error("size");
  const reader = req.body?.getReader();
  if (!reader) throw new Error("body");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > max) { await reader.cancel(); throw new Error("size"); }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return JSON.parse(new TextDecoder().decode(bytes));
}
type TelegramButton = { text: string; data: string };
function inlineKeyboard(value: unknown): TelegramButton[][] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 20) return null;
  const rows: TelegramButton[][] = [];
  for (const row of value) {
    if (!Array.isArray(row) || row.length < 1 || row.length > 4) return null;
    const buttons: TelegramButton[] = [];
    for (const button of row) {
      if (!button || typeof button !== "object" || Object.keys(button).some(key => !["text", "data"].includes(key))) return null;
      const text = (button as any).text, data = (button as any).data;
      if (typeof text !== "string" || !text.trim() || text.length > 80 || typeof data !== "string" || new TextEncoder().encode(data).length < 1 || new TextEncoder().encode(data).length > 64) return null;
      buttons.push({ text, data });
    }
    rows.push(buttons);
  }
  return rows;
}
const replyMarkup = (buttons: TelegramButton[][] | undefined) => buttons ? { inline_keyboard: buttons.map(row => row.map(button => ({ text: button.text, callback_data: button.data }))) } : undefined;

http.route({ path: "/health", method: "GET", handler: httpAction(async () => json(200, { ok: true })) });

http.route({ path: "/pairings", method: "POST", handler: httpAction(async (ctx, req) => {
  const username = process.env.TELEGRAM_BOT_USERNAME;
  if (!username || !/^[A-Za-z0-9_]{5,32}$/.test(username)) return json(503, { error: "Bot unavailable." });
  let body: any;
  try { body = await smallJson(req); } catch { return json(400, { error: "Invalid JSON." }); }
  if (typeof body?.name !== "string" || !body.name.trim()) return json(400, { error: "Device name required." });
  const token = secret(), poll = secret(), credential = secret(), now = Date.now(), expires = now + 600000;
  const code = pairingCode(crypto.getRandomValues(new Uint8Array(12)));
  const ok = await ctx.runMutation(internal.state.limitedPair, { tokenHash: await digest(token), codeHash: await digest(normalizeCode(code)!), pollHash: await digest(poll), credentialHash: await digest(credential), name: body.name.slice(0, 100), now, expires });
  if (!ok) return json(429, { error: "Too many pairing attempts.", retryAfter: 60 });
  return json(201, { token, code, poll, credential, expires, url: `https://t.me/${username}?start=${token}` });
}) });

http.route({ path: "/pairings/status", method: "GET", handler: httpAction(async (ctx, req) => {
  const token = bearer(req);
  if (!token) return json(410, { error: "Pairing expired. Start again." });
  const status = await ctx.runQuery(internal.state.pairStatus, { pollHash: await digest(token), now: Date.now() });
  return status ? json(200, status) : json(410, { error: "Pairing expired. Start again." });
}) });

http.route({ path: "/device", method: "GET", handler: httpAction(async (ctx, req) => {
  const token = bearer(req);
  const device = token ? await ctx.runQuery(internal.state.device, { credentialHash: await digest(token) }) : null;
  if (!device) return json(401, { error: "Device is unpaired or revoked." });
  const username = process.env.TELEGRAM_BOT_USERNAME;
  return json(200, { id: device._id, name: device.name, ...(username ? { botUrl: `https://t.me/${username}` } : {}) });
}) });

http.route({ path: "/device", method: "DELETE", handler: httpAction(async (ctx, req) => {
  const token = bearer(req);
  const device = token ? await ctx.runQuery(internal.state.device, { credentialHash: await digest(token) }) : null;
  if (!device) return json(401, { error: "Device is unpaired or revoked." });
  await ctx.runMutation(internal.state.revokeDevice, { id: device._id });
  return json(200, { ok: true });
}) });

http.route({ path: "/stream", method: "POST", handler: httpAction(async (ctx, req) => {
  const token = bearer(req);
  const device = token ? await ctx.runQuery(internal.state.device, { credentialHash: await digest(token) }) : null;
  if (!device) return json(401, { error: "Device is unpaired or revoked." });
  let body: any;
  try { body = await smallJson(req); } catch { return json(400, { error: "Invalid stream generation." }); }
  if (!Number.isSafeInteger(body?.epoch) || body.epoch < 0) return json(400, { error: "Invalid stream generation." });
  const result = await ctx.runMutation(internal.state.setEpoch, { id: device._id, epoch: body.epoch });
  if (result === "revoked") return json(401, { error: "Device revoked." });
  if (result === "stale") return json(409, { error: "Stale stream generation." });
  return json(200, { ok: true });
}) });

const html = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const validId = (value: unknown) => typeof value === "string" && /^[\w:.-]{1,150}$/.test(value);
function validAction(a: any): boolean {
  if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(k => !["kind", "id", "key", "text", "filename", "base64", "status", "format", "title", "epoch"].includes(k))) return false;
  if (!validId(a.id) || !Number.isSafeInteger(a.epoch) || a.epoch < 0 || (a.format !== undefined && !["plain", "thought", "tool"].includes(a.format)) || (a.title !== undefined && (typeof a.title !== "string" || a.title.length > 200))) return false;
  if (a.kind === "text") return validId(a.key) && typeof a.text === "string" && a.text.length > 0 && a.text.length <= 3600;
  if (a.kind === "document") return typeof a.filename === "string" && /^[\w.-]{1,150}$/.test(a.filename) && typeof a.base64 === "string" && a.base64.length <= 750000 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(a.base64);
  if (a.kind === "status") return a.status && typeof a.status === "object" && !Array.isArray(a.status) && Object.keys(a.status).length === 5 && ["session", "state", "event", "detail", "at"].every(k => typeof a.status[k] === "string") && a.status.session.length > 0 && new TextEncoder().encode(JSON.stringify(a.status)).length <= 800;
  return false;
}

http.route({ path: "/activity", method: "POST", handler: httpAction(async (ctx, req) => {
  const credential = bearer(req);
  const device = credential ? await ctx.runQuery(internal.state.device, { credentialHash: await digest(credential) }) : null;
  if (!device) return json(401, { error: "Device is unpaired or revoked." });
  let a: any;
  try { a = await smallJson(req, 2 * 1024 * 1024); } catch { return json(400, { error: "Invalid activity." }); }
  if (!validAction(a)) return json(400, { error: "Invalid activity." });
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return json(503, { error: "Bot unavailable." });
  const key: string | undefined = a.kind === "text" ? a.key : a.kind === "status" ? `status-v2-${(await digest(a.status.session)).slice(0, 32)}` : undefined;
  const fingerprint = await digest(JSON.stringify(a)), owner = secret();
  const claim = await ctx.runMutation(internal.state.claim, { id: device._id, epoch: a.epoch, operation: a.id, fingerprint, owner, now: Date.now(), ...(key ? { key } : {}) });
  if (claim.status === "revoked") return json(401, { error: "Device revoked." });
  if (claim.status === "conflict") return json(409, { error: "Operation ID reused with different content." });
  if (claim.status === "busy") return json(503, { error: "Delivery busy.", retryAfter: 1 });
  if (claim.status === "done" || claim.status === "stale") return json(200, { ok: true });
  let success = false, message: number | undefined;
  try {
    let body: string | FormData, method: string;
    const headers: Record<string, string> = {};
    if (a.kind === "document") {
      method = "sendDocument";
      const form = new FormData();
      const bytes = Uint8Array.from(atob(a.base64), c => c.charCodeAt(0));
      form.set("chat_id", claim.chat!); form.set("document", new Blob([bytes]), a.filename); body = form;
    } else {
      method = claim.message === undefined ? "sendMessage" : "editMessageText";
      let text: string;
      if (a.kind === "status") text = `<b>${html(a.status.event || "Agent")} · ${html(a.status.state)}</b>` + (a.status.detail && a.status.detail !== a.status.state ? `\n${html(a.status.detail)}` : "");
      else if (a.format === "thought") text = `<b>Thought</b>\n<blockquote expandable>${html(a.text)}</blockquote>`;
      else if (a.format === "tool") text = `<b>${html(a.title ?? "Tool")}</b>\n<blockquote expandable>${html(a.text)}</blockquote>`;
      else text = html(a.text);
      headers["content-type"] = "application/json";
      body = JSON.stringify({ chat_id: claim.chat, ...(claim.message === undefined ? {} : { message_id: claim.message }), text, parse_mode: "HTML", disable_notification: true, link_preview_options: { is_disabled: true } });
    }
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers, body, signal: AbortSignal.timeout(45000) });
    const result: any = await response.json();
    if (!result.ok && !(method === "editMessageText" && result.error_code === 400 && String(result.description).includes("message is not modified"))) return json(result.error_code === 429 ? 429 : 502, { error: "Telegram rejected the request.", retryAfter: result.parameters?.retry_after ?? 1 });
    message = claim.message ?? result.result?.message_id;
    success = true;
    return json(200, { ok: true });
  } catch { return json(502, { error: "Telegram unavailable.", retryAfter: 1 }); }
  finally { await ctx.runMutation(internal.state.finish, { id: device._id, owner, operation: a.id, fingerprint, ...(key ? { key } : {}), ...(message !== undefined ? { message } : {}), success }); }
}) });

http.route({ path: "/commands/poll", method: "POST", handler: httpAction(async (ctx, req) => {
  const token = bearer(req);
  if (!token) return json(401, { error: "Device is unpaired or revoked." });
  let body: any;
  try { body = await smallJson(req); } catch { return json(400, { error: "Invalid request." }); }
  if (typeof body?.agent !== "string" || body.agent !== "opencode" || typeof body.session !== "string" || !body.session || body.session.length > 200) return json(400, { error: "Unsupported agent or session." });
  if (body?.controls !== undefined && typeof body.controls !== "boolean") return json(400, { error: "Unsupported agent or session." });
  const result = await ctx.runMutation(internal.state.takeCommand, { credentialHash: await digest(token), agent: body.agent, session: body.session, controls: body.controls, now: Date.now() });
  if (!result.authorized) return json(401, { error: "Device is unpaired or revoked." });
  return json(200, result.text ? { text: result.text, id: result.id } : {});
}) });

http.route({ path: "/commands/result", method: "POST", handler: httpAction(async (ctx, req) => {
  const token = bearer(req);
  if (!token) return json(401, { error: "Device is unpaired or revoked." });
  let body: any;
  // Replies are up to 4000 characters; JSON escaping can triple that, so the
  // default 4096-byte body limit would silently reject large results like /models.
  try { body = await smallJson(req, 32 * 1024); } catch { return json(400, { error: "Invalid request." }); }
  const buttons = inlineKeyboard(body?.buttons);
  if (typeof body?.id !== "string" || typeof body.ok !== "boolean" || buttons === null) return json(400, { error: "Invalid result." });
  // Invalid Convex IDs must not expose internal errors.
  let result;
  try { result = await ctx.runMutation(internal.state.finishCommand, { credentialHash: await digest(token), command: body.id, ...(typeof body?.text === "string" && body.text.trim() ? { text: body.text.slice(0, 4000) } : {}) }); }
  catch { return json(400, { error: "Invalid result." }); }
  if (!result) return json(404, { error: "Task not found." });
  const bot = process.env.TELEGRAM_BOT_TOKEN;
  if (bot) try {
    // Control replies are plain text (never HTML) and length-limited at 4000.
    const text = typeof result.text === "string" && result.text.trim()
      ? result.text
      : body.ok ? "Task submitted to the selected OpenCode session." : "Task could not be submitted. Check the OpenCode session and send it again.";
    const method = result.sourceMessage === undefined ? "sendMessage" : "editMessageText";
    const payload = { chat_id: result.chat, ...(result.sourceMessage === undefined ? {} : { message_id: result.sourceMessage }), text, disable_notification: true, ...(buttons ? { reply_markup: replyMarkup(buttons) } : {}) };
    const response = await fetch(`https://api.telegram.org/bot${bot}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(30000) });
    // Telegram can refuse to edit an old message; preserve the result as a new message.
    if (!response.ok && result.sourceMessage !== undefined) await fetch(`https://api.telegram.org/bot${bot}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: result.chat, text, disable_notification: true, ...(buttons ? { reply_markup: replyMarkup(buttons) } : {}) }), signal: AbortSignal.timeout(30000) });
  } catch { /* No task content or token is logged. */ }
  return json(200, { ok: true });
}) });

http.route({ path: "/telegram/webhook", method: "POST", handler: httpAction(async (ctx, req) => {
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!expected || req.headers.get("x-telegram-bot-api-secret-token") !== expected) return json(401, { error: "Invalid webhook secret." });
  let update: any;
  try { update = await smallJson(req, 65536); } catch { return json(400, { error: "Invalid JSON." }); }
  const callback = update?.callback_query;
  const m = callback?.message ?? update?.message;
  const from = callback?.from ?? m?.from;
  if (!m || m.chat?.type !== "private" || !from || from.is_bot || !Number.isSafeInteger(m.chat.id) || m.chat.id !== from.id) return json(200, { ok: true });
  const callbackData = callback?.data;
  if (callback && (typeof callback.id !== "string" || typeof callbackData !== "string" || !callbackData.startsWith('/') || new TextEncoder().encode(callbackData).length > 64)) return json(200, { ok: true });
  const text = String(callback ? callbackData : m.text ?? "").trim().replace(/^\/(start|help|revoke)@\w+(?=\s|$)/i, '/$1'), match = pairingInput(text);
  if (!Number.isSafeInteger(update.update_id)) return json(400, { error: "Invalid update." });
  if (callback) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return json(503, { error: "Bot unavailable." });
    try { await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ callback_query_id: callback.id }), signal: AbortSignal.timeout(30000) }); }
    catch { /* Processing still continues; Telegram may retry the update. */ }
  }
  let reply: string | undefined;
  let directButtons: TelegramButton[][] | undefined;
  if (match) {
    const paired = await ctx.runMutation(internal.state.consumePairUpdate, { updateId: update.update_id, tokenHash: await digest(match.code ?? match.token!), code: Boolean(match.code), chat: String(m.chat.id), user: String(from.id), now: Date.now() });
    if (paired === "duplicate") return json(200, { ok: true });
    reply = paired === 'paired' ? 'AethraLive paired. Your laptop will now connect to your saved session (or choose a recent chat on first use). Keep the terminal open and wait for "Streaming", then send your task. You only need to pair once.'
      : paired === 'already' ? 'This code already connected your laptop to this Telegram account. Keep npx aethralive running; send /start to check connection status.'
      : paired === 'limited' ? 'Too many code attempts. Wait one minute and try the code shown on your laptop.'
      : 'This code is expired, revoked, or unavailable. Use the latest code shown in your running laptop terminal. If it has stopped, run npx aethralive again.';
  } else if (text === "/revoke") {
    const revoked = await ctx.runMutation(internal.state.revokeUserUpdate, { updateId: update.update_id, user: String(from.id) });
    if (!revoked) return json(200, { ok: true });
    reply = "All your AethraLive devices have been revoked. Any active Ghost Mode session restores the laptop's original power settings automatically within seconds.";
  } else if (/^\/(?:pair|start)\s|^AL-/i.test(text)) reply = 'The pairing code was not recognized. Copy the complete AL- code from your laptop.\n' + pairingHelp;
  else if (text) {
    reply = await ctx.runMutation(internal.state.telegramCommand, { updateId: update.update_id, user: String(from.id), chat: String(m.chat.id), text, now: Date.now(), ...(callback && Number.isSafeInteger(m.message_id) ? { sourceMessage: m.message_id } : {}) }) ?? undefined;
  }
  if (callback && reply?.startsWith('Command queued for ')) reply = undefined;
  if (reply && (text === '/start' || text === '/help')) directButtons = [[{ text: '🎛 Open controls', data: '/menu' }, { text: '💻 Devices', data: '/devices' }]];
  if (reply?.startsWith('Active devices:\n')) {
    const ids = [...reply.matchAll(/\n\/use ([^\s]+)/g)].map(match => match[1]);
    const names = reply.slice('Active devices:\n'.length).split('\n').filter((_, index) => index % 2 === 0);
    directButtons = ids.map((id, index) => [{ text: names[index]?.slice(0, 64) || `Device ${index + 1}`, data: `/use ${id}` }]);
    reply = 'Active devices\nChoose which laptop receives your tasks:';
  }
  if (reply?.startsWith('Selected ') && text.startsWith('/use ')) directButtons = [[{ text: '🎛 Open controls', data: '/menu' }, { text: '💻 Change device', data: '/devices' }]];
  if (reply) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return json(503, { error: "Bot unavailable." });
    try {
      const method = callback ? 'editMessageText' : 'sendMessage';
      const result = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: m.chat.id, ...(callback ? { message_id: m.message_id } : {}), text: reply, ...(directButtons ? { reply_markup: replyMarkup(directButtons) } : {}) }), signal: AbortSignal.timeout(30000) });
      if (!result.ok) return json(502, { error: "Telegram unavailable." });
    } catch { return json(502, { error: "Telegram unavailable." }); }
  }
  return json(200, { ok: true });
}) });

export default http;
