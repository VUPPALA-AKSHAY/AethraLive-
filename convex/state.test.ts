/// <reference types="vite/client" />
import { afterEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "convex-test";
import { createHmac } from "node:crypto";
import schema from "./schema";
import { internal } from "./_generated/api";

const makeInitData = (token: string, userId: number, authDate = Math.floor(Date.now() / 1000)) => {
  const params = new URLSearchParams({ auth_date: String(authDate), query_id: "AAA", user: JSON.stringify({ id: userId, first_name: "T" }) });
  const check = [...params.entries()].sort().map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  return `${params}&hash=${hash}`;
};

const modules = import.meta.glob("./**/*.ts");

test('a delayed command picker registration cannot override the newer chat', async () => {
  const t = convexTest(schema, modules), now = Date.now();
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  let signalEntered!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { signalEntered = resolve; });
  const delayed = new Promise<void>(resolve => { release = resolve; });
  let visible = '';
  vi.stubGlobal('fetch', async (_url: string, init: any) => {
    const names = JSON.parse(init.body).commands.map((c: any) => c.command);
    if (names.includes('alpha')) { signalEntered(); await delayed; }
    visible = names.includes('beta') ? 'beta' : 'alpha';
    return Response.json({ ok: true });
  });
  const cred = 'v'.repeat(43);
  const credentialHash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cred))).toString('hex');
  await t.mutation(internal.state.createPair, { tokenHash: 't', pollHash: 'p', credentialHash, name: 'Laptop', expires: now + 10000 });
  await t.mutation(internal.state.consumePair, { tokenHash: 't', chat: '1', user: '1', now });
  const poll = (session: string) => t.fetch('/commands/poll', { method: 'POST', headers: { authorization: 'Bearer ' + cred },
    body: JSON.stringify({ agent: 'codex', session, controls: true, features: ['commands'], slash: [session], heartbeatOnly: true }) });
  const first = poll('alpha');
  await entered;
  try { await poll('beta'); } finally { release(); }
  await first;
  await poll('beta');
  expect(visible).toBe('beta');
});

test('a missed MCP heartbeat keeps menu discovery available without queuing tasks, then resumes on the same chat', async () => {
  const t = convexTest(schema, modules), now = Date.now();
  await t.mutation(internal.state.limitedPair, { name: 'Codex', tokenHash: 'c', pollHash: 'p', credentialHash: 'secret',
    mcp: true, now, expires: now + 600000 });
  await t.mutation(internal.state.consumePairUpdate, { tokenHash: 'c', chat: '3', user: '3', now, updateId: 1 });
  const command = (updateId: number, text: string) => t.mutation(internal.state.telegramCommand, {
    updateId, now: now + 22000, text, user: '3', chat: '3',
  });
  const poll = (elapsed: number, heartbeatOnly = true) => t.mutation(internal.state.takeCommand, {
    credentialHash: 'secret', agent: 'codex', desktop: 'codex', session: 'selected', features: ['commands','sessions','pause'],
    controls: true, heartbeatOnly, now: now + elapsed,
  });
  await poll(1);
  expect(await command(2, '/menu')).toMatch(/Last known commands[\s\S]*\/model/);
  expect(await command(3, '/search mo')).toContain('/model');
  expect(await command(4, 'should never execute')).toContain('not queued');
  expect(await command(5, '/mo')).toContain('/model');
  expect(await command(6, '/menu 2')).toContain('/sessions');
  expect(await t.run(ctx => ctx.db.query('commands').collect())).toHaveLength(0);
  expect(await poll(22000)).toMatchObject({ menuUser: '3' });
  expect(await command(7, '/menu')).toContain('queued');
  expect(await poll(22001, false)).toMatchObject({ text: '/menu' });
  expect(await poll(22002, false)).not.toHaveProperty('text');
  expect(await t.query(internal.state.viewerDevice, { user: '3' })).toMatchObject({ session: 'selected' });
});

test('private slash discovery retries failed registration, refreshes on ACP changes and confines search replies', async () => {
  const t = convexTest(schema, modules), now = Date.now();
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.TELEGRAM_WEBHOOK_SECRET = 'webhook-secret';
  const sent: any[] = [];
  vi.stubGlobal('fetch', async (url: string, init: any) => {
    sent.push({ method: url.split('/').at(-1), ...JSON.parse(init.body) });
    return Response.json({ ok: sent.length > 1 });
  });
  const cred = 'x'.repeat(43);
  const credentialHash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cred))).toString('hex');
  await t.mutation(internal.state.createPair, { tokenHash: 't', pollHash: 'p', credentialHash, name: 'Laptop', expires: now + 10000 });
  await t.mutation(internal.state.consumePair, { tokenHash: 't', chat: '1', user: '1', now });
  const poll = (slash: string[]) => t.fetch('/commands/poll', { method: 'POST', headers: { authorization: 'Bearer ' + cred },
    body: JSON.stringify({ agent: 'antigravity', session: 's', controls: true, features: ['commands','models'], slash }) });
  expect((await poll(['bad name'])).status).toBe(400);
  expect((await poll(['revoke'])).status).toBe(400);
  await poll(['plan']);
  const device = (await t.query(internal.state.viewerDevice, { user: '1' }))!;
  expect(device.menuRetryAt).toBeGreaterThan(now);
  await t.mutation(internal.state.retryMenu, { device: device._id, at: now });
  await poll(['plan']);
  await poll(['plan']);
  await poll(['review']);
  expect(sent.map(c => c.method)).toEqual(Array(3).fill('setMyCommands'));
  expect(sent.at(-1).scope).toEqual({ type: 'chat', chat_id: '1' });
  expect(sent.at(-1).commands.map((c: any) => c.command)).toContain('review');
  expect(sent.at(-1).commands.map((c: any) => c.command)).not.toContain('plan');
  const send = (update_id: number, text: string, reply_to_message?: object) => t.fetch('/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'webhook-secret' },
    body: JSON.stringify({ update_id, message: { chat: { type: 'private', id: 1 }, from: { id: 1 }, text, reply_to_message } }),
  });
  await send(1, '/search');
  expect(sent.at(-1).reply_markup.force_reply).toBe(true);
  await send(2, '/revoke', { from: { is_bot: true }, text: sent.at(-1).text });
  expect(await (await poll(['review'])).json()).toMatchObject({ text: '/search /revoke' });
  await send(3, 'ordinary task');
  expect(await (await poll(['review'])).json()).toMatchObject({ text: 'ordinary task' });
});

