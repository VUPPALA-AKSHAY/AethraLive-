/// <reference types="vite/client" />
import { afterEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";

const modules = import.meta.glob("./**/*.ts");
afterEach(() => { vi.unstubAllGlobals(); delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_WEBHOOK_SECRET; delete process.env.TELEGRAM_BOT_USERNAME; });

describe("relay pairing state", () => {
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

  test("session changes never forward an old task into the new session", async () => {
    const t = convexTest(schema, modules), now = Date.now();
    await t.mutation(internal.state.createPair, { tokenHash: "t", pollHash: "p", credentialHash: "c", name: "laptop", expires: now + 10000 });
    await t.mutation(internal.state.consumePair, { tokenHash: "t", chat: "1", user: "1", now });
    await t.mutation(internal.state.takeCommand, { credentialHash: "c", agent: "opencode", session: "original", now });
    await t.mutation(internal.state.telegramCommand, { updateId: 1, user: "1", chat: "1", text: "Task", now });
    expect(await t.mutation(internal.state.takeCommand, { credentialHash: "c", agent: "opencode", session: "different", now })).toEqual({ authorized: true });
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
    const largeResult = await t.fetch("/commands/result", { method: "POST", headers, body: JSON.stringify({ id: large.id, ok: true, text: "x\n".repeat(2000) }) });
    expect(largeResult.status).toBe(200);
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
    // Plain prompts still cannot cross into a different session: the mismatch poll deleted it.
    await t.mutation(internal.state.telegramCommand, { updateId: 3, user: "1", chat: "1", text: "Do work", now });
    expect(await t.mutation(internal.state.takeCommand, { credentialHash: "c", agent: "opencode", session: "unrelated", now })).toEqual({ authorized: true });
    // Requeued, the plain prompt is delivered to the device's current session.
    await t.mutation(internal.state.telegramCommand, { updateId: 4, user: "1", chat: "1", text: "Do work", now });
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
