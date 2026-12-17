import { httpRouter } from "convex/server";
import { cleanUi } from "../src/display";
import { miniAppHtml } from "./miniapp";
import { activityDelivery } from "../src/telegram-format";
import { panelKey, panelMarkup, panelText, validPanel } from "../src/telegram-ui";
import { httpAction, type ActionCtx } from "./_generated/server";
import { commandMenu, controlButtons, isControl, validPresence, inlineKeyboard, replyMarkup, searchMarkup, searchPrompt, telegramInput, type TelegramButton } from "../src/catalog";
import { internal } from "./_generated/api";
import { validHandoff, pairingCode, normalizeCode, pairingInput, pairingHelp, mcpStarting, mcpReconnecting, mcpParked, mcpEnded } from "../src/pairing";

const http = httpRouter();
http.route({ path: "/app", method: "GET", handler: httpAction(async () => new Response(miniAppHtml, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })) });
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
// Telegram Mini App authorization: initData is signed by the bot token
// (HMAC-SHA256 per the documented WebAppData scheme) and must be fresh.
async function verifyInitData(raw: string | null): Promise<string | null> {
  if (!raw || raw.length > 8192) return null;
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;
  const params = new URLSearchParams(raw);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const encoder = new TextEncoder();
  const checkString = [...params.entries()].filter(([key]) => key !== "signature").sort().map(([key, value]) => `${key}=${value}`).join("\n");
  const hmac = async (key: Uint8Array<ArrayBuffer>, message: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), message));
  const secret = await hmac(encoder.encode("WebAppData"), encoder.encode(token));
  const computed = await hmac(secret, encoder.encode(checkString));
  const hex = Array.from(computed, byte => byte.toString(16).padStart(2, "0")).join("");
  if (hex !== hash.toLowerCase()) return null;
  const authDate = Number(params.get("auth_date"));
  if (!Number.isSafeInteger(authDate) || Date.now() / 1000 - authDate > 86400) return null;
  try { const user = JSON.parse(params.get("user") ?? ""); return typeof user?.id === "number" ? String(user.id) : null; } catch { return null; }
}

// The latest laptop screen frame, only for the paired Telegram user, only while
// the stream is fresh. 204 means "nothing newer" or "no live stream".
http.route({ path: "/screen/live", method: "GET", handler: httpAction(async (ctx, req) => {
  const user = await verifyInitData(req.headers.get("x-init-data"));
  if (!user) return json(401, { error: "Open the live view from the AethraLive app inside Telegram." });
  const device = await ctx.runQuery(internal.state.viewerDevice, { user });
  if (!device) return json(409, { error: "Select a laptop with /devices in the chat first." });
  const row = await ctx.runQuery(internal.state.screenFrame, { device: device._id });
  const now = Date.now();
  if (!row || row.ts < now - 5000) return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  const seq = Number(req.headers.get("x-seq") ?? -1);
  if (!Number.isFinite(seq) || row.seq <= seq) return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  return new Response(row.frame, { status: 200, headers: { "content-type": "image/jpeg", "cache-control": "no-store", "x-seq": String(row.seq), "x-width": String(row.width), "x-height": String(row.height), "x-age": String(Math.max(0, now - row.ts)) } });
}) });

// Laptop push endpoint. Binary JPEG body, device credential in the bearer header.
http.route({ path: "/screen/frame", method: "POST", handler: httpAction(async (ctx, req) => {
  const token = bearer(req);
  const device = token ? await ctx.runQuery(internal.state.device, { credentialHash: await digest(token) }) : null;
  if (!device) return json(401, { error: "Device is unpaired or revoked." });
  const buffer = await req.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 500 || bytes.length > 512 * 1024) return json(400, { error: "Invalid frame." });
  // A real JPEG starts with FF D8 FF and ends with FF D9.
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return json(400, { error: "Invalid frame." });
  const seq = Number(req.headers.get("x-seq"));
  const width = Number(req.headers.get("x-width")), height = Number(req.headers.get("x-height"));
  if (!Number.isSafeInteger(seq) || seq < 0 || !Number.isSafeInteger(width) || width < 100 || width > 8000 || !Number.isSafeInteger(height) || height < 100 || height > 8000) return json(400, { error: "Invalid frame headers." });
  const existing = await ctx.runQuery(internal.state.screenFrame, { device: device._id });
  if (existing && existing.seq >= seq) return json(200, { ok: true });
  await ctx.runMutation(internal.state.putFrame, { device: device._id, seq, frame: buffer, width, height, ts: Date.now() });
  return json(200, { ok: true });
}) });