test('MCP links cancel atomically and only live MCP devices can extend their leases', async () => {
  const t = convexTest(schema, modules), now = Date.now();
  process.env.TELEGRAM_BOT_USERNAME = 'test_bot';
  const create = async () => (await t.fetch('/pairings', {
    method: 'POST', body: JSON.stringify({ name: 'MCP', mcp: true }),
  })).json();
  const pending = await create();
  expect(pending.mcp).toBe(true);
  expect(pending.code).toBeUndefined();
  expect(pending.url).toMatch(/^https:\/\/t.me\/test_bot\?start=/);
  expect((await t.fetch('/pairings', {
    method: 'DELETE', headers: { authorization: 'Bearer ' + pending.poll },
  })).status).toBe(200);
  expect((await t.fetch('/pairings/status', {
    headers: { authorization: 'Bearer ' + pending.poll },
  })).status).toBe(410);
  const pair = { name: 'MCP', tokenHash: 'm', pollHash: 'p', credentialHash: 'secret', mcp: true, now, expires: now + 600000 };
  await t.mutation(internal.state.limitedPair, pair);
  expect(await t.mutation(internal.state.consumePairUpdate, {
    tokenHash: 'm', chat: '1', user: '1', now, updateId: 1,
  })).toBe('paired');
  const command = (updateId: number, elapsed: number, text: string) => t.mutation(internal.state.telegramCommand, {
    updateId, now: now + elapsed, text, user: '1', chat: '1',
  });
  expect(await command(2, 1, '/start')).toContain('Connecting to your coding agent');
  expect(await command(3, 2, 'do something')).toContain('Wait for the ready message');
  expect(await t.run(ctx => ctx.db.query('commands').collect())).toHaveLength(0);
  const poll = (elapsed: number) => t.mutation(internal.state.takeCommand, {
    credentialHash: 'secret', agent: 'codex', session: 'S', heartbeatOnly: true, now: now + elapsed,
  });
  expect((await poll(100000)).authorized).toBe(true);
  expect(await command(4, 100001, '/start')).toContain('Connected.');
  expect(await command(5, 130000, '/start')).toContain('Reconnecting');
  expect((await poll(180000)).authorized).toBe(true);
  expect((await poll(310000)).authorized).toBe(false);
  expect(await command(6, 310001, '/continue')).toContain('Your previous Telegram bridge ended');
  await t.mutation(internal.state.cancelMcp, { pollHash: 'p' });
  expect(await t.query(internal.state.device, { credentialHash: 'secret' })).toBeNull();
});

test('a paused handoff survives an expired lease, switches devices once per credential, and honors revoke', async () => {
  const t = convexTest(schema, modules), now = Date.now();
  await t.mutation(internal.state.limitedPair, { name: 'OpenCode', tokenHash: 'p', pollHash: 'q', credentialHash: 'old', mcp: true, now, expires: now + 600000 });
  await t.mutation(internal.state.consumePairUpdate, { tokenHash: 'p', chat: '1', user: '1', now, updateId: 1 });
  const act = (action: 'arm' | 'park' | 'claim' | 'clear', auth: string, key?: string) =>
    t.mutation(internal.state.handoff, { action, auth, key, ...(action === 'claim' ? { name: 'Codex' } : {}) });
  await act('arm', 'old', 'handoff');
  await act('park', 'old');
  expect(await t.query(internal.state.device, { credentialHash: 'old' })).toBeNull();
  const command = (updateId: number) => t.mutation(internal.state.telegramCommand, { updateId, now, text: '/continue', user: '1', chat: '1' });
  expect(await command(2)).toContain('Waiting for the agent');
  expect(await act('claim', 'wrong', 'new')).toBeNull();
  const next = await act('claim', 'handoff', 'new');
  expect(next?.device).toBeTruthy();
  expect(await act('claim', 'handoff', 'new')).toEqual(next);
  expect(await act('park', 'old')).toBeNull();
  expect(await command(3)).toContain('Waiting for the agent');
  const poll = () => t.mutation(internal.state.takeCommand, { credentialHash: 'new', agent: 'codex', session: 'current', now });
  expect(await poll()).toMatchObject({ text: '/continue' });
  expect(await poll()).not.toHaveProperty('text');
  await act('park', 'new');
  await t.mutation(internal.state.revokeUser, { user: '1' });
  expect(await act('claim', 'handoff', 'after-revoke')).toBeNull();
});

test('live Telegram panel is opt-in, scoped to one device and edited when its agent changes', async () => {
  const t = convexTest(schema, modules), now = Date.now();
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  const sent: any[] = [];
  vi.stubGlobal('fetch', async (url: string, init: any) => {
    sent.push({ method: url.split('/').at(-1), ...JSON.parse(init.body) });
    return Response.json({ ok: true, result: { message_id: 100 } });
  });
  const cred = 'p'.repeat(43);
  const credentialHash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cred))).toString('hex');
  await t.mutation(internal.state.createPair, { tokenHash: 't', pollHash: 'p', credentialHash, name: 'Laptop', expires: now + 10000 });
  await t.mutation(internal.state.consumePair, { tokenHash: 't', chat: '1', user: '1', now });
  const post = (path: string, body: unknown) => t.fetch(path, { method: 'POST', headers: { authorization: 'Bearer ' + cred }, body: JSON.stringify(body) });
  const presence = { agent: 'codex', session: 's', controls: true, features: ['permissions', 'pause'] };
  expect(await (await post('/commands/poll', presence)).json()).toEqual({});
  expect(await (await post('/commands/poll', { ...presence, panel: true })).json()).toEqual({ panel: true });
  const panel = { token: 'a'.repeat(24), columns: 2, cards: true, actions: ['permissions'] };
  const message = { id: 'p1', key: 'agent-panel-v1', kind: 'text', text: 'Codex · Review permission\n<model>', epoch: 1, panel };
  expect((await post('/activity', message)).status).toBe(200);
  expect(sent.at(-1).text).toBe('<b>Codex · Review permission</b>\n&lt;model&gt;');
  expect(sent.at(-1).reply_markup.inline_keyboard[0][0].callback_data).toBe('/panel ' + panel.token + ' permissions');
  expect((await post('/activity', { ...message, id: 'p2', panel: { ...panel, actions: ['approve'] } })).status).toBe(400);
  await post('/commands/poll', { ...presence, agent: 'claude', panel: true });
  expect((await post('/activity', { ...message, id: 'p3', text: 'Claude Code · Ready', panel: { ...panel, actions: ['pause'] } })).status).toBe(200);
  expect(sent.at(-1)).toMatchObject({ chat_id: '1', message_id: 100, method: 'editMessageText' });
  expect(sent.filter(s => s.method === 'sendMessage')).toHaveLength(1);
});

