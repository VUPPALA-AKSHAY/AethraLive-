import { internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";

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
    const device = await ctx.db.insert("devices", { credentialHash: pair.credentialHash, chat: args.chat, user: args.user, name: pair.name, revoked: false });
    await ctx.db.patch(pair._id, { device });
    return true;
  },
});

export const pairStatus = internalQuery({
  args: { pollHash: v.string(), now: v.number() },
  handler: async (ctx, args) => {
    const pair = await ctx.db.query("pairings").withIndex("by_poll", q => q.eq("pollHash", args.pollHash)).unique();
    if (!pair || pair.expires < args.now) return null;
    return { paired: !!pair.device, ...(pair.device ? { device: pair.device } : {}) };
  },
});

export const device = internalQuery({
  args: { credentialHash: v.string() },
  handler: async (ctx, args) => {
    const device = await ctx.db.query("devices").withIndex("by_credential", q => q.eq("credentialHash", args.credentialHash)).unique();
    return device && !device.revoked ? device : null;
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
  args: { updateId: v.number(), tokenHash: v.string(), chat: v.string(), user: v.string(), now: v.number() },
  handler: async (ctx, args) => {
    if (await ctx.db.query("updates").withIndex("by_update", q => q.eq("updateId", args.updateId)).unique()) return "duplicate" as const;
    await ctx.db.insert("updates", { updateId: args.updateId, completed: true });
    const pair = await ctx.db.query("pairings").withIndex("by_token", q => q.eq("tokenHash", args.tokenHash)).unique();
    if (!pair || pair.device || pair.expires < args.now) return "invalid" as const;
    const device = await ctx.db.insert("devices", { credentialHash: pair.credentialHash, chat: args.chat, user: args.user, name: pair.name, revoked: false });
    await ctx.db.patch(pair._id, { device });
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
    if (!device || device.revoked) return "revoked";
    if (args.epoch < (device.epoch ?? 0)) return "stale";
    await ctx.db.patch(args.id, { epoch: args.epoch }); return "ok";
  },
});

export const limitedPair = internalMutation({
  args: { tokenHash: v.string(), pollHash: v.string(), credentialHash: v.string(), name: v.string(), expires: v.number(), now: v.number() },
  handler: async (ctx, args) => {
    const limit = await ctx.db.query("limits").withIndex("by_key", q => q.eq("key", "pairings")).unique();
    if (limit && args.now - limit.start < 60000 && limit.count >= 100) return false;
    if (!limit) await ctx.db.insert("limits", { key: "pairings", start: args.now, count: 1 });
    else if (args.now - limit.start >= 60000) await ctx.db.patch(limit._id, { start: args.now, count: 1 });
    else await ctx.db.patch(limit._id, { count: limit.count + 1 });
    const { now: _now, ...pair } = args;
    await ctx.db.insert("pairings", pair); return true;
  },
});

export const claim = internalMutation({
  args: { id: v.id("devices"), epoch: v.number(), operation: v.string(), fingerprint: v.string(), owner: v.string(), now: v.number(), key: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const device = await ctx.db.get(args.id);
    if (!device || device.revoked) return { status: "revoked" as const };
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
  args: { updateId: v.number(), user: v.string(), chat: v.string(), text: v.string(), now: v.number() },
  handler: async (ctx, args) => {
    const previous = await ctx.db.query("updates").withIndex("by_update", q => q.eq("updateId", args.updateId)).unique();
    if (previous) return null;
    await ctx.db.insert("updates", { updateId: args.updateId, completed: true });
    const devices = (await ctx.db.query("devices").withIndex("by_user", q => q.eq("user", args.user)).collect()).filter(d => !d.revoked && d.chat === args.chat && (d.lastSeen ?? 0) >= args.now - 20000);
    if (args.text === "/devices") return devices.length ? "Active devices:\n" + devices.map(d => `${d.name} · ${d.agent}\n/use ${d._id}`).join("\n") : "No active prompt-capable devices. Start an OpenCode watcher first.";
    if (args.text.startsWith("/use ")) {
      const target = devices.find(d => d._id === args.text.slice(5).trim());
      if (!target) return "Device not available. Send /devices to see your active devices.";
      const selection = await ctx.db.query("selections").withIndex("by_user", q => q.eq("user", args.user)).unique();
      if (selection) await ctx.db.patch(selection._id, { device: target._id });
      else await ctx.db.insert("selections", { user: args.user, device: target._id });
      return `Selected ${target.name} (${target.agent}). Your next message goes to its active session.`;
    }
    if (args.text.startsWith("/")) {
      const selection = await ctx.db.query("selections").withIndex("by_user", q => q.eq("user", args.user)).unique();
      const device = selection ? devices.find(d => d._id === selection.device) : devices.length === 1 ? devices[0] : undefined;
      if (!device || !device.session) return devices.length ? "Select an active device with /devices before sending a command." : "No active device. Start an OpenCode watcher first.";
      if (device.controls !== true) return `${device.name} is running an older aethralive without remote commands. On the laptop run: npm install -g aethralive@latest, then start it again.`;
      const pending = await ctx.db.query("commands").withIndex("by_device", q => q.eq("device", device._id).eq("delivered", false)).take(10);
      if (pending.length >= 10) return "The device task queue is full. Try again later.";
      await ctx.db.insert("commands", { device: device._id, session: device.session, text: args.text, created: args.now, delivered: false });
      return `Command queued for ${device.name}.`;
    }
    if (!args.text.trim() || args.text.length > 4000) return "Task must contain 1–4000 characters.";
    const selection = await ctx.db.query("selections").withIndex("by_user", q => q.eq("user", args.user)).unique();
    const device = selection ? devices.find(d => d._id === selection.device) : devices.length === 1 ? devices[0] : undefined;
    if (!device || !device.session) return devices.length ? "Select an active device with /devices before sending a task." : "No active prompt-capable device. Start an OpenCode watcher first.";
    const pending = await ctx.db.query("commands").withIndex("by_device", q => q.eq("device", device._id).eq("delivered", false)).take(10);
    if (pending.length >= 10) return "The device task queue is full. Try again later.";
    await ctx.db.insert("commands", { device: device._id, session: device.session, text: args.text, created: args.now, delivered: false });
    return `Task queued for ${device.name} (${device.agent}).`;
  },
});

// Marking a task delivered before returning it avoids executing it twice after
// reconnect, at the cost of possible loss if the client crashes afterward.
export const takeCommand = internalMutation({
  args: { credentialHash: v.string(), agent: v.string(), session: v.string(), now: v.number(), controls: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const device = await ctx.db.query("devices").withIndex("by_credential", q => q.eq("credentialHash", args.credentialHash)).unique();
    if (!device || device.revoked) return { authorized: false as const };
    await ctx.db.patch(device._id, { lastSeen: args.now, agent: args.agent, session: args.session, ...(args.controls === undefined ? {} : { controls: args.controls }) });
    const command = await ctx.db.query("commands").withIndex("by_device", q => q.eq("device", device._id).eq("delivered", false)).first();
    if (!command) return { authorized: true as const };
    // Slash commands may retarget the session themselves (/continue, /new), so only
    // plain prompts are dropped on a session mismatch. Age still expires everything.
    if (command.created < args.now - 600000 || (!command.text.startsWith("/") && command.session !== args.session)) { await ctx.db.delete(command._id); return { authorized: true as const }; }
    await ctx.db.patch(command._id, { delivered: true });
    return { authorized: true as const, text: command.text, id: command._id };
  },
});

export const finishCommand = internalMutation({
  args: { credentialHash: v.string(), command: v.id("commands"), text: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const device = await ctx.db.query("devices").withIndex("by_credential", q => q.eq("credentialHash", args.credentialHash)).unique();
    if (!device || device.revoked) return null;
    const command = await ctx.db.get(args.command);
    if (!command || command.device !== device._id || !command.delivered) return null;
    await ctx.db.delete(command._id);
    const text = args.text === undefined ? undefined : args.text.slice(0, 4000);
    return { chat: device.chat, ...(text && text.trim() ? { text } : {}) };
  },
});

// Temporary diagnostic lens for the live command chain. Remove after debugging.
export const debugState = internalQuery({
  args: {},
  handler: async ctx => {
    const now = Date.now();
    const devices = await ctx.db.query("devices").collect();
    const commands = await ctx.db.query("commands").collect();
    return {
      now,
      devices: devices.map(d => ({ id: d._id, name: d.name, chat: d.chat, controls: d.controls ?? null, session: d.session ?? null, revoked: d.revoked, lastSeenAgeMs: d.lastSeen === undefined ? null : now - d.lastSeen })),
      commands: commands.map(c => ({ id: c._id, device: c.device, session: c.session, text: c.text, createdAgeMs: now - c.created, delivered: c.delivered })),
    };
  },
});

export const cleanup = internalMutation({
  args: {},
  handler: async ctx => {
    const now = Date.now();
    const pairs = await ctx.db.query("pairings").withIndex("by_expiry", q => q.lt("expires", now)).take(1000);
    const tasks = await ctx.db.query("commands").withIndex("by_created", q => q.lt("created", now - 600000)).take(1000);
    const updates = await ctx.db.query("updates").withIndex("by_creation_time", q => q.lt("_creationTime", now - 7 * 86400000)).take(1000);
    for (const row of [...pairs, ...tasks, ...updates]) await ctx.db.delete(row._id);
  },
});