// Small status card for the app header: which laptop is paired and whether its
// live view is currently streaming.
http.route({ path: "/app/state", method: "GET", handler: httpAction(async (ctx, req) => {
  const user = await verifyInitData(req.headers.get("x-init-data"));
  if (!user) return json(401, { error: "Open the dashboard from the AethraLive app inside Telegram." });
  const device = await ctx.runQuery(internal.state.viewerDevice, { user });
  if (!device) return json(200, { paired: false });
  const row = await ctx.runQuery(internal.state.screenFrame, { device: device._id });
  const fresh = !!row && row.ts >= Date.now() - 5000;
  const age = device.lastSeen === undefined ? undefined : Math.max(0, Date.now() - device.lastSeen);
  const buttons = controlButtons((device.features ?? []).filter(isControl)).flat();
  return json(200, { paired: true, name: device.name, agent: device.agent, session: device.session, buttons, age, live: fresh, ...(fresh ? { width: row!.width, height: row!.height } : {}) });
}) });

http.route({ path: "/health", method: "GET", handler: httpAction(async () => json(200, { ok: true })) });

http.route({ path: "/pairings", method: "POST", handler: httpAction(async (ctx, req) => {
  const username = process.env.TELEGRAM_BOT_USERNAME;
  if (!username || !/^[A-Za-z0-9_]{5,32}$/.test(username)) return json(503, { error: "Bot unavailable." });
  let body: any;
  try { body = await smallJson(req); } catch { return json(400, { error: "Invalid JSON." }); }
  if (typeof body?.name !== "string" || !body.name.trim()) return json(400, { error: "Device name required." });
  const token = secret(), poll = secret(), credential = secret(), now = Date.now(), expires = now + 600000;
  const code = pairingCode(crypto.getRandomValues(new Uint8Array(12)));
  const ok = await ctx.runMutation(internal.state.limitedPair, { ...(body.mcp === true ? { mcp: true } : { codeHash: await digest(normalizeCode(code)!) }), tokenHash: await digest(token), pollHash: await digest(poll), credentialHash: await digest(credential), name: body.name.slice(0, 100), now, expires });
  if (!ok) return json(429, { error: "Too many pairing attempts.", retryAfter: 60 });
  return json(201, { ...(body.mcp === true ? { mcp: true } : { token, code }), poll, credential, expires, url: `https://t.me/${username}?start=${token}` });
}) });

http.route({ path: "/pairings", method: "DELETE", handler: httpAction(async (ctx, req) => {
  const poll = bearer(req);
  if (!poll) return json(401, { error: "Missing pairing authorization." });
  await ctx.runMutation(internal.state.cancelMcp, { pollHash: await digest(poll) });
  return json(200, { ok: true });
}) });

http.route({ path: "/pairings/status", method: "GET", handler: httpAction(async (ctx, req) => {
  const token = bearer(req);
  if (!token) return json(410, { error: "Pairing expired. Start again." });
  const status = await ctx.runQuery(internal.state.pairStatus, { pollHash: await digest(token), now: Date.now() });
  return status ? json(200, status) : json(410, { error: "Pairing expired. Start again." });
}) });