test('private menus and delivery follow the selected runtime and reject stale work', async () => {
  const t = convexTest(schema, modules), now = Date.now();
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  const sent: any[] = [];
  vi.stubGlobal('fetch', async (url: string, init: any) => {
    sent.push({ url, ...JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true }));
  });
  const cred = 'a'.repeat(43);
  const credentialHash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cred))).toString('hex');
  await t.mutation(internal.state.createPair, { tokenHash: 't', pollHash: 'p', credentialHash, name: 'Laptop', expires: now + 10000 });
  await t.mutation(internal.state.consumePair, { tokenHash: 't', chat: '1', user: '1', now });
  const poll = (agent: string, features = ['skills', 'commands'], heartbeatOnly = false) =>
    t.fetch('/commands/poll', { method: 'POST', headers: { authorization: 'Bearer ' + cred }, body: JSON.stringify({ agent, session: 's', controls: true, features, heartbeatOnly }) });
  const queue = (updateId: number, text: string) => t.mutation(internal.state.telegramCommand, { updateId, text, user: '1', chat: '1', now: Date.now() });
  expect((await poll('unknown')).status).toBe(400);
  expect((await poll('jsonl')).status).toBe(400);
  expect((await poll('codex', ['exec'])).status).toBe(400);
  let id = 0;
  for (const agent of ['opencode', 'codex', 'claude', 'antigravity', 'acp']) {
    expect((await poll(agent)).status).toBe(200);
    expect(sent.at(-1).scope).toEqual({ type: 'chat', chat_id: '1' });
    expect(sent.at(-1).commands.map((c: any) => c.command)).toContain('skills');
    for (const text of ['/skills', 'Review this']) {
      await queue(++id, text);
      await poll(agent, undefined, true);
      expect(await (await poll(agent)).json()).toMatchObject({ text, user: '1' });
    }
  }
  expect(sent.filter(c => c.url.endsWith('/setMyCommands'))).toHaveLength(5);
  await queue(++id, 'Private task');
  expect(await (await poll('claude', ['commands'])).json()).toEqual({});
  expect(sent.at(-1).text).toContain('skipped');
  expect(JSON.stringify(sent)).not.toContain('Private task');
  const state: any = await (await t.fetch('/app/state', { headers: { 'x-init-data': makeInitData('test-token', 1) } })).json();
  expect(state.buttons.map((b: any) => b.data)).toEqual(['/commands']);
  expect(state.agent).toBe('claude');
});

test('typed code pairing, repeated Start, revoke and fresh pairing preserve user isolation', async () => {
  const t = convexTest(schema, modules);
  process.env.TELEGRAM_BOT_USERNAME = 'test_bot'; process.env.TELEGRAM_BOT_TOKEN = 'test-token'; process.env.TELEGRAM_WEBHOOK_SECRET = 'webhook-secret';
  const replies: any[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: any) => { replies.push(JSON.parse(init.body)); return new Response(JSON.stringify({ ok: true, result: { message_id: replies.length } })); });
  let update = 500;
  const send = async (user: number, text: string) => {
    const response = await t.fetch('/telegram/webhook', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'webhook-secret' }, body: JSON.stringify({ update_id: ++update, message: { from: { id: user }, chat: { id: user, type: 'private' }, text } }) });
    expect(response.status).toBe(200); return replies.at(-1)?.text as string;
  };
  const pair = async () => await (await t.fetch('/pairings', { method: 'POST', body: JSON.stringify({ name: 'Laptop' }) })).json() as any;
  const poll = async (credential: string) => await t.fetch('/commands/poll', { method: 'POST', headers: { authorization: `Bearer ${credential}` }, body: JSON.stringify({ agent: 'opencode', session: 'saved', controls: true }) });
  expect(await send(1, '/start')).toContain('AL-');
  const first = await pair(); expect(first.code).toMatch(/^AL-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  expect(await send(1, first.code.toLowerCase())).toContain('paired');
  expect(await send(1, '/start ' + first.token)).toContain('already connected');
  expect(await send(2, first.code)).toContain('unavailable');
  expect(await send(1, '/start')).toContain('paired, but');
  expect((await poll(first.credential)).status).toBe(200);
  expect(await send(1, '/start')).toContain('CONNECTED');
  expect(await send(2, 'task')).toContain('No active connection');
  const revokedReply = await send(1, '/revoke');
  expect(revokedReply).toContain('revoked');
  expect(revokedReply.startsWith('<b>')).toBe(true);
  expect((await poll(first.credential)).status).toBe(401);
  expect((await t.fetch('/pairings/status', { headers: { authorization: `Bearer ${first.poll}` } })).status).toBe(410);
  expect(await send(1, first.code)).toContain('revoked');
  // A bare Start after revoke must give the command and promise the same chats.
  const afterRevoke = await send(1, '/start');
  expect(afterRevoke).toContain('npx aethralive');
  expect(afterRevoke).toContain('continue exactly where they left off');
  const second = await pair(); expect(await send(1, '/pair ' + second.code)).toContain('paired');
  await poll(second.credential);
  const replyCount = replies.length;
  await send(1, 'continue working');
  expect(replies.length).toBe(replyCount);
  expect(await (await poll(second.credential)).json()).toMatchObject({ text: 'continue working' });
  expect((await poll(first.credential)).status).toBe(401);
});

