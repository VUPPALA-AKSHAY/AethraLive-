import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  pairings: defineTable({ mcp: v.optional(v.boolean()), tokenHash: v.string(), codeHash: v.optional(v.string()), pollHash: v.string(), credentialHash: v.string(), name: v.string(), expires: v.number(), device: v.optional(v.id("devices")) })
    .index("by_token", ["tokenHash"]).index("by_code", ["codeHash"]).index("by_poll", ["pollHash"]).index("by_expiry", ["expires"]),
  devices: defineTable({ handoffHash: v.optional(v.string()), resumeRequested: v.optional(v.number()), leaseUntil: v.optional(v.number()), credentialHash: v.string(), chat: v.string(), user: v.string(), name: v.string(), revoked: v.boolean(), epoch: v.optional(v.number()), lastSeen: v.optional(v.number()), agent: v.optional(v.string()), session: v.optional(v.string()), controls: v.optional(v.boolean()), features: v.optional(v.array(v.string())),
    desktop: v.optional(v.union(v.literal('codex'), v.literal('claude'), v.literal('antigravity'))),
    slash: v.optional(v.array(v.string())), menuRetryAt: v.optional(v.number()) })
    .index("by_handoff", ["handoffHash"]).index("by_credential", ["credentialHash"]).index("by_user", ["user"]),
  receipts: defineTable({ device: v.id("devices"), operation: v.string(), fingerprint: v.string() })
    .index("by_operation", ["device", "operation"]),
  messages: defineTable({ device: v.id("devices"), key: v.string(), message: v.number() })
    .index("by_key", ["device", "key"]),
  limits: defineTable({ key: v.string(), start: v.number(), count: v.number() }).index("by_key", ["key"]),
  locks: defineTable({ device: v.id("devices"), owner: v.string(), expires: v.number() }).index("by_device", ["device"]),
  updates: defineTable({ updateId: v.number(), completed: v.boolean() }).index("by_update", ["updateId"]),
  selections: defineTable({ user: v.string(), device: v.id("devices") }).index("by_user", ["user"]),
  commands: defineTable({ device: v.id("devices"), agent: v.optional(v.string()), session: v.string(), text: v.string(), created: v.number(), delivered: v.boolean(), sourceMessage: v.optional(v.number()) }).index("by_device", ["device", "delivered", "created"]).index("by_created", ["created"]),
  screens: defineTable({ device: v.id("devices"), seq: v.number(), frame: v.bytes(), width: v.number(), height: v.number(), ts: v.number() })
    .index("by_device", ["device"]).index("by_ts", ["ts"]),
});