http.route({ path: "/handoff", method: "POST", handler: httpAction(async (ctx, req) => {
  const token = bearer(req);
  if (!token) return json(401, { error: "Missing authorization." });
  let body;
  try { body = await smallJson(req); } catch { return json(400, { error: "Invalid JSON." }); }
  if (!validHandoff(body)) return json(400, { error: "Invalid handoff." });
  const result = await ctx.runMutation(internal.state.handoff, { action: body.action, auth: await digest(token),
    ...(body.key ? { key: await digest(body.key) } : {}), ...(body.name ? { name: body.name } : {}) });
  return result ? json(200, result) : json(401, { error: "Handoff unavailable." });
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
// Plain fallback for a Telegram HTML parse failure: keep the words, drop the markup.
const plainText = (value: string) => value
  .replace(/<br\s*\/?>/gi, "\n")
  .replace(/<[^>]+>/g, "")
  .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const validId = (value: unknown) => typeof value === "string" && /^[\w:.-]{1,150}$/.test(value);
function validAction(a: any): boolean {
  if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(k => !["kind", "id", "key", "text", "filename", "base64", "status", "format", "title", "epoch", "panel"].includes(k))) return false;
  if (a.panel !== undefined && (a.kind !== 'text' || a.key !== panelKey || !validPanel(a.panel))) return false;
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
    let fallback: ReturnType<typeof activityDelivery>['basic'] | undefined;
    const headers: Record<string, string> = {};
    if (a.kind === "document") {
      method = "sendDocument";
      const form = new FormData();
      const bytes = Uint8Array.from(atob(a.base64), c => c.charCodeAt(0));
      form.set("chat_id", claim.chat!); form.set("document", new Blob([bytes]), a.filename); body = form;
    } else {
      method = claim.message === undefined ? "sendMessage" : "editMessageText";
      headers["content-type"] = "application/json";
      const questionButtons = a.kind === 'text' && a.format === 'tool' && /^questions? · (Running|Preparing)$/i.test(a.title ?? '')
        ? { inline_keyboard: [[{ text: 'Answer questions', callback_data: '/questions' }]] } : { inline_keyboard: [] };
      if (a.kind === "status") {
        const text = `<b>${html(a.status.event || "Agent")} · ${html(a.status.state)}</b>` + (a.status.detail && a.status.detail !== a.status.state ? `\n${html(a.status.detail)}` : "");
        body = JSON.stringify({ chat_id: claim.chat, ...(claim.message === undefined ? {} : { message_id: claim.message }), text, parse_mode: "HTML", disable_notification: true, link_preview_options: { is_disabled: true }, reply_markup: questionButtons });
      } else if (a.panel) {
        body = JSON.stringify({ chat_id: claim.chat, ...(claim.message === undefined ? { disable_notification: true } : { message_id: claim.message }),
          text: panelText(a.text, a.panel.cards), parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: panelMarkup(a.panel) });
      } else {
        const { rich, basic } = activityDelivery(a, claim.chat!, claim.message, questionButtons);
        method = (rich ?? basic).method;
        body = JSON.stringify((rich ?? basic).data);
        if (rich) fallback = basic;
      }
    }
    const send = async (method: string, body: string | FormData) => (await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers, body, signal: AbortSignal.timeout(45000) })).json() as Promise<any>;
    let result = await send(method, body);
    if (fallback && !result.ok && [400, 404].includes(result.error_code) && !String(result.description).includes('message is not modified')) {
      method = fallback.method;
      result = await send(method, JSON.stringify(fallback.data));
    }
    if (!result.ok && !(method === "editMessageText" && result.error_code === 400 && String(result.description).includes("message is not modified"))) return json(result.error_code === 429 ? 429 : 502, { error: "Telegram rejected the request.", retryAfter: result.parameters?.retry_after ?? 1 });
    message = claim.message ?? result.result?.message_id;
    success = true;
    return json(200, { ok: true });
  } catch { return json(502, { error: "Telegram unavailable.", retryAfter: 1 }); }
  finally { await ctx.runMutation(internal.state.finish, { id: device._id, owner, operation: a.id, fingerprint, ...(key ? { key } : {}), ...(message !== undefined ? { message } : {}), success }); }
}) });

// Scope each registration to a single chat and validate command names.
async function syncMenu(ctx: ActionCtx, user: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  const selected = await ctx.runQuery(internal.state.viewerDevice, { user });
  const commands = commandMenu((selected?.features ?? []).filter(isControl), true, selected ?? {});
  const response = await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commands, scope: { type: 'chat', chat_id: user } }), signal: AbortSignal.timeout(4000),
  }).catch(() => undefined);
  const accepted = response?.ok && (await response.json().catch(() => undefined) as any)?.ok;
  // Registrations run in different HTTP actions. If this request finished
  // after a newer one, have the next heartbeat publish the current picker.
  const current = await ctx.runQuery(internal.state.viewerDevice, { user });
  if (!current) return;
  const outdated = JSON.stringify(commands) !== JSON.stringify(commandMenu((current.features ?? []).filter(isControl), true, current));
  if (outdated || !accepted) {
    await ctx.runMutation(internal.state.retryMenu, { device: current._id, at: Date.now() + (outdated ? 0 : 15000) });
  }
}