test('pairing code attempts are rate limited and expire without revealing another owner', async () => {
  const t = convexTest(schema, modules), now = Date.now();
  await t.mutation(internal.state.limitedPair, { tokenHash: 'token', codeHash: 'code', pollHash: 'poll', credentialHash: 'credential', name: 'Laptop', now, expires: now + 1000 });
  for (let i = 0; i < 10; i++) expect(await t.mutation(internal.state.consumePairUpdate, { updateId: i, tokenHash: 'wrong', code: true, user: '1', chat: '1', now })).toBe('invalid');
  expect(await t.mutation(internal.state.consumePairUpdate, { updateId: 11, tokenHash: 'code', code: true, user: '1', chat: '1', now })).toBe('limited');
  expect(await t.mutation(internal.state.consumePairUpdate, { updateId: 12, tokenHash: 'code', code: true, user: '2', chat: '2', now: now + 2000 })).toBe('invalid');
});

test('a revoked saved device selection falls back to the only active owned device', async () => {
  const t = convexTest(schema, modules), now = Date.now();
  const old = await t.mutation(internal.state.importDevice, { credentialHash: 'a'.repeat(64), user: '1', chat: '1', name: 'Old', revoked: true });
  await t.run(async ctx => { await ctx.db.insert('selections', { user: '1', device: old }); });
  await t.mutation(internal.state.importDevice, { credentialHash: 'b'.repeat(64), user: '1', chat: '1', name: 'New', revoked: false });
  await t.mutation(internal.state.takeCommand, { credentialHash: 'b'.repeat(64), agent: 'opencode', session: 'saved', now, controls: true });
  expect(await t.mutation(internal.state.telegramCommand, { updateId: 1, user: '1', chat: '1', text: 'Task', now })).toContain('queued');
  expect(await t.mutation(internal.state.telegramCommand, { updateId: 2, user: '1', chat: '1', text: '/menu', now })).toContain('queued');
  expect(await t.mutation(internal.state.telegramCommand, { updateId: 3, user: '2', chat: '2', text: 'Task', now })).toContain('No active connection');
});
afterEach(() => { vi.unstubAllGlobals(); delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_WEBHOOK_SECRET; delete process.env.TELEGRAM_BOT_USERNAME; });

