# AethraLive

Actual coding-agent activity in your private Telegram chat: readable streaming replies, expandable thoughts and tool cards, full output attachments, and automatic pause when a run stops. Send the next task from Telegram to your selected OpenCode session. Activity is forwarded without AI summaries.

Formerly CodeRemote. All users share [@AethraLiveBot](https://t.me/AethraLiveBot), with separate private pairings. The shared relay is hosted on Convex at `https://standing-armadillo-358.convex.site`. The CLI is published as [`aethralive`](https://www.npmjs.com/package/aethralive).

## Start using AethraLive

Requires Node.js 24+ and an existing supported coding agent. Run:

```powershell
npx.cmd aethralive
```

Scan the QR code or open the pairing link, tap **Start** in Telegram, then select your OpenCode session. Keep the watcher and OpenCode running. Send a message in Telegram to queue the next task in that same session; its activity streams back here. With multiple active devices, send `/devices` and choose one with `/use <device-id>`. End users do not need a bot token, a separate bot, a server, or a relay URL.

For a global installation, use `npm.cmd install --global aethralive`, then `aethralive`. Codex and JSONL currently support viewing activity only; Telegram task submission is implemented for OpenCode.

Existing installations retain their saved relay. If you intentionally want to move an older local pairing to the shared bot, stop its watcher, run `aethralive unpair`, then pair again with `aethralive connect`. A self-hosted relay remains supported through `--relay`.

## Run locally (relay owner only)

Requires Node.js 24+, a supported source, and one Telegram bot from [BotFather](https://t.me/BotFather). The bot and token are configured **once by the relay owner**; do not ask every AethraLive user to create a bot.

```powershell
npm.cmd install
npm.cmd run build
# First setup only: do not overwrite an existing configured .env
Copy-Item .env.example .env
```

Save `TELEGRAM_BOT_TOKEN` directly in the relay owner's `.env`. Never commit, embed, or distribute it. Start the single shared relay:

```powershell
npm.cmd run relay
```

In another terminal, with your coding agent running:

```powershell
npm.cmd start
```

On first run, the terminal shows a unique QR code, a clickable Telegram pairing link, and the path to a QR image **before looking for an agent**. Scan the QR or open the link and tap Start. Then choose your agent/session. If `t.me` is inaccessible, open the bot in Telegram and send the exact `/start TOKEN` command printed in the terminal. Pairings expire in ten minutes and work once. Used/expired QR images are removed when the command finishes.

Use `npm.cmd start -- connect` (or `aethralive connect` after installation) to pair by itself without an agent installed/running. Already-paired installations show their bot link and keep their existing pairing; no fresh QR is required. Installation does not launch a hidden postinstall process: users explicitly run `npx aethralive` or the installed `aethralive` command.

The published CLI defaults to the shared Convex relay. When testing a local owner relay, select it explicitly with `--relay http://127.0.0.1:8787` or `AETHRALIVE_RELAY`. End users do not need BotFather, a bot token, or a second relay.

The relay holds the bot token and determines the recipient from the authenticated device. Each user's chat is isolated. Run only one relay/update receiver for a bot.

## Install as an end user

End users only need Node.js and the published package:

```powershell
npm.cmd install --global aethralive
aethralive connect
```

The command prints a QR code and pairing link. Scan it with Telegram and tap **Start**. Each installation gets its own pairing credential and receives only its own agent activity, while all users continue using the same shared bot. Never copy the relay owner's `.env` or `TELEGRAM_BOT_TOKEN` to an end-user machine.

## Agents and commands

```powershell
npm.cmd start -- --agent opencode --session SESSION_ID
npm.cmd start -- --agent codex
npm.cmd start -- --agent jsonl --events ./agent-events.jsonl --session external
npm.cmd start -- agents
npm.cmd start -- connect
npm.cmd start -- status
npm.cmd start -- stop
npm.cmd start -- unpair
```

`npm.cmd start` loads `.env`. Direct `node dist/cli.js` uses shell environment variables. Use `AETHRALIVE_HOME` or `--home DIR` consistently; the default is `~/.aethralive`. Previous CodeRemote state can be reused by pointing this variable to its previous directory. One foreground watcher runs per home directory. `stop` stops monitoring without stopping your agent or revoking pairing. `unpair` revokes this device; Telegram `/revoke` revokes all devices belonging to that sender.

**OpenCode:** discovers an existing OpenCode v2.3.x background service through the official client. It never starts another agent session. `--opencode-url URL` selects an explicit existing endpoint; `OPENCODE_TOKEN` supplies optional bearer authentication. Source events are live-only and session/descendant scoped. Filesystem/global events without session attribution are not guessed or forwarded.

**Codex:** discovers recent logs in `$CODEX_HOME/sessions` (default `~/.codex/sessions`). `--events FILE` selects an explicit Codex log. It tails newly appended assistant messages, exposed reasoning summaries, tool calls/results, and task lifecycle. Encrypted reasoning, instructions and duplicate agent-message records are ignored. This is an experimental local-log adapter verified against installed records, not an official streaming API. Text timing depends on when Codex writes its log; token-by-token output is not guaranteed.

**Other agents:** `--agent jsonl` tails a file supplied by another integration. That integration writes the neutral `Activity` contract from `src/activity.ts`, for example:

```json
{"agent":"My agent","session":"external","kind":"status","id":"run-1","state":"Running"}
{"agent":"My agent","session":"external","kind":"text","id":"reply-1","phase":"delta","text":"Actual streamed text"}
{"agent":"My agent","session":"external","kind":"tool","id":"tool-1","title":"Read","input":"src/main.ts","state":"Running"}
{"agent":"My agent","session":"external","kind":"tool","id":"tool-1","text":"Actual file contents","state":"Completed"}
{"agent":"My agent","session":"external","kind":"status","id":"run-1","state":"Stopped"}
```

Kinds are `text`, `thought`, `tool`, `status`, and `notice`. Text phases are `start`, `delta`, and `end`; block IDs identify the same logical message or tool across updates. Lifecycle states include `Running`, `Completed`, `Failed`, `Idle`, `Stopped`, and `Offline`. The source must emit lifecycle signals to enable automatic stop detection. Antigravity and other editors need a source adapter/feed; they are not automatically observable just because they are installed.

## Presentation and lifecycle

- Assistant text appears directly. IDs, JSON envelopes, model metadata, usage accounting, and lifecycle bookkeeping never appear as chat messages.
- Thoughts and tool inputs/results use native expandable Telegram block quotations. Tool start, input, and completion update the same card. End events finalize streamed blocks without repeating their full content.
- Text continues in a new message after 3,600 UTF-16 units, preserving Unicode pairs. Consecutive queued updates for the same message combine mechanically without summarizing content.
- Large tool outputs become `.txt` attachments containing actual output. Files larger than 512 KiB split into byte parts; concatenate them numerically to recover the full content. Source HTML is escaped before relay-generated formatting is applied.
- Interrupting a run, an unfinished run becoming idle, or a source disconnection cancels pending presentation for that run. Late tool/text events are suppressed. Pairing and monitoring remain alive; the next root Running event resumes delivery. Successful completion preserves its final reply.
- The relay enforces per-device delivery generations and cancels an in-flight request when the generation changes. A message Telegram already accepted cannot be recalled by cancelling its request.
- Closing a TUI alone does not mean its shared background service stopped working. State reflects the actual agent session, not whether a window is visible.
- Telegram API throttling remains in effect. Active-run deliveries retry after `retry_after`; interruption supersedes the old queue. Detailed rate-limit tuning is deferred.

 ## Ghost Mode (Windows, reversible)

`/ghost on` from Telegram (or `aethralive ghost on`) keeps the laptop awake with the lid closed, so the agent keeps running and the chat stays live. It temporarily sets three Windows power values — lid-close action, automatic sleep timer and automatic hibernate timer — to "do nothing", for **both** plugged-in (AC) and battery (DC). Nothing else changes: no OpenCode configuration, no files, no drivers.

- **Originals saved first.** Before changing anything, the current AC and DC values of all three settings are stored in `ghost.json` inside the AethraLive home directory. `/ghost off` restores those exact values and deletes the marker.
- **Refusal over guessing.** If any current value cannot be read (hidden setting, localized output), Ghost Mode refuses to enable and changes nothing.
- **Recovery agent.** Two per-user scheduled tasks (logon + every 5 minutes) run `aethralive-ghost-recovery`, which restores the originals when the watcher process is dead, the session expired, or the laptop was shut down mid-session — Windows never reverts `powercfg` changes by itself across a reboot. `aethralive ghost install|remove` manages the tasks; they are installed automatically on the first `/ghost on`.
- **8-hour expiry.** The marker expires after 8 hours; the recovery agent restores the originals even if the chat is unreachable.
- **Heat warning.** Every enable reply warns: hard surface, vents clear, never inside a bag — a running laptop with a closed lid builds heat.

CLI: `aethralive ghost on|off|status|install|remove`. `/ghost status` shows the expiry time and the saved originals.

## Status widgets

Private native status cards show the current agent, latest observed state, device, observation time and expandable session details. The fixed HTML uses Telegram theme variables and system fonts with no network access. `sendWidget` creates a card and `editMessageWidgetData` updates message-specific `chat_data`; no session content is published as shared widget data.

Set `AETHRALIVE_WIDGETS=false` on the relay to use a regular editable status message. Unsupported requests (Bot API 400/404) disable widgets for that device and automatically fall back to that readable status message. Re-pair to retry native widgets after upgrading the API. Older Telegram clients may show unsupported media; expandable thought/tool blocks remain independent of widget support. A timestamp is an observation, not a heartbeat.

`node scripts/widget-preview.mjs` generates local light/dark previews. Tests check Telegram HTML/compression/state limits and the local details toggle. A real Telegram client is needed to verify native rendering.

## Storage, reconnects and privacy

Raw events are flushed to local `events.jsonl` before delivery. The checkpoint saves presentation state after acknowledgement. An active run can resume delivery through network failures. Interrupting or restarting the watcher intentionally skips old pending presentation while preserving the local archive. A torn final append is repaired; completed corrupt records fail loudly. Unknown agent events stay local until an adapter gives them presentation semantics.

The relay SQLite database stores pairing ownership, hashed credentials, revocation, message IDs, operation hashes, delivery generations, and the polling offset. It does not store code or chat-history payloads. The relay handles outgoing contents transiently; Telegram stores delivered messages. Protect local files with OS permissions, including Windows ACLs.

Delivery is at least once. A crash after Telegram accepts a message but before its receipt is committed can duplicate that message. Local logs and receipt metadata currently have no automatic retention policy.

## Deploy and validate

Use one always-on Node process behind HTTPS, with persistent SQLite storage configured through `AETHRALIVE_DB`. Set `AETHRALIVE_HOST=0.0.0.0` only inside the intended private container/network and proxy it securely. CLI remote URLs must use HTTPS. Monitor `/health`, disk space and sanitized logs. Disable request-body/Authorization logging at the proxy. The relay caps JSON requests at 2 MiB and queued operations at 100.

Polling is the development default. For webhooks, set `TELEGRAM_MODE=webhook`, generate `TELEGRAM_WEBHOOK_SECRET` (32–256 URL-safe characters), and explicitly register `/telegram/webhook` through Telegram's `setWebhook` with the same `secret_token` and `allowed_updates: ["message"]`. Polling refuses to run while a webhook exists. Back up SQLite using SQLite-aware backup or a stopped process.

```powershell
npm.cmd test
npm.cmd pack
```

Tests use temporary databases and fake sources/Telegram transport, including the actual CLI subprocess. They cover readable streaming, Unicode continuation, attachments, lifecycle cancellation, queue races, account isolation, pairing persistence, and alternate adapters. The package excludes local history, tokens, databases, tests and the source transcript. Publishing and hosting are separate operations.

Sources: [OpenCode client](https://opencode.ai/docs/build/client/), [Telegram Bot API](https://core.telegram.org/bots/api).