http.route({ path: "/commands/poll", method: "POST", handler: httpAction(async (ctx, req) => {
  const token = bearer(req);
  if (!token) return json(401, { error: "Device is unpaired or revoked." });
  let body: any;
  try { body = await smallJson(req, 8192); } catch { return json(400, { error: "Invalid request." }); }
  if (!validPresence(body)) return json(400, { error: "Unsupported agent, controls or session." });
  const result = await ctx.runMutation(internal.state.takeCommand, { credentialHash: await digest(token), agent: body.agent, session: body.session, controls: body.controls, features: body.features, desktop: body.desktop, slash: body.slash, epoch: body.epoch, heartbeatOnly: body.heartbeatOnly, now: Date.now() });
  if (!result.authorized) return json(401, { error: "Device is unpaired or revoked." });
  if ('menuUser' in result && result.menuUser) await syncMenu(ctx, result.menuUser);
  if ('skipped' in result && result.skipped && process.env.TELEGRAM_BOT_TOKEN) {
    await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: result.skipped, text: 'The coding agent changed. A queued request was skipped. Check /status and send it again.' }),
      signal: AbortSignal.timeout(4000),
    }).catch(() => {});
  }
  if (body.heartbeatOnly === true && body.typing === true && process.env.TELEGRAM_BOT_TOKEN) {
    const device = await ctx.runQuery(internal.state.device, { credentialHash: await digest(token) });
    if (device) await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendChatAction`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: device.chat, action: 'typing' }), signal: AbortSignal.timeout(3000) }).catch(() => {});
  }
  return json(200, { ...(body.panel === true ? { panel: true } : {}),
    ...('text' in result && result.text ? { text: result.text, id: result.id, user: result.user } : {}) });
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
  if (body?.format !== undefined && body.format !== "html") return json(400, { error: "Invalid result." });
  const formatted = body.format === "html";
  // Invalid Convex IDs must not expose internal errors.
  let result;
  try { result = await ctx.runMutation(internal.state.finishCommand, { credentialHash: await digest(token), command: body.id, ...(typeof body?.text === "string" && body.text.trim() ? { text: body.text.slice(0, 4600) } : {}) }); }
  catch { return json(400, { error: "Invalid result." }); }
  if (!result) return json(404, { error: "Task not found." });
  if (body.ok && !result.text) return json(200, { ok: true });
  const bot = process.env.TELEGRAM_BOT_TOKEN;
  if (bot) try {
    // Control replies are HTML cards; the client already escaped every dynamic value.
    const text = typeof result.text === "string" && result.text.trim()
      ? result.text
      : body.ok ? "Task submitted to the selected session." : "Task could not be submitted. Check /status and send it again.";
    const method = result.sourceMessage === undefined ? "sendMessage" : "editMessageText";
    const post = async (kind: string, asHtml: boolean) => {
      const payload = {
        chat_id: result.chat,
        ...(kind === "editMessageText" ? { message_id: result.sourceMessage } : {}),
        text: asHtml ? text : plainText(text),
        disable_notification: true,
        ...(asHtml ? { parse_mode: "HTML", link_preview_options: { is_disabled: true } } : {}),
        ...(buttons ? { reply_markup: replyMarkup(buttons) } : {}),
      };
      const response = await fetch(`https://api.telegram.org/bot${bot}/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(30000) });
      let description = "";
      try { const parsed: any = await response.json(); description = String(parsed?.description ?? ""); } catch { /* Telegram may return no JSON. */ }
      return { ok: response.ok, description };
    };
    let useHtml = formatted;
    let sent = await post(method, useHtml);
    // A malformed entity must never hide a command result: fall back to plain text.
    if (!sent.ok && useHtml && /parse|entit|tag/i.test(sent.description)) { useHtml = false; sent = await post(method, false); }
    // Telegram can refuse to edit an old message; preserve the result as a new message.
    if (!sent.ok && result.sourceMessage !== undefined) await post("sendMessage", useHtml);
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
  let submitted: string | undefined;
  if (m.web_app_data) {
    try { const data = JSON.parse(m.web_app_data.data); if (typeof data.text !== 'string' || !data.text.trim() || data.text.length > 4000) throw new Error(); submitted = data.text; }
    catch { return json(400, { error: 'Invalid dashboard action.' }); }
  }
  const text = telegramInput(m, callbackData, submitted), match = pairingInput(text);
  if (!Number.isSafeInteger(update.update_id)) return json(400, { error: "Invalid update." });
  if (callback) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return json(503, { error: "Bot unavailable." });
    try { await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ callback_query_id: callback.id }), signal: AbortSignal.timeout(30000) }); }
    catch { /* Processing still continues; Telegram may retry the update. */ }
  }
  let reply: string | undefined;
  let directButtons: TelegramButton[][] | undefined;
  let directFormat: "html" | undefined;
  if (text === '/app') {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return json(503, { error: 'Bot unavailable.' });
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: m.chat.id, text: 'Open your AethraLive dashboard below. Actions and results stay in this chat.', reply_markup: { keyboard: [[{ text: 'Open dashboard', web_app: { url: new URL('/app', req.url).href } }]], resize_keyboard: true, one_time_keyboard: true } }) });
    return json(response.ok ? 200 : 502, { ok: response.ok });
  } else if (match) {
    const paired = await ctx.runMutation(internal.state.consumePairUpdate, { updateId: update.update_id, tokenHash: await digest(match.code ?? match.token!), code: Boolean(match.code), chat: String(m.chat.id), user: String(from.id), now: Date.now() });
    if (paired === "duplicate") return json(200, { ok: true });
    const device = paired === 'paired' ? await ctx.runQuery(internal.state.viewerDevice, { user: String(from.id) }) : null;
    reply = device?.leaseUntil !== undefined ? mcpStarting
      : paired === 'paired' ? 'AethraLive paired. Keep your CLI watcher open. Once connected, send a task or use /sessions to choose a chat. Use /pause to mute activity and /continue to resume.'
      : paired === 'already' ? 'This laptop is already connected to this Telegram account. Send /start to check connection status.'
      : paired === 'limited' ? 'Too many code attempts. Wait one minute and try the code shown on your laptop.'
      : 'This code is expired, revoked, or unavailable. Request a fresh link from your MCP agent or use the latest code in your laptop terminal.';
  } else if (text === "/revoke") {
    const revoked = await ctx.runMutation(internal.state.revokeUserUpdate, { updateId: update.update_id, user: String(from.id) });
    if (!revoked) return json(200, { ok: true });
    reply = "All your AethraLive devices have been revoked. Any active Ghost Mode session restores the laptop's original power settings automatically within seconds.";
  } else if (/^\/(?:pair|start)\s|^AL-/i.test(text)) reply = 'The pairing code was not recognized. Copy the complete AL- code from your laptop.\n' + pairingHelp;
  else if (text) {
    reply = await ctx.runMutation(internal.state.telegramCommand, { updateId: update.update_id, user: String(from.id), chat: String(m.chat.id), text, now: Date.now(), ...(callback && !text.startsWith('/panel ') && Number.isSafeInteger(m.message_id) ? { sourceMessage: m.message_id } : {}) }) ?? undefined;
  }
  if (reply?.startsWith('Command queued for ') || reply?.startsWith('Task queued for ')) reply = undefined;
  if (reply && reply !== mcpStarting && reply !== mcpReconnecting && reply !== mcpEnded && reply !== mcpParked && (text === '/start' || text === '/help')) {
    directButtons = [[{ text: '🎛 Open controls', data: '/menu' }, { text: '💻 Devices', data: '/devices' }]];
    // The first message a user sees should look like a product, not a log line.
    if (reply.startsWith('Connected.')) {
      reply = '<b>✅  CONNECTED</b>\n<blockquote>AethraLive is paired and the laptop watcher is live.\nSend a task here to continue your session.</blockquote>\n<i>Use /pause to mute updates and /continue to resume. Use /menu for controls · /sessions to change chats</i>';
    } else if (reply.startsWith('Your Telegram is paired')) {
      reply = '<b>⚠️  LAPTOP OFFLINE</b>\n<blockquote>The Telegram connection is paired, but the laptop watcher is not responding.\n\n<b>On the laptop</b>\n<code>npx aethralive</code>\nWait for <b>Streaming</b>, then send your task again.\n\nNo new QR or pairing is needed.</blockquote>\n<i>Your chat and session are preserved ↓</i>';
    } else {
      reply = '<b>🔌  NOT CONNECTED</b>\n<blockquote>No active laptop is paired to this chat.\n\n<b>On the laptop</b>\n<code>npx aethralive</code>\nSend the AL- code here, or ask your MCP agent to set up Telegram and open its private link.\n\n<b>Your chats continue exactly where they left off.</b></blockquote>\n<i>Never share your pairing code · controls below ↓</i>';
    }
    directFormat = 'html';
  }
  if (reply?.startsWith('Active devices:\n')) {
    const ids = [...reply.matchAll(/\n\/use ([^\s]+)/g)].map(match => match[1]);
    const names = reply.slice('Active devices:\n'.length).split('\n').filter((_, index) => index % 2 === 0);
    directButtons = ids.map((id, index) => [{ text: names[index]?.slice(0, 64) || `Device ${index + 1}`, data: `/use ${id}` }]);
    reply = '<b>💻  ACTIVE DEVICES</b>\n<blockquote>Choose which laptop receives your tasks.</blockquote>\n<i>Tap a device below ↓</i>';
    directFormat = 'html';
  }
  if (reply?.startsWith('Selected ') && text.startsWith('/use ')) {
    await syncMenu(ctx, String(from.id));
    directButtons = [[{ text: '🎛 Open controls', data: '/menu' }, { text: '💻 Change device', data: '/devices' }]];
    reply = `<b>✅  DEVICE SELECTED</b>\n<blockquote>${html(reply)}</blockquote>\n<i>Your next message goes to its active session</i>`;
    directFormat = 'html';
  }
  if (reply === searchPrompt) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return json(503, { error: 'Bot unavailable.' });
    const sent = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ chat_id: m.chat.id, text: searchPrompt, reply_markup: searchMarkup }),
    });
    return json(sent.ok ? 200 : 502, { ok: sent.ok });
  }
  if (reply && directFormat === undefined) {
    if (reply.startsWith('Task queued')) {
      reply = `<b>✅  TASK SENT</b>\n<blockquote>${html(reply)}\nProgress will stream here while the agent works.</blockquote>`;
      directButtons = [[{ text: '🎛 Open controls', data: '/menu' }, { text: '📊 Status', data: '/status' }]];
      directFormat = 'html';
    } else if (!reply.startsWith('Command queued')) {
      // Revoke confirmations, invalid codes and offline diagnostics get the same
      // card treatment as the watcher's control replies.
      reply = `<b>💬  AETHRALIVE</b>\n<blockquote>${html(reply)}</blockquote>`;
      directFormat = 'html';
    }
  }
  if (reply) {
    reply = cleanUi(reply) || reply;
    if (directButtons) directButtons = directButtons.map(row => row.map(button => ({ ...button, text: cleanUi(button.text) })));
    // A frozen local keeps the narrowing stable inside the send closure.
    const message = reply;
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return json(503, { error: "Bot unavailable." });
    try {
      const method = callback ? 'editMessageText' : 'sendMessage';
      const send = (asHtml: boolean) => fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        chat_id: m.chat.id,
        ...(callback ? { message_id: m.message_id } : {}),
        text: asHtml ? message : plainText(message),
        ...(asHtml ? { parse_mode: 'HTML', link_preview_options: { is_disabled: true } } : {}),
        ...(directButtons ? { reply_markup: replyMarkup(directButtons) } : {}),
      }), signal: AbortSignal.timeout(30000) });
      let result = await send(directFormat === 'html');
      // A malformed entity must never hide the connection state.
      if (!result.ok && directFormat === 'html') result = await send(false);
      if (!result.ok) return json(502, { error: "Telegram unavailable." });
    } catch { return json(502, { error: "Telegram unavailable." }); }
  }
  return json(200, { ok: true });
}) });

export default http;