describe("relay pairing state", () => {
  test('heartbeats refresh presence without consuming a queued command', async () => {
    const t = convexTest(schema, modules), now = Date.now();
    await t.mutation(internal.state.importDevice, { credentialHash: 'd'.repeat(64), user: '1', chat: '1', name: 'Laptop', revoked: false });
    const args = { credentialHash: 'd'.repeat(64), agent: 'opencode', session: 'new-session', now, controls: true };
    await t.mutation(internal.state.takeCommand, { ...args, heartbeatOnly: true });
    await t.mutation(internal.state.telegramCommand, { updateId: 991, user: '1', chat: '1', text: 'Next task', now });
    expect(await t.mutation(internal.state.takeCommand, { ...args, now: now + 15000, heartbeatOnly: true })).toEqual({ authorized: true });
    expect(await t.mutation(internal.state.takeCommand, { ...args, now: now + 15001 })).toMatchObject({ text: 'Next task' });
  });
  test("administrator migration preserves ownership and never reactivates a revoked device", async () => {
    const t = convexTest(schema, modules);
    const args = { credentialHash: "a".repeat(64), user: "1", chat: "1", name: "laptop", revoked: false };
    const id = await t.mutation(internal.state.importDevice, args);
    expect(await t.mutation(internal.state.importDevice, args)).toBe(id);
    await t.mutation(internal.state.revokeDevice, { id });
    await t.mutation(internal.state.importDevice, args);
    expect(await t.query(internal.state.device, { credentialHash: args.credentialHash })).toBeNull();
    await expect(t.mutation(internal.state.importDevice, { ...args, user: "2", chat: "2" })).rejects.toThrow("ownership");
  });
  test("one-time pairing, device isolation, revocation and epochs", async () => {
    const t = convexTest(schema, modules);
    const now = Date.now();
    await t.mutation(internal.state.createPair, { tokenHash: "one", pollHash: "poll-one", credentialHash: "cred-one", name: "one", expires: now + 10000 });
    await t.mutation(internal.state.createPair, { tokenHash: "two", pollHash: "poll-two", credentialHash: "cred-two", name: "two", expires: now + 10000 });
    expect(await t.mutation(internal.state.consumePair, { tokenHash: "one", chat: "1", user: "1", now })).toBe(true);
    expect(await t.mutation(internal.state.consumePair, { tokenHash: "one", chat: "2", user: "2", now })).toBe(false);
    expect(await t.mutation(internal.state.consumePair, { tokenHash: "two", chat: "2", user: "2", now })).toBe(true);
    const first = await t.query(internal.state.device, { credentialHash: "cred-one" });
    const second = await t.query(internal.state.device, { credentialHash: "cred-two" });
    expect(first?.chat).toBe("1");
    expect(second?.chat).toBe("2");
    expect(await t.mutation(internal.state.setEpoch, { id: first!._id, epoch: 2 })).toBe("ok");
    expect(await t.mutation(internal.state.setEpoch, { id: first!._id, epoch: 1 })).toBe("stale");
    await t.mutation(internal.state.revokeUser, { user: "1" });
    expect(await t.query(internal.state.device, { credentialHash: "cred-one" })).toBeNull();
    expect(await t.query(internal.state.device, { credentialHash: "cred-two" })).not.toBeNull();
  });

  test("expired pairing cannot be consumed or polled", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.state.createPair, { tokenHash: "expired", pollHash: "expired-poll", credentialHash: "cred", name: "device", expires: 10 });
    expect(await t.mutation(internal.state.consumePair, { tokenHash: "expired", chat: "1", user: "1", now: 11 })).toBe(false);
    expect(await t.query(internal.state.pairStatus, { pollHash: "expired-poll", now: 11 })).toBeNull();
  });

  test("tasks require an active owned device and duplicate updates enqueue only once", async () => {
    const t = convexTest(schema, modules), now = Date.now();
    for (const n of ["1", "2"]) {
      await t.mutation(internal.state.createPair, { tokenHash: n, pollHash: `p${n}`, credentialHash: `c${n}`, name: `laptop${n}`, expires: now + 10000 });
      await t.mutation(internal.state.consumePair, { tokenHash: n, chat: n, user: n, now });
      await t.mutation(internal.state.takeCommand, { credentialHash: `c${n}`, agent: "opencode", session: `s${n}`, now });
    }
    const args = { updateId: 99, user: "1", chat: "1", text: "Write tests", now };
    expect(await t.mutation(internal.state.telegramCommand, args)).toContain("queued");
    expect(await t.mutation(internal.state.telegramCommand, args)).toBeNull();
    expect(await t.mutation(internal.state.takeCommand, { credentialHash: "c2", agent: "opencode", session: "s2", now })).toEqual({ authorized: true });
    expect(await t.mutation(internal.state.takeCommand, { credentialHash: "c1", agent: "opencode", session: "s1", now })).toMatchObject({ authorized: true, text: "Write tests" });
    expect(await t.mutation(internal.state.takeCommand, { credentialHash: "c1", agent: "opencode", session: "s1", now })).toEqual({ authorized: true });
    expect(await t.mutation(internal.state.telegramCommand, { ...args, updateId: 100, user: "2", chat: "1" })).toContain("No active");
  });

  test("a task queued during a session switch follows the device's current session", async () => {
    const t = convexTest(schema, modules), now = Date.now();
    await t.mutation(internal.state.createPair, { tokenHash: "t", pollHash: "p", credentialHash: "c", name: "laptop", expires: now + 10000 });
    await t.mutation(internal.state.consumePair, { tokenHash: "t", chat: "1", user: "1", now });
    await t.mutation(internal.state.takeCommand, { credentialHash: "c", agent: "opencode", session: "original", now });
    await t.mutation(internal.state.telegramCommand, { updateId: 1, user: "1", chat: "1", text: "Task", now });
    expect(await t.mutation(internal.state.takeCommand, { credentialHash: "c", agent: "opencode", session: "different", now })).toMatchObject({ text: "Task" });
  });

  test("webhook rejects forged requests and invalid bearer credentials", async () => {
    const t = convexTest(schema, modules);
    process.env.TELEGRAM_WEBHOOK_SECRET = "test-secret";
    expect((await t.fetch("/telegram/webhook", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await t.fetch("/commands/poll", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await t.fetch("/device", { method: "GET", headers: { authorization: `Bearer ${"a".repeat(43)}` } })).status).toBe(401);
    expect((await t.fetch("/health")).status).toBe(200);
  });

  test("HTTP pairing, streaming and Telegram task routing work together", async () => {
    const t = convexTest(schema, modules);
    process.env.TELEGRAM_WEBHOOK_SECRET = "test-secret";
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    process.env.TELEGRAM_BOT_USERNAME = "aethralive_bot";
    const calls: any[] = [];
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      calls.push({ url, body: init.body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 123 } }), { headers: { "content-type": "application/json" } });
    });
    const created = await t.fetch("/pairings", { method: "POST", body: JSON.stringify({ name: "laptop" }) });
    expect(created.status).toBe(201);
    const pair: any = await created.json();
    const telegram = async (updateId: number, user: number, text: string) => t.fetch("/telegram/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": "test-secret" }, body: JSON.stringify({ update_id: updateId, message: { chat: { id: user, type: "private" }, from: { id: user, is_bot: false }, text } }) });
    expect((await telegram(1, 1, `/start ${pair.token}`)).status).toBe(200);
    const headers = { authorization: `Bearer ${pair.credential}`, "content-type": "application/json" };
    expect((await t.fetch("/stream", { method: "POST", headers, body: JSON.stringify({ epoch: 1 }) })).status).toBe(200);
    const poll = () => t.fetch("/commands/poll", { method: "POST", headers, body: JSON.stringify({ agent: "opencode", session: "session-1", controls: true }) });
    expect((await poll()).status).toBe(200);
    const action = { kind: "text", id: "v2-1:0", key: "event-1", text: "Hello", epoch: 1 };
    expect((await t.fetch("/activity", { method: "POST", headers, body: JSON.stringify(action) })).status).toBe(200);
    expect((await t.fetch("/activity", { method: "POST", headers, body: JSON.stringify(action) })).status).toBe(200);
    expect(calls.filter(call => call.url.endsWith("/sendMessage")).length).toBe(2); // pairing reply plus one activity
    await telegram(2, 2, "Not your task");
    await telegram(3, 1, "Do my task");
    await telegram(3, 1, "Do my task");
    const command: any = await (await poll()).json();
    expect(command).toMatchObject({ text: "Do my task" });
    expect(await (await poll()).json()).toEqual({});
    const result = () => t.fetch("/commands/result", { method: "POST", headers, body: JSON.stringify({ id: command.id, ok: true }) });
    expect((await result()).status).toBe(200);
    expect((await result()).status).toBe(404);
    // A maximum-size reply must fit the result endpoint's body limit. Regression:
    // the default 4096-byte limit rejected large replies such as /models output,
    // because JSON-escaped newlines double in size.
    await telegram(4, 1, "/models");
    const large: any = await (await poll()).json();
    expect(large).toMatchObject({ text: "/models" });
    const largeResult = await t.fetch("/commands/result", { method: "POST", headers, body: JSON.stringify({ id: large.id, ok: true, text: "x\n".repeat(2000), buttons: [[{ text: "Next", data: "/models 2" }]] }) });
    expect(largeResult.status).toBe(200);
    expect(JSON.parse(calls.at(-1).body).reply_markup.inline_keyboard[0][0]).toEqual({ text: "Next", callback_data: "/models 2" });

    const callback = await t.fetch("/telegram/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": "test-secret" }, body: JSON.stringify({ update_id: 5, callback_query: { id: "callback-1", from: { id: 1, is_bot: false }, data: "/models 2", message: { message_id: 99, chat: { id: 1, type: "private" } } } }) });
    expect(callback.status).toBe(200);
    expect(calls.some(call => call.url.endsWith('/answerCallbackQuery'))).toBe(true);
    const callbackCommand: any = await (await poll()).json();
    expect(callbackCommand.text).toBe('/models 2');
    const invalid = await t.fetch("/commands/result", { method: "POST", headers, body: JSON.stringify({ id: callbackCommand.id, ok: true, buttons: [[{ text: "Bad", data: "x".repeat(65) }]] }) });
    expect(invalid.status).toBe(400);
    const edited = await t.fetch("/commands/result", { method: "POST", headers, body: JSON.stringify({ id: callbackCommand.id, ok: true, text: "Page two", buttons: [[{ text: "Previous", data: "/models 1" }]] }) });
    expect(edited.status).toBe(200);
    expect(calls.at(-1).url).toMatch(/editMessageText$/);
    expect(JSON.parse(calls.at(-1).body).message_id).toBe(99);
  });

  test("multiple devices require an explicit choice and selection cannot cross users", async () => {
    const t = convexTest(schema, modules), now = Date.now();
    for (const n of ["a", "b", "c"]) {
      await t.mutation(internal.state.createPair, { tokenHash: n, pollHash: `p${n}`, credentialHash: `c${n}`, name: n, expires: now + 10000 });
      await t.mutation(internal.state.consumePair, { tokenHash: n, chat: n === "c" ? "2" : "1", user: n === "c" ? "2" : "1", now });
      await t.mutation(internal.state.takeCommand, { credentialHash: `c${n}`, agent: "opencode", session: n, now });
    }
    const other = await t.query(internal.state.device, { credentialHash: "cc" });
    const selected = await t.query(internal.state.device, { credentialHash: "cb" });
    expect(await t.mutation(internal.state.telegramCommand, { updateId: 10, user: "1", chat: "1", text: "Task", now })).toContain("Select an active device");
    expect(await t.mutation(internal.state.telegramCommand, { updateId: 11, user: "1", chat: "1", text: `/use ${other!._id}`, now })).toContain("not available");
    expect(await t.mutation(internal.state.telegramCommand, { updateId: 12, user: "1", chat: "1", text: `/use ${selected!._id}`, now })).toContain("Selected");
    await t.mutation(internal.state.telegramCommand, { updateId: 13, user: "1", chat: "1", text: "Only b", now });
    expect(await t.mutation(internal.state.takeCommand, { credentialHash: "ca", agent: "opencode", session: "a", now })).toEqual({ authorized: true });
    expect(await t.mutation(internal.state.takeCommand, { credentialHash: "cb", agent: "opencode", session: "b", now })).toMatchObject({ text: "Only b" });
  });

  test("delivery locks and receipts prevent concurrent duplicates and detect payload reuse", async () => {
    const t = convexTest(schema, modules), now = Date.now();
    await t.mutation(internal.state.createPair, { tokenHash: "t", pollHash: "p", credentialHash: "c", name: "device", expires: now + 10000 });
    await t.mutation(internal.state.consumePair, { tokenHash: "t", chat: "1", user: "1", now });
    const device = await t.query(internal.state.device, { credentialHash: "c" });
    const args = { id: device!._id, epoch: 1, operation: "operation", fingerprint: "fingerprint", owner: "first", now };
    await t.mutation(internal.state.setEpoch, { id: device!._id, epoch: 1 });
    expect((await t.mutation(internal.state.claim, args)).status).toBe("claimed");
    expect((await t.mutation(internal.state.claim, { ...args, owner: "second" })).status).toBe("busy");
    await t.mutation(internal.state.finish, { id: args.id, owner: args.owner, operation: args.operation, fingerprint: args.fingerprint, success: true });
    expect((await t.mutation(internal.state.claim, { ...args, owner: "third" })).status).toBe("done");
    expect((await t.mutation(internal.state.claim, { ...args, fingerprint: "different" })).status).toBe("conflict");
    await t.mutation(internal.state.setEpoch, { id: device!._id, epoch: 2 });
    expect((await t.mutation(internal.state.claim, { ...args, operation: "old" })).status).toBe("stale");
  });

  test("concurrent pairing claims bind a token to exactly one Telegram user", async () => {
    const t = convexTest(schema, modules), now = Date.now();
    await t.mutation(internal.state.createPair, { tokenHash: "t", pollHash: "p", credentialHash: "c", name: "device", expires: now + 10000 });
    const results = await Promise.all([1, 2].map(id => t.mutation(internal.state.consumePair, { tokenHash: "t", chat: String(id), user: String(id), now })));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test("slash commands queue only for controls devices, survive session changes and pass reply text back", async () => {
    const t = convexTest(schema, modules), now = Date.now();
    await t.mutation(internal.state.createPair, { tokenHash: "t", pollHash: "p", credentialHash: "c", name: "laptop", expires: now + 10000 });
    await t.mutation(internal.state.consumePair, { tokenHash: "t", chat: "1", user: "1", now });
    await t.mutation(internal.state.takeCommand, { credentialHash: "c", agent: "opencode", session: "s", now });
    // Without a reported controls flag the device cannot receive slash commands.
    expect(await t.mutation(internal.state.telegramCommand, { updateId: 1, user: "1", chat: "1", text: "/ghost on", now })).toContain("older aethralive");
    expect(await t.mutation(internal.state.takeCommand, { credentialHash: "c", agent: "opencode", session: "s", now })).toEqual({ authorized: true });
    // The watcher advertises controls on poll; then slash commands queue normally.
    await t.mutation(internal.state.takeCommand, { credentialHash: "c", agent: "opencode", session: "s", now, controls: true });
    expect(await t.mutation(internal.state.telegramCommand, { updateId: 2, user: "1", chat: "1", text: "/ghost on", now })).toContain("queued");
    const command: any = await t.mutation(internal.state.takeCommand, { credentialHash: "c", agent: "opencode", session: "different", now });
    expect(command).toMatchObject({ authorized: true, text: "/ghost on" });
    expect(await t.mutation(internal.state.finishCommand, { credentialHash: "c", command: command.id, text: "👻 Ghost Mode is ON." })).toMatchObject({ chat: "1", text: "👻 Ghost Mode is ON." });
    // A prompt typed while the chat switches sessions follows the new session
    // instead of being deleted silently.
    await t.mutation(internal.state.telegramCommand, { updateId: 3, user: "1", chat: "1", text: "Do work", now });
    expect(await t.mutation(internal.state.takeCommand, { credentialHash: "c", agent: "opencode", session: "unrelated", now })).toMatchObject({ text: "Do work" });
  });

  test("replayed revoke cannot revoke a device paired afterward", async () => {
    const t = convexTest(schema, modules), now = Date.now();
    await t.mutation(internal.state.createPair, { tokenHash: "old", pollHash: "p1", credentialHash: "c1", name: "old", expires: now + 10000 });
    expect(await t.mutation(internal.state.consumePairUpdate, { updateId: 1, tokenHash: "old", chat: "1", user: "1", now })).toBe("paired");
    expect(await t.mutation(internal.state.consumePairUpdate, { updateId: 1, tokenHash: "old", chat: "1", user: "1", now })).toBe("duplicate");
    expect(await t.mutation(internal.state.revokeUserUpdate, { updateId: 2, user: "1" })).toBe(true);
    await t.mutation(internal.state.createPair, { tokenHash: "new", pollHash: "p2", credentialHash: "c2", name: "new", expires: now + 10000 });
    expect(await t.mutation(internal.state.consumePairUpdate, { updateId: 3, tokenHash: "new", chat: "1", user: "1", now })).toBe("paired");
    expect(await t.mutation(internal.state.revokeUserUpdate, { updateId: 2, user: "1" })).toBe(false);
    expect(await t.query(internal.state.device, { credentialHash: "c2" })).not.toBeNull();
  });

  test("hosted table delivery converts a streaming edit, falls back in place and deduplicates retries", async () => {
    const t = convexTest(schema, modules), now = Date.now();
    const raw = "b".repeat(43);
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw))), b => b.toString(16).padStart(2, "0")).join("");
    await t.mutation(internal.state.createPair, { tokenHash: "t", pollHash: "p", credentialHash: hash, name: "device", expires: now + 10000 });
    await t.mutation(internal.state.consumePair, { tokenHash: "t", chat: "1", user: "1", now });
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    const sent: any[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push({ method: url.split('/').at(-1), ...JSON.parse(String(init.body)) });
      return Response.json(sent.length === 2 ? { ok: false, error_code: 400 } : { ok: true, result: { message_id: 77 } });
    });
    const send = (key: string, id: string, text: string) => t.fetch('/activity', {
      method: 'POST', headers: { authorization: 'Bearer ' + raw },
      body: JSON.stringify({ kind: 'text', key, id, text, epoch: 1 }),
    });
    const table = 'Name | Value\n---|---\nA | <script>';
    expect((await send('a', '1', 'Name | Val')).status).toBe(200);
    expect((await send('a', '2', table)).status).toBe(200);
    expect((await send('a', '2', table)).status).toBe(200);
    expect((await send('b', '3', table)).status).toBe(200);
    expect(sent.map(s => s.method)).toEqual(['sendMessage', 'editMessageText', 'editMessageText', 'sendRichMessage']);
    expect(sent[1].rich_message.html).toContain('<table');
    expect(sent[1].message_id).toBe(77);
    expect(sent[2].message_id).toBe(77);
    expect(sent[2].text).toContain('<b>Value</b>  &lt;script&gt;');
    expect(sent[3].rich_message.html).toContain('&lt;script&gt;');
    expect(sent[3].text).toBeUndefined();
  });

  test("Telegram 429 does not acknowledge activity and a retry can succeed", async () => {
    const t = convexTest(schema, modules), now = Date.now();
    const raw = "a".repeat(43);
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw))), b => b.toString(16).padStart(2, "0")).join("");
    await t.mutation(internal.state.createPair, { tokenHash: "t", pollHash: "p", credentialHash: hash, name: "device", expires: now + 10000 });
    await t.mutation(internal.state.consumePair, { tokenHash: "t", chat: "1", user: "1", now });
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    let calls = 0;
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(++calls === 1 ? { ok: false, error_code: 429, parameters: { retry_after: 3 } } : { ok: true, result: { message_id: 123 } }), { headers: { "content-type": "application/json" } }));
    const request = () => t.fetch("/activity", { method: "POST", headers: { authorization: `Bearer ${raw}` }, body: JSON.stringify({ kind: "text", id: "id", key: "key", text: "hello", epoch: 1 }) });
    const first = await request();
    expect(first.status).toBe(429);
    expect(await first.json()).toMatchObject({ retryAfter: 3 });
    expect((await request()).status).toBe(200);
    expect(calls).toBe(2);
  });
});

