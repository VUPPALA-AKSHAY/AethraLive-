import { internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { disconnectedMenu, openSearch, searchPrompt } from "../src/catalog";
import { MCP_LEASE_MS, mcpStarting, mcpReconnecting, mcpParked, resumeCommand, resumeWaiting, mcpEnded, pairingHelp } from "../src/pairing";

const active = (device: { revoked: boolean; leaseUntil?: number }, now = Date.now()) =>
  !device.revoked && (device.leaseUntil === undefined || device.leaseUntil > now);

// CLI administrator-only migration. Device credentials stay hashed.
export const importDevice = internalMutation({
  args: { credentialHash: v.string(), chat: v.string(), user: v.string(), name: v.string(), revoked: v.boolean() },
  handler: async (ctx, args) => {
    if (!/^[a-f0-9]{64}$/.test(args.credentialHash) || !/^[0-9]+$/.test(args.user) || args.chat !== args.user || args.name.length > 100) throw new Error("Invalid device migration.");
    const old = await ctx.db.query("devices").withIndex("by_credential", q => q.eq("credentialHash", args.credentialHash)).unique();
    if (old) {
      if (old.chat !== args.chat || old.user !== args.user) throw new Error("Device ownership mismatch.");
      if (args.revoked && !old.revoked) await ctx.db.patch(old._id, { revoked: true });
      return old._id;
    }
    return await ctx.db.insert("devices", args);
  },
});

// These functions are internal: public callers may only access the validated HTTP API.
export const createPair = internalMutation({
  args: { tokenHash: v.string(), pollHash: v.string(), credentialHash: v.string(), name: v.string(), expires: v.number() },
  handler: async (ctx, args) => { await ctx.db.insert("pairings", args); },
});

export const consumePair = internalMutation({
  args: { tokenHash: v.string(), chat: v.string(), user: v.string(), now: v.number() },
  handler: async (ctx, args) => {
    const pair = await ctx.db.query("pairings").withIndex("by_token", q => q.eq("tokenHash", args.tokenHash)).unique();
    if (!pair || pair.device || pair.expires < args.now) return false;
    const device = await ctx.db.insert("devices", { credentialHash: pair.credentialHash, chat: args.chat, user: args.user, name: pair.name, revoked: false, ...(pair.mcp ? { leaseUntil: args.now + MCP_LEASE_MS } : {}) });
    await ctx.db.patch(pair._id, { device });
    return true;
  },
});

// Serialize disconnect with the Telegram Start webhook, including before the
// watcher learns the device ID. Permanent CLI pairings are separate.
export const cancelMcp = internalMutation({
  args: { pollHash: v.string() },
  handler: async (ctx, { pollHash }) => {
    const pair = await ctx.db.query("pairings").withIndex("by_poll", q => q.eq("pollHash", pollHash)).unique();
    if (!pair?.mcp) return;
    if (pair.device) await ctx.db.patch(pair.device, { revoked: true });
    await ctx.db.delete(pair._id);
  },
});

export const pairStatus = internalQuery({
  args: { pollHash: v.string(), now: v.number() },
  handler: async (ctx, args) => {
    const pair = await ctx.db.query("pairings").withIndex("by_poll", q => q.eq("pollHash", args.pollHash)).unique();
    if (!pair || pair.expires < args.now) return null;
    if (pair.device) { const device = await ctx.db.get(pair.device); if (!device || !active(device)) return null; }
    return { paired: !!pair.device, ...(pair.device ? { device: pair.device } : {}) };
  },
});

export const device = internalQuery({
  args: { credentialHash: v.string() },
  handler: async (ctx, args) => {
    const device = await ctx.db.query("devices").withIndex("by_credential", q => q.eq("credentialHash", args.credentialHash)).unique();
    return device && active(device) ? device : null;
  },
});

export const handoff = internalMutation({
  args: { action: v.union(v.literal("arm"), v.literal("clear"), v.literal("park"), v.literal("claim")), auth: v.string(), key: v.optional(v.string()), name: v.optional(v.string()) },
  handler: async (ctx, { action, auth, key, name }) => {
    const device = action === "claim"
      ? await ctx.db.query("devices").withIndex("by_handoff", q => q.eq("handoffHash", auth)).unique()
      : await ctx.db.query("devices").withIndex("by_credential", q => q.eq("credentialHash", auth)).unique();
    if (!device || device.revoked || device.leaseUntil === undefined) return null;
    if (action === "claim" && key && name) {
      if (device.credentialHash === key) return { device: device._id };
      await ctx.db.patch(device._id, { revoked: true, handoffHash: undefined });
      const next = await ctx.db.insert("devices", { name, credentialHash: key, handoffHash: auth, resumeRequested: device.resumeRequested, chat: device.chat, user: device.user, revoked: false, leaseUntil: Date.now() + MCP_LEASE_MS });
      const selected = await ctx.db.query("selections").withIndex("by_user", q => q.eq("user", device.user)).unique();
      if (selected?.device === device._id) await ctx.db.patch(selected._id, { device: next });
      return { device: next };
    }
    if (!active(device)) return null;
    if (action === "park" && device.handoffHash) await ctx.db.patch(device._id, { leaseUntil: 0, lastSeen: undefined });
    else if (action === "clear") await ctx.db.patch(device._id, { handoffHash: undefined, resumeRequested: undefined });
    else if (action === "arm" && key) await ctx.db.patch(device._id, { handoffHash: key });
    else return null;
    return { device: device._id };
  },
});

export const revokeDevice = internalMutation({
  args: { id: v.id("devices") },
  handler: async (ctx, args) => { const row = await ctx.db.get(args.id); if (row) await ctx.db.patch(args.id, { revoked: true }); },
});

export const revokeUser = internalMutation({
  args: { user: v.string() },
  handler: async (ctx, args) => {
    const devices = await ctx.db.query("devices").withIndex("by_user", q => q.eq("user", args.user)).collect();
    for (const device of devices) await ctx.db.patch(device._id, { revoked: true });
  },
});

export const consumePairUpdate = internalMutation({
  args: { updateId: v.number(), tokenHash: v.string(), code: v.optional(v.boolean()), chat: v.string(), user: v.string(), now: v.number() },
  handler: async (ctx, args) => {
    if (await ctx.db.query("updates").withIndex("by_update", q => q.eq("updateId", args.updateId)).unique()) return "duplicate" as const;
    await ctx.db.insert("updates", { updateId: args.updateId, completed: true });
    if (args.chat !== args.user) return "invalid" as const;
    const key = `pair-attempt:${args.user}`;
    const limit = await ctx.db.query("limits").withIndex("by_key", q => q.eq("key", key)).unique();
    if (limit && args.now - limit.start < 60000 && limit.count >= 10) return "limited" as const;
    if (!limit) await ctx.db.insert("limits", { key, start: args.now, count: 1 });
    else await ctx.db.patch(limit._id, { start: args.now - limit.start >= 60000 ? args.now : limit.start, count: args.now - limit.start >= 60000 ? 1 : limit.count + 1 });
    const pair = args.code
      ? await ctx.db.query("pairings").withIndex("by_code", q => q.eq("codeHash", args.tokenHash)).unique()
      : await ctx.db.query("pairings").withIndex("by_token", q => q.eq("tokenHash", args.tokenHash)).unique();
    if (!pair || pair.expires < args.now || (pair.mcp && args.code)) return "invalid" as const;
    if (pair.device) {
      const device = await ctx.db.get(pair.device);
      return device && active(device) && device.user === args.user && device.chat === args.chat ? "already" as const : "invalid" as const;
    }
    const device = await ctx.db.insert("devices", { credentialHash: pair.credentialHash, chat: args.chat, user: args.user, name: pair.name, revoked: false, ...(pair.mcp ? { leaseUntil: args.now + MCP_LEASE_MS } : {}) });
    await ctx.db.patch(pair._id, { device });
    const selection = await ctx.db.query("selections").withIndex("by_user", q => q.eq("user", args.user)).unique();
    if (selection) await ctx.db.patch(selection._id, { device });
    else await ctx.db.insert("selections", { user: args.user, device });
    return "paired" as const;
  },
});

export const revokeUserUpdate = internalMutation({
  args: { updateId: v.number(), user: v.string() },
  handler: async (ctx, args) => {
    if (await ctx.db.query("updates").withIndex("by_update", q => q.eq("updateId", args.updateId)).unique()) return false;
    await ctx.db.insert("updates", { updateId: args.updateId, completed: true });
    const devices = await ctx.db.query("devices").withIndex("by_user", q => q.eq("user", args.user)).collect();
    for (const device of devices) await ctx.db.patch(device._id, { revoked: true });
    return true;
  },
});

export const setEpoch = internalMutation({
  args: { id: v.id("devices"), epoch: v.number() },
  handler: async (ctx, args) => {
    const device = await ctx.db.get(args.id);
    if (!device || !active(device)) return "revoked";
    if (args.epoch < (device.epoch ?? 0)) return "stale";
    await ctx.db.patch(args.id, { epoch: args.epoch }); return "ok";
  },
});

export const limitedPair = internalMutation({
  args: { mcp: v.optional(v.boolean()), tokenHash: v.string(), codeHash: v.optional(v.string()), pollHash: v.string(), credentialHash: v.string(), name: v.string(), expires: v.number(), now: v.number() },
  handler: async (ctx, args) => {
    const limit = await ctx.db.query("limits").withIndex("by_key", q => q.eq("key", "pairings")).unique();
    if (limit && args.now - limit.start < 60000 && limit.count >= 100) return false;
    if (!limit) await ctx.db.insert("limits", { key: "pairings", start: args.now, count: 1 });
    else if (args.now - limit.start >= 60000) await ctx.db.patch(limit._id, { start: args.now, count: 1 });
    else await ctx.db.patch(limit._id, { count: limit.count + 1 });
    const { now: _now, ...pair } = args;
    if (args.codeHash && await ctx.db.query("pairings").withIndex("by_code", q => q.eq("codeHash", args.codeHash)).first()) return false;
    await ctx.db.insert("pairings", pair); return true;
  },
});

export const claim = internalMutation({
  args: { id: v.id("devices"), epoch: v.number(), operation: v.string(), fingerprint: v.string(), owner: v.string(), now: v.number(), key: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const device = await ctx.db.get(args.id);
    if (!device || !active(device)) return { status: "revoked" as const };
    if (device.epoch !== undefined && device.epoch !== args.epoch) return { status: "stale" as const };
    const receipt = await ctx.db.query("receipts").withIndex("by_operation", q => q.eq("device", args.id).eq("operation", args.operation)).unique();
    if (receipt) return { status: receipt.fingerprint === args.fingerprint ? "done" as const : "conflict" as const };
    const lock = await ctx.db.query("locks").withIndex("by_device", q => q.eq("device", args.id)).unique();
    if (lock && lock.expires > args.now) return { status: "busy" as const };
    if (lock) await ctx.db.patch(lock._id, { owner: args.owner, expires: args.now + 55000 });
    else await ctx.db.insert("locks", { device: args.id, owner: args.owner, expires: args.now + 55000 });
    const message = args.key ? await ctx.db.query("messages").withIndex("by_key", q => q.eq("device", args.id).eq("key", args.key!)).unique() : null;
    return { status: "claimed" as const, chat: device.chat, message: message?.message };
  },
});

export const finish = internalMutation({
  args: { id: v.id("devices"), owner: v.string(), operation: v.string(), fingerprint: v.string(), key: v.optional(v.string()), message: v.optional(v.number()), success: v.boolean() },
  handler: async (ctx, args) => {
    const lock = await ctx.db.query("locks").withIndex("by_device", q => q.eq("device", args.id)).unique();
    if (!lock || lock.owner !== args.owner) return false;
    if (args.success) {
      const receipt = await ctx.db.query("receipts").withIndex("by_operation", q => q.eq("device", args.id).eq("operation", args.operation)).unique();
      if (!receipt) await ctx.db.insert("receipts", { device: args.id, operation: args.operation, fingerprint: args.fingerprint });
      if (args.key && args.message !== undefined) {
        const old = await ctx.db.query("messages").withIndex("by_key", q => q.eq("device", args.id).eq("key", args.key!)).unique();
        if (old) await ctx.db.patch(old._id, { message: args.message });
        else await ctx.db.insert("messages", { device: args.id, key: args.key, message: args.message });
      }
    }
    await ctx.db.delete(lock._id); return true;
  },
});

// Accept Telegram tasks only from the owner of an active paired device. The update id
// and queue write commit together so webhook retries cannot submit a task twice.
export const telegramCommand = internalMutation({
  args: { updateId: v.number(), user: v.string(), chat: v.string(), text: v.string(), now: v.number(), sourceMessage: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const previous = await ctx.db.query("updates").withIndex("by_update", q => q.eq("updateId", args.updateId)).unique();
    if (previous) return null;
    await ctx.db.insert("updates", { updateId: args.updateId, completed: true });
    const history = (await ctx.db.query("devices").withIndex("by_user", q => q.eq("user", args.user)).collect()).filter(d => d.chat === args.chat);
    const paired = history.filter(d => active(d, args.now));
    const devices = paired.filter(d => (d.lastSeen ?? 0) >= args.now - 20000 && d.session);
    const selected = await ctx.db.query("selections").withIndex("by_user", q => q.eq("user", args.user)).unique();
    const parked = history.find(d => d._id === selected?.device && d.handoffHash && !d.revoked && !active(d, args.now));
    const waiting = history.find(d => d._id === selected?.device && d.handoffHash && !d.revoked && !devices.some(live => live._id === d._id));
    if (waiting && (resumeCommand.test(args.text) || args.text === '/pause')) {
      const resume = resumeCommand.test(args.text);
      await ctx.db.patch(waiting._id, { resumeRequested: resume ? args.now : undefined });
      return resume ? resumeWaiting : mcpParked;
    }
    if (parked && !args.text.startsWith('/use ') && (args.text !== '/devices' || !devices.length)) return mcpParked;
    if (!paired.length && history.some(d => d.leaseUntil !== undefined)) return mcpEnded;
    const target = paired.find(d => d._id === selected?.device) ?? (paired.length === 1 ? paired[0] : undefined);
    if (target?.controls && openSearch(args.text)) return searchPrompt;
    // The selected MCP device can be starting even when another device is online.
    if (target?.leaseUntil !== undefined && !devices.some(d => d._id === target._id) &&
        !args.text.startsWith('/use ') && (args.text !== '/devices' || !devices.length)) {
      return target.lastSeen === undefined ? mcpStarting
        : disconnectedMenu(args.text, target.features ?? [], true, target) ?? mcpReconnecting;
    }
    const offline = paired.length ? 'Your Telegram is paired, but the laptop watcher is offline or still connecting. Run npx aethralive on that laptop. No new QR is needed. Wait for "Streaming" in the terminal, then send your task.' : 'No active connection. ' + pairingHelp;
    if (args.text === '/start' || args.text === '/help') return devices.length ? 'Connected. Send a task to continue your session, or use /menu for controls and /sessions to change chats. Use /pause to mute updates and /continue to resume. Use /devices if you have multiple laptops.' : offline;
    if (args.text === "/devices") return devices.length ? "Active devices:\n" + devices.map(d => `${d.name} · ${d.agent}\n/use ${d._id}`).join("\n") : offline;
    if (args.text.startsWith("/use ")) {
      const target = devices.find(d => d._id === args.text.slice(5).trim());
      if (!target) return "Device not available. Send /devices to see your active devices.";
      if (selected) await ctx.db.patch(selected._id, { device: target._id });
      else await ctx.db.insert("selections", { user: args.user, device: target._id });
      return `Selected ${target.name} (${target.agent}). Your next message goes to its active session.`;
    }
    if (args.text.startsWith("/")) {
      const device = selected && paired.some(d => d._id === selected.device) ? devices.find(d => d._id === selected.device) : devices.length === 1 ? devices[0] : undefined;
      if (!device || !device.session) return devices.length ? "Select an active device with /devices before sending a command." : offline;
      if (device.controls !== true) return `${device.name} is running an older aethralive without remote commands. On the laptop run: npm install -g aethralive@latest, then start it again.`;
      const pending = await ctx.db.query("commands").withIndex("by_device", q => q.eq("device", device._id).eq("delivered", false)).take(10);
      if (pending.length >= 10) return "The device task queue is full. Try again later.";
      await ctx.db.insert("commands", { device: device._id, agent: device.agent, session: device.session, text: args.text, created: args.now, delivered: false, ...(args.sourceMessage === undefined ? {} : { sourceMessage: args.sourceMessage }) });
      return `Command queued for ${device.name}.`;
    }
    if (!args.text.trim() || args.text.length > 4000) return "Task must contain 1–4000 characters.";
    const device = selected && paired.some(d => d._id === selected.device) ? devices.find(d => d._id === selected.device) : devices.length === 1 ? devices[0] : undefined;
    if (!device || !device.session) return devices.length ? "Select an active device with /devices before sending a task." : offline;
    const pending = await ctx.db.query("commands").withIndex("by_device", q => q.eq("device", device._id).eq("delivered", false)).take(10);
    if (pending.length >= 10) return "The device task queue is full. Try again later.";
    await ctx.db.insert("commands", { device: device._id, agent: device.agent, session: device.session, text: args.text, created: args.now, delivered: false });
    return `Task queued for ${device.name} (${device.agent}).`;
  },
});

export const retryMenu = internalMutation({
  args: { device: v.id("devices"), at: v.number() },
  handler: async (ctx, args) => {
    const device = await ctx.db.get(args.device);
    if (device && active(device)) await ctx.db.patch(args.device, { menuRetryAt: Math.min(device.menuRetryAt ?? args.at, args.at) });
  },
});

// Marking a task delivered before returning it avoids executing it twice after
// reconnect, at the cost of possible loss if the client crashes afterward.
export const takeCommand = internalMutation({
  args: { credentialHash: v.string(), agent: v.string(), session: v.string(), now: v.number(), controls: v.optional(v.boolean()), heartbeatOnly: v.optional(v.boolean()), features: v.optional(v.array(v.string())), epoch: v.optional(v.number()),
    desktop: v.optional(v.union(v.literal('codex'), v.literal('claude'), v.literal('antigravity'))), slash: v.optional(v.array(v.string())) },
  handler: async (ctx, args) => {
    const device = await ctx.db.query("devices").withIndex("by_credential", q => q.eq("credentialHash", args.credentialHash)).unique();
    if (!device || !active(device, args.now)) return { authorized: false as const };
    if (args.epoch !== undefined && device.epoch !== undefined && args.epoch < device.epoch) return { authorized: true as const };
    const changed = args.features && (device.agent !== args.agent || device.features?.join() !== args.features.join() ||
      device.desktop !== args.desktop || device.slash?.join() !== args.slash?.join() ||
      (device.menuRetryAt !== undefined && args.now >= device.menuRetryAt) || args.now - (device.lastSeen ?? 0) > 20000);
    const seen = Math.max(device.lastSeen ?? 0, args.now);
    await ctx.db.patch(device._id, { lastSeen: seen, ...(device.leaseUntil !== undefined ? { leaseUntil: seen + MCP_LEASE_MS } : {}),
      agent: args.agent, session: args.session, features: args.features, desktop: args.desktop, slash: args.slash,
      ...(changed ? { menuRetryAt: undefined } : {}), ...(args.controls === undefined ? {} : { controls: args.controls }) });
    const presence = { authorized: true as const, ...(changed ? { menuUser: device.user } : {}) };
    if (args.heartbeatOnly) return presence;
    if (device.resumeRequested !== undefined) {
      await ctx.db.patch(device._id, { resumeRequested: undefined });
      if (device.handoffHash && device.resumeRequested >= args.now - 600000) {
        const id = await ctx.db.insert("commands", { device: device._id, agent: args.agent, session: args.session, text: '/continue', created: args.now, delivered: true });
        return { ...presence, text: '/continue', id, user: device.user };
      }
    }
    const command = await ctx.db.query("commands").withIndex("by_device", q => q.eq("device", device._id).eq("delivered", false)).first();
    if (!command) return presence;
    // A prompt typed while /new or /sessions switches the chat must follow the
    // device's current session. Deleting it on a session mismatch loses the task
    // silently, which is exactly what users see when they type during a switch.
    if (command.created < args.now - 600000) { await ctx.db.delete(command._id); return presence; }
    // Pre-upgrade queue entries were exclusively for OpenCode. Never replay
    // a prompt or approval into a different agent after switching runtimes.
    if ((command.agent ?? 'opencode') !== args.agent) {
      await ctx.db.delete(command._id);
      return { ...presence, skipped: device.chat };
    }
    await ctx.db.patch(command._id, { delivered: true, session: args.session });
    return { ...presence, text: command.text, id: command._id, user: device.user };
  },
});

export const finishCommand = internalMutation({
  args: { credentialHash: v.string(), command: v.id("commands"), text: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const device = await ctx.db.query("devices").withIndex("by_credential", q => q.eq("credentialHash", args.credentialHash)).unique();
    if (!device || !active(device)) return null;
    const command = await ctx.db.get(args.command);
    if (!command || command.device !== device._id || !command.delivered) return null;
    await ctx.db.delete(command._id);
    const text = args.text === undefined ? undefined : args.text.slice(0, 4600);
    return { chat: device.chat, ...(command.sourceMessage === undefined ? {} : { sourceMessage: command.sourceMessage }), ...(text && text.trim() ? { text } : {}) };
  },
});

// Live-view screen frames. One row per device holds only the newest frame;
// viewer authorization happens in the HTTP layer (Telegram initData HMAC).
export const putFrame = internalMutation({
  args: { device: v.id("devices"), seq: v.number(), frame: v.bytes(), width: v.number(), height: v.number(), ts: v.number() },
  handler: async (ctx, args) => {
    const row = await ctx.db.query("screens").withIndex("by_device", q => q.eq("device", args.device)).unique();
    if (row) await ctx.db.patch(row._id, { seq: args.seq, frame: args.frame, width: args.width, height: args.height, ts: args.ts });
    else await ctx.db.insert("screens", args);
  },
});

export const screenFrame = internalQuery({
  args: { device: v.id("devices") },
  handler: async (ctx, args) => await ctx.db.query("screens").withIndex("by_device", q => q.eq("device", args.device)).unique(),
});

// The Telegram user of a verified initData maps to at most one viewer target:
// the explicit selection when it still belongs to them, else their only device.
export const viewerDevice = internalQuery({
  args: { user: v.string() },
  handler: async (ctx, args) => {
    const owned = (await ctx.db.query("devices").withIndex("by_user", q => q.eq("user", args.user)).collect()).filter(d => active(d));
    if (!owned.length) return null;
    const selection = await ctx.db.query("selections").withIndex("by_user", q => q.eq("user", args.user)).unique();
    const selected = selection && owned.some(d => d._id === selection.device) ? owned.find(d => d._id === selection.device) : undefined;
    return selected ?? (owned.length === 1 ? owned[0] : null);
  },
});

export const cleanup = internalMutation({
  args: {},
  handler: async ctx => {
    const now = Date.now();
    const pairs = await ctx.db.query("pairings").withIndex("by_expiry", q => q.lt("expires", now)).take(1000);
    const tasks = await ctx.db.query("commands").withIndex("by_created", q => q.lt("created", now - 600000)).take(1000);
    const updates = await ctx.db.query("updates").withIndex("by_creation_time", q => q.lt("_creationTime", now - 7 * 86400000)).take(1000);
    // Screen frames are transient: a stream that stopped more than a minute ago
    // must leave nothing behind, so a stopped session never lingers on the relay.
    const screens = await ctx.db.query("screens").withIndex("by_ts", q => q.lt("ts", now - 60000)).take(1000);
    for (const row of [...pairs, ...tasks, ...updates, ...screens]) await ctx.db.delete(row._id);
  },
});