describe("agent live view", () => {
  // Produces initData exactly the way a Telegram client signs it.
  const fakeJpeg = (size = 900) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size, 7), Buffer.from([0xff, 0xd9])]);
  const sha256 = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), b => b.toString(16).padStart(2, "0")).join("");

  test("frames are pushed by the paired device, viewed only via valid initData, and expire", async () => {
    const t = convexTest(schema, modules), now = Date.now();
    process.env.TELEGRAM_BOT_TOKEN = "live-view-token"; process.env.TELEGRAM_WEBHOOK_SECRET = "webhook-secret";
    const cred = "c".repeat(43), credHash = await sha256(cred);
    await t.mutation(internal.state.createPair, { tokenHash: "t", pollHash: "p", credentialHash: credHash, name: "Laptop", expires: now + 10000 });
    await t.mutation(internal.state.consumePair, { tokenHash: "t", chat: "1", user: "1", now });
    const device: any = await t.query(internal.state.device, { credentialHash: credHash });
    expect(device.name).toBe("Laptop");
    const frameHeaders = { authorization: `Bearer ${cred}`, "x-seq": "0", "x-width": "960", "x-height": "540", "content-type": "application/octet-stream" };
    // Push validation: wrong credential, bad geometry, bad JPEG magic.
    expect((await t.fetch("/screen/frame", { method: "POST", headers: { ...frameHeaders, authorization: "Bearer wrong" }, body: fakeJpeg() })).status).toBe(401);
    expect((await t.fetch("/screen/frame", { method: "POST", headers: { ...frameHeaders, "x-width": "10" }, body: fakeJpeg() })).status).toBe(400);
    expect((await t.fetch("/screen/frame", { method: "POST", headers: frameHeaders, body: Buffer.alloc(600, 0) })).status).toBe(400);
    expect((await t.fetch("/screen/frame", { method: "POST", headers: frameHeaders, body: fakeJpeg() })).status).toBe(200);
    // View authorization: missing or wrongly signed initData is rejected.
    expect((await t.fetch("/screen/live")).status).toBe(401);
    expect((await t.fetch("/screen/live", { headers: { "x-init-data": makeInitData("wrong-token", 1) } })).status).toBe(401);
    const live = await t.fetch("/screen/live", { headers: { "x-init-data": makeInitData("live-view-token", 1) } });
    expect(live.status).toBe(200);
    expect(live.headers.get("x-seq")).toBe("0");
    expect(live.headers.get("content-type")).toBe("image/jpeg");
    expect((await live.arrayBuffer()).byteLength).toBeGreaterThan(500);
    // Another user has no device: explicit 409, never a frame leak.
    expect((await t.fetch("/screen/live", { headers: { "x-init-data": makeInitData("live-view-token", 2) } })).status).toBe(409);
    // An unchanged sequence number yields 204 instead of resending the frame.
    expect((await t.fetch("/screen/live", { headers: { "x-init-data": makeInitData("live-view-token", 1), "x-seq": "0" } })).status).toBe(204);
    // Status card for the same viewer.
    const state: any = await (await t.fetch("/app/state", { headers: { "x-init-data": makeInitData("live-view-token", 1) } })).json();
    expect(state).toMatchObject({ paired: true, name: "Laptop", live: true, width: 960, height: 540 });
    // A frame older than five seconds is stale for the viewer…
    const stale = fakeJpeg();
    await t.mutation(internal.state.putFrame, { device: device._id, seq: 1, frame: stale.buffer.slice(stale.byteOffset, stale.byteOffset + stale.byteLength), width: 960, height: 540, ts: now - 60000 });
    expect((await t.fetch("/screen/live", { headers: { "x-init-data": makeInitData("live-view-token", 1) } })).status).toBe(204);
    // …and cleanup removes it entirely, so nothing lingers on the relay.
    await t.mutation(internal.state.cleanup, {});
    expect(await t.query(internal.state.screenFrame, { device: device._id })).toBeNull();
    // Expired initData signatures cannot authorize viewing either.
    expect((await t.fetch("/screen/live", { headers: { "x-init-data": makeInitData("live-view-token", 1, Math.floor(Date.now() / 1000) - 90000) } })).status).toBe(401);
  });
});

describe("live screen share", () => {
  test("claimed commands carry the device owner id for admin checks", async () => {
    const t = convexTest(schema, modules), now = Date.now();
    await t.mutation(internal.state.createPair, { tokenHash: "t", pollHash: "p", credentialHash: "c", name: "laptop", expires: now + 10000 });
    await t.mutation(internal.state.consumePair, { tokenHash: "t", chat: "1", user: "1697152458", now });
    await t.mutation(internal.state.takeCommand, { credentialHash: "c", agent: "opencode", session: "s", now, controls: true });
    await t.mutation(internal.state.telegramCommand, { updateId: 1, user: "1697152458", chat: "1", text: "/live", now });
    const command: any = await t.mutation(internal.state.takeCommand, { credentialHash: "c", agent: "opencode", session: "s", now: now + 1000 });
    expect(command).toMatchObject({ authorized: true, text: "/live", user: "1697152458" });
  });

  test("result replies accept https URL buttons and reject everything else", async () => {
    const t = convexTest(schema, modules), now = Date.now();
    process.env.TELEGRAM_BOT_TOKEN = "live-btn-token"; process.env.TELEGRAM_WEBHOOK_SECRET = "webhook-secret";
    const cred = "c".repeat(43);
    const credHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(cred))), b => b.toString(16).padStart(2, "0")).join("");
    await t.mutation(internal.state.createPair, { tokenHash: "t", pollHash: "p", credentialHash: credHash, name: "laptop", expires: now + 10000 });
    await t.mutation(internal.state.consumePair, { tokenHash: "t", chat: "1", user: "1", now });
    await t.mutation(internal.state.takeCommand, { credentialHash: credHash, agent: "opencode", session: "s", now, controls: true });
    await t.mutation(internal.state.telegramCommand, { updateId: 1, user: "1", chat: "1", text: "/live", now });
    const command: any = await t.mutation(internal.state.takeCommand, { credentialHash: credHash, agent: "opencode", session: "s", now: now + 1000 });
    const calls: Array<{ url: string; body: string }> = [];
    vi.stubGlobal("fetch", async (url: string, init: any) => { calls.push({ url, body: init.body }); return new Response(JSON.stringify({ ok: true, result: { message_id: 5 } })); });
    const good = await t.fetch("/commands/result", { method: "POST", headers: { authorization: `Bearer ${cred}` }, body: JSON.stringify({ id: command.id, ok: true, text: "card", buttons: [[{ text: "Watch Live Screen", url: "https://vdo.ninja/?view=abc&autoview" }], [{ text: "Menu", data: "/menu" }]] }) });
    expect(good.status).toBe(200);
    const markup = JSON.parse(calls[0].body).reply_markup.inline_keyboard;
    expect(markup[0][0]).toEqual({ text: "Watch Live Screen", url: "https://vdo.ninja/?view=abc&autoview" });
    expect(markup[1][0]).toEqual({ text: "Menu", callback_data: "/menu" });
    for (const bad of ["http://vdo.ninja/x", "javascript:alert(1)", "https://x.com/a " + "y".repeat(600)]) {
      const rejected = await t.fetch("/commands/result", { method: "POST", headers: { authorization: `Bearer ${cred}` }, body: JSON.stringify({ id: command.id, ok: true, text: "card", buttons: [[{ text: "Bad", url: bad }]] }) });
      expect(rejected.status).toBe(400);
    }
  });
});
