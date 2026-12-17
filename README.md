# AethraLive

[![npm version](https://img.shields.io/npm/v/aethralive?color=cb3837&logo=npm)](https://www.npmjs.com/package/aethralive)
[![node](https://img.shields.io/node/v/aethralive?color=339933&logo=node.js)](https://nodejs.org/)
[![GitHub](https://img.shields.io/badge/GitHub-VUPPALA--AKSHAY%2FAethraLive--181717?logo=github)](https://github.com/VUPPALA-AKSHAY/AethraLive-)
[![Telegram](https://img.shields.io/badge/Telegram-%40AethraLiveBot-26A5E4?logo=telegram)](https://t.me/AethraLiveBot)

> **Live coding-agent activity in your private Telegram chat.**
> Send a task to OpenCode, Codex, Claude Code or Antigravity from your private Telegram chat. Browse live skills and commands, review requests and follow replies and tool activity.

Formerly **CodeRemote**. All users share [@AethraLiveBot](https://t.me/AethraLiveBot), with separate private pairings. The shared relay is hosted on Convex at `https://standing-armadillo-358.convex.site`. The CLI is published as [`aethralive`](https://www.npmjs.com/package/aethralive).

---

## Table of Contents

- [Features](#-features)
- [Quick Start (End Users)](#-quick-start-end-users)
- [Installation](#-installation)
- [Supported Agents](#-supported-agents)
- [Commands](#-commands)
- [Configuration](#-configuration)
- [Architecture](#-architecture)
- [Run Locally (Relay Owner Only)](#-run-locally-relay-owner-only)
- [Deploy & Validate](#-deploy--validate)
- [Ghost Mode (Windows)](#-ghost-mode-windows-reversible)
- [Status Widgets](#-status-widgets)
- [Presentation & Lifecycle](#-presentation--lifecycle)
- [Storage, Reconnects & Privacy](#-storage-reconnects--privacy)
- [Security](#-security)
- [Limitations](#-limitations)
- [Contributing](#-contributing)
- [License](#-license)
- [Sources](#-sources)

---

## ✨ Features

- **Readable streaming replies** — assistant text appears directly; IDs, JSON envelopes, model metadata, usage accounting and lifecycle bookkeeping never surface as chat messages.
- **Telegram tables** — Markdown tables use native rich messages with a labeled fallback. Console grids and fenced code keep a fixed-width font.
- **Expandable thoughts and tool cards** — tool start, input and completion update the same card. Long results collapse under the tool name.
- **Full output attachments** — large tool outputs become `.txt` attachments with the actual content; files over 512 KiB split into byte parts.
- **Automatic pause** — interrupting a run, an unfinished run becoming idle, or a source disconnection cancels pending presentation; the next `Running` event resumes delivery.
- **Two-way prompting** — use `/runtimes` to choose a coding agent and `/sessions` to choose one of its chats.
- **Agent Live View** — the `/app` mini app can stream your laptop's screen to your phone in real time while the agent works, like joining your own screen share. Start it with `/screen on` (or from the app), watch it in the app, stop with `/screen off`; frames are transient and deleted from the relay within a minute.
- **Native Telegram controls** — the `/` command menu and menu button open paginated inline keyboards for sessions, devices, agents, models, project commands, permissions, forms and Ghost Mode. Button navigation edits one message instead of posting raw command lists.
- **Adaptive live card** — one Telegram card shows the current agent, state and the four most useful buttons, and rewrites itself in place when the agent changes, a permission arrives, a tool runs or you pause. A stale button is refused instead of acting on a different session.
- **Multi-device support** — `/devices` and `/use <device-id>` resolve ambiguity across active devices.
- **Ghost Mode (Windows)** — keep the laptop awake with the lid closed, reversible, with recovery agent.
- **Status widgets** — native private status cards with expandable session details; automatic fallback.
- **Shared bot, isolated chats** — one bot token on the relay; each installation gets its own pairing credential and chat mapping.
- **At-least-once delivery** — local journaling, checkpoints, retry on Telegram throttling, network-resilient resume.
- **Unicode-safe continuation** — text continues in a new message after 3,600 UTF-16 units, preserving Unicode pairs.

---

## 🚀 Quick Start (End Users)

Requires **Node.js 24+** and an existing supported coding agent.

### Connect through MCP

Share the AethraLive guide or configuration with your coding agent and ask to connect in your own words. **“Connect this MCP”** is enough context. Once the local stdio tools are loaded, the agent should call `aethralive_setup` for this project. Some hosts require a reload before new tools become available. The first connection requires Telegram approval. A previously paused project can reconnect when the new host loads MCP.

Open the private link and tap **Start** in Telegram. The first person to use it can control the agent, so keep it private. The link expires in ten minutes. Wait for **Ready for your task** before sending a message. The watcher starts automatically. You don’t need a separate terminal, a QR scan or a pairing code. The agent can confirm the connection with `aethralive_status`.

For a source checkout, build with `npm run build`. Register the command `node` with arguments like these, using absolute paths for the build and the project to follow.

```json
{
  "mcpServers": {
    "aethralive": {
      "command": "node",
      "args": ["C:/path/to/Remotecode/dist/cli.js", "mcp", "--cwd", "C:/path/to/project"]
    }
  }
}
```

Use the equivalent stdio settings in hosts with a different config format. The installed CLI entry point is `aethralive mcp`. Add `--agent codex`, `--agent claude`, `--agent antigravity` or `--agent opencode` to choose a default. The server can also recognize the client name or accept the agent in the setup tool. It requires the updated Convex or local relay. Use `--relay URL` to select a self-hosted relay.

### Use the same chat on the laptop and in Telegram

The Telegram card shows **Shared chat** when both inputs use one conversation. You can keep typing on the laptop while Telegram is connected. The agent decides when to run each message. Review approvals in the original host for Codex, Claude and the Antigravity App. In the shared Antigravity terminal, use Telegram's `/permissions`.

- **OpenCode** uses the open project's native prompt queue. Use `/sessions` to pick the chat.
- **Codex** uses [codex queue](https://learn.chatgpt.com/docs/developer-commands#codex-queue) with the thread ID. Keep the original laptop window open. No second Codex window or `codex resume` is needed. The MCP server and `npx aethralive --agent codex` both prefer the host thread when known, then the most recently updated main chat in the project. Use `/status` to verify the ID or `/sessions` to choose an open chat. A message for a closed thread can wait until you open it. If your CLI lacks `codex queue`, update Codex. Shared mode stops instead of taking over a session.
- **Antigravity App** can share the current conversation through an inline [MCP App](https://antigravity.google/docs/mcp-apps/) in compatible hosts. Ask the agent to connect AethraLive in that chat and keep its card open. The agent uses `aethralive_reply` to send a final answer for each Telegram request. The card has no access to chat history. If the card closes or you reopen a paused project, ask for setup again in the intended chat. The host may ask you to approve incoming messages.
- **Antigravity terminal** shares one CLI conversation. Run `npx aethralive antigravity` for a new shared chat, or `npx aethralive --agent antigravity` in an interactive terminal for the regular watcher. Type in that terminal or in Telegram. Use `/exit` to close the terminal bridge. `--session <id>` requests a copy of a saved CLI chat. The [Antigravity IDE cannot share its existing conversations over ACP](https://antigravity.google/docs/ide/extensions/acp/). An IDE connection without the card leaves the original conversation alone and uses a separate Telegram chat.
- **Claude Code** needs an interactive session with the AethraLive channel enabled. From the project directory run `npx aethralive claude`. For an existing conversation, launch it with `npx aethralive claude --session <uuid>`. Open each conversation once. Confirm the AethraLive channel in Claude Code, then ask Claude to connect AethraLive to Telegram or send `/continue` for a paused handoff. During Anthropic's preview the launcher requests the development-channel exception for `server:aethralive` only. Claude Code requires an eligible account and organization settings. It can group multiple messages received during a turn. The bridge mirrors new assistant text from that session's local transcript. If you switch sessions inside Claude, relaunch the channel for the new chat. [Claude Code channel requirements](https://code.claude.com/docs/en/channels-reference)

### How AethraLive protects open conversations

The MCP server and standalone CLI use the same session rules. For Claude without its channel, Antigravity without an App card, and other ACP agents, AethraLive can copy a conversation when the agent supports forking. Automatic setup may start a new conversation when copying is unavailable. Explicit selection fails if a safe copy cannot be made. An ACP connection only writes to chats it created. Separate chats share project files and have independent message histories. `aethralive_status` reports `shared`, `copy` or `new`.

If you see **This conversation is open in another app** after upgrading, disconnect any older AethraLive bridge that still owns the session. Keep just one native Codex window on that thread. Restart the updated MCP server or CLI and choose that thread from Telegram. Updating a package cannot replace an already running process.

- Ask the agent to check `aethralive_status` or call `aethralive_disconnect`. Closing an unpaused MCP transport disconnects its temporary Telegram device. A separately paired CLI watcher stays paired.
- Send **`/pause`** to mute activity while working on the laptop. After Telegram confirms the pause, you can close the app. Open the same project in another supported MCP-connected agent on this laptop using the same AethraLive home and relay. Telegram identifies the new agent and stays muted until you send **`/continue`**. That resumes the chat selected in the newly opened agent. The first connection needs a private pairing link. A paused handoff needs no new link. Use **`/revoke`** in Telegram to cancel access while the laptop is offline. **`/continue`** follows the most recently updated main chat in the same project since the pause, when that information is available. Skipped output stays skipped. A quiet tab switch may be invisible to the agent. Use **`/sessions`** to pick the exact chat.
- Pausing keeps the connection and any running task alive. It does not stop screen sharing. Use `/live off` or `/screen off` separately.

### Connect through the CLI

```powershell
npx.cmd aethralive
```

1. On first use, send the printed **AL- code** directly to **@AethraLiveBot**. Alternatively, scan the QR/open the link and tap **Start**.
2. Wait for **Streaming** in the terminal. Use `/status` in Telegram to verify the selected conversation.
3. Keep the watcher running and send your task in Telegram. OpenCode also needs its local service running. Use `/menu` for the current agent’s controls.

Already paired? The next run resumes without another QR. After `/revoke`, run `npx aethralive` again for a fresh QR/code; the last session selection stays saved. Codes expire after ten minutes and refresh automatically while the terminal waits. A code already used by your own account reports that you are connected instead of asking you to pair again.

If Telegram links do not open, search for **@AethraLiveBot** inside Telegram and paste the AL- code; no browser is needed. `/start` reports whether you are connected, paired but offline, or need to pair. On upgrading an existing installation, use `npx aethralive@latest` (inside a source checkout, build the updated source with `npm.cmd run build`).

With multiple active devices, send `/devices` and tap the device button. `/menu` opens the full native control panel; long model/session lists use Previous and Next buttons.

> A shared relay handles Telegram credentials. For this source version, build the watcher and update the relay together. An older Convex deployment only accepts OpenCode.

Existing installations retain their saved relay. To intentionally move an older local pairing to the shared bot: stop its watcher, run `aethralive unpair`, then pair again with `aethralive connect`. A self-hosted relay remains supported through `--relay`.

---

## 📦 Installation

### End users (global)

```powershell
npm.cmd install --global aethralive
aethralive connect
```

The command prints a QR, pairing link, and an AL- code that you can send directly to the bot. `connect` pairs only; run `aethralive` afterward to start the watcher. Each installation gets its own pairing credential and receives only its own agent activity, while all users continue using the same shared bot. Never copy the relay owner's `.env` or `TELEGRAM_BOT_TOKEN` to an end-user machine.

### From source (relay owner / contributor)

```powershell
npm.cmd install
npm.cmd run build
```

---

## 🤖 Supported Agents

Run the watcher in the project directory. Sign in to the chosen agent locally first. AethraLive uses the same pairing for every agent.

| Agent | CLI flag | Connection |
| --- | --- | --- |
| OpenCode | `--agent opencode` | Existing OpenCode service via the official client. Default for a new installation. |
| Codex | `--agent codex` | Requires a Codex CLI with `codex queue`. On Windows the watcher prefers the npm installation. Set `CODEX_PATH` to override it. `--new` explicitly starts a separate Telegram chat through Codex ACP. |
| Claude Code | `--agent claude` | The [Claude Agent SDK adapter](https://github.com/agentclientprotocol/claude-agent-acp) is included. |
| Antigravity | `--agent antigravity` | Install and sign in to [Antigravity CLI](https://antigravity.google/docs/cli/acp/). Check `agy acp --help`. AethraLive checks `~/.gemini/bin` and PATH. Set `AETHRALIVE_AGY_PATH` to select a different executable. |
| Other ACP v1 agents | `--agent acp` | Configure a trusted local executable and argument list in `AETHRALIVE_ACP_COMMAND`. |
| File observation | `--agent codex --observe` or `--agent jsonl --events FILE` | View only. No inbound Telegram commands. |

### Switching and using agents

- In Telegram, type `/` to open the selected agent’s command picker. Use `/menu` → **Search commands and chats**, reply to the search prompt, or send `/search model` or `/menu launch`. Search results can include project chats, skills and commands. A partial command such as `/mo` shows matches. Dismiss the reply to cancel. On the hosted dashboard, the search bar filters controls as you type and sends the query to the watcher when you press Search.
- Telegram accepts [up to 100 commands](https://core.telegram.org/bots/api#setmycommands) with [restricted names](https://core.telegram.org/bots/api#botcommand). Use `/commands` and search for longer names and entries that don't fit. The relay registers command names for the selected private chat. Skill descriptions and chat titles stay out of registration.
- **Laptop** entries are guides for [Codex](https://developers.openai.com/codex/cli/slash-commands/), [Claude Code](https://code.claude.com/docs/en/commands) and [Antigravity](https://antigravity.google/docs/slash-commands/). Their availability depends on the installed host. Interactive shortcuts and approvals stay in the original window. Shared Codex lists local skills with `/skills` and prefixes your next task with the selected skill. Shared chats support `/history` and `/copy` for recent visible replies since attachment or resume.
- The feed follows new activity in the selected chat while connected and unpaused. Some hosts report a command only when it finishes. A background result can arrive after the final answer. Command lines and tool results may contain sensitive project data.
- Codex reports terminal commands, file paths, searches and MCP activity. Claude’s channel reports tool calls, text results and web search titles. ACP shows the tool updates the agent provides. The Antigravity App card relies on explicit `aethralive_progress` updates for delivered requests. For parallel calls, use a distinct `toolCallId` for each call and reuse it for that call’s outcome. The card cannot observe unrelated desktop actions.
- A **Thinking** indicator can appear when no public summary is available. Private reasoning stays out of the feed.
- During a brief connection gap, `/menu` can show the selected MCP device’s last reported commands. A disconnected agent cannot receive tasks. When the laptop reconnects, check `/status` before resending any message that Telegram reported as unqueued.
- Use `/runtimes` to choose an agent for this project. Check the Telegram card for the selected chat mode. **New chat** starts a fresh ACP session. The OpenCode `/agents` picker still selects roles within OpenCode.
- ACP runs over local standard input and output. The watcher never loads or resumes another client's conversation. Use `--new` for a blank chat.
- `/skills` shows advertised skills. Agents that expose skills as ordinary slash commands get a combined list. Choose a skill and send a task to use it once, or use `/unskill` to clear the selection. OpenCode uses its own skill loader.
- `/commands` shows the agent’s [advertised commands](https://agentclientprotocol.com/protocol/v1/slash-commands). Open a command to see its arguments, then send `/run NAME [arguments]`. Model selection, MCP, plugins, fork and compact appear when the agent exposes them. Terminal-only shortcuts may be absent.
- `/permissions` lets you approve a single action or deny a pending request. ACP agents run one task at a time. AethraLive accepts up to ten waiting messages. `/stop` cancels the active run and clears waiting messages.
- To connect another ACP agent without changing the watcher or relay, set a local JSON array, for example `$env:AETHRALIVE_ACP_COMMAND = '["my-agent","acp"]'` in PowerShell. Only use a trusted executable. Telegram messages are protocol inputs and cannot set the launch command.

**OpenCode:** discovers an existing OpenCode v2.3.x background service through the official client. It never starts another agent session. `--opencode-url URL` selects an explicit existing endpoint; `OPENCODE_TOKEN` supplies optional bearer authentication. Source events are live-only and session/descendant scoped. Filesystem/global events without session attribution are not guessed or forwarded.

**Codex observation** uses recent logs in `$CODEX_HOME/sessions` (default `~/.codex/sessions`). `--events FILE` selects an explicit log. Existing observation-only configurations remain read-only until you explicitly run `--agent codex`.

**Other agents:** `--agent jsonl` tails a file supplied by another integration. That integration writes the neutral `Activity` contract from `src/activity.ts`, for example:

```json
{"agent":"My agent","session":"external","kind":"status","id":"run-1","state":"Running"}
{"agent":"My agent","session":"external","kind":"text","id":"reply-1","phase":"delta","text":"Actual streamed text"}
{"agent":"My agent","session":"external","kind":"tool","id":"tool-1","title":"Read","input":"src/main.ts","state":"Running"}
{"agent":"My agent","session":"external","kind":"tool","id":"tool-1","text":"Actual file contents","state":"Completed"}
{"agent":"My agent","session":"external","kind":"status","id":"run-1","state":"Stopped"}
```

Kinds are `text`, `thought`, `tool`, `status`, and `notice`. Text phases are `start`, `delta`, and `end`. Block IDs identify the same logical message or tool across updates. Lifecycle states include `Running`, `Completed`, `Failed`, `Idle`, `Stopped`, and `Offline`. The source must emit lifecycle signals to enable automatic stop detection.

---

## ⌨️ Commands

```powershell
npm.cmd start -- --agent opencode --session SESSION_ID
npm.cmd start -- --agent codex
npm.cmd start -- --agent claude
npm.cmd start -- --agent antigravity
npm.cmd start -- --agent codex --observe
npm.cmd start -- --agent jsonl --events ./agent-events.jsonl --session external
npm.cmd start -- agents
npm.cmd start -- connect
npm.cmd start -- status
npm.cmd start -- stop
npm.cmd start -- screen
npm.cmd start -- unpair
```

`npm.cmd start` loads `.env`. Direct `node dist/cli.js` uses shell environment variables. Use `AETHRALIVE_HOME` or `--home DIR` consistently; the default is `~/.aethralive`. Previous CodeRemote state can be reused by pointing this variable to its previous directory. One foreground watcher runs per home directory. `stop` stops monitoring without stopping your agent or revoking pairing. `unpair` revokes this device; Telegram `/revoke` revokes all devices belonging to that sender.

### Agent Live View

```powershell
aethralive screen
```

Streams the primary screen (~5 fps JPEG, ≤960 px) to the relay while it runs; press Ctrl+C to stop. Inside the watcher, `/screen on|off|status` (Telegram or the `/app` mini app) controls the same streamer, and the app's **Agent live view** panel displays the live picture on your phone. The capture helper is a small C# program compiled once with the .NET Framework compiler built into Windows — no extra installs. Frames exist on the relay only while streaming and are deleted within a minute of stopping. A screen stream from another terminal is prevented by a lock file in the AethraLive home directory.

### Ghost Mode CLI

```powershell
aethralive ghost on|off|status|install|remove
```

`/ghost status` shows the expiry time and the saved originals.

---

## ⚙️ Configuration

### Relay (`.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | — | Bot token from BotFather. Relay-only; never distribute. |
| `TELEGRAM_MODE` | `polling` | `polling` (dev) or `webhook` (production). |
| `TELEGRAM_WEBHOOK_SECRET` | — | 32–256 URL-safe chars; required for webhook mode. |
| `AETHRALIVE_WIDGETS` | `true` | Enable native status widgets. |
| `AETHRALIVE_HOST` | `127.0.0.1` | Bind host. Use `0.0.0.0` only inside a private container/network. |
| `PORT` | `8787` | HTTP port. |
| `AETHRALIVE_DB` | `./data/pairing.sqlite` | SQLite database path. |
| `AETHRALIVE_RELAY` | `http://127.0.0.1:8787` | Relay URL used by the CLI. |
| `AETHRALIVE_HOME` | `~/.aethralive` | Writable dir for credentials, raw logs, outbox. |

### CLI flags

| Flag | Description |
| --- | --- |
| `--agent <name>` | `opencode`, `codex`, `claude`, `antigravity`, `acp`, or `jsonl`. |
| `--session <id>` | Select a listed session or identify a JSONL feed. |
| `--new` | Start a new ACP chat in this project. |
| `--observe` | Use Codex log observation only. |
| `--select-session` | Show the terminal picker instead of automatically resuming/selecting a session. |
| `--events <file>` | Events file (Codex/JSONL). |
| `--opencode-url <url>` | Explicit OpenCode endpoint. |
| `--home <dir>` / `AETHRALIVE_HOME` | Override home directory. |
| `--relay <url>` | Override relay URL. |

Environment: `OPENCODE_TOKEN` (optional bearer auth for OpenCode), `CODEX_HOME` (default `~/.codex`), `AETHRALIVE_RELAY`.

---

## 🏗 Architecture

```
┌─────────────┐      observe       ┌──────────────────┐
│  Coding     │ ────────────────► │  Local Watcher   │
│  Agent      │   (OpenCode /     │  (CLI, Node 24+) │
│  (OpenCode, │    Codex / JSONL) │                  │
│  Codex, …)  │                   └────────┬─────────┘
└─────────────┘                            │  post activity
                                           ▼
                                  ┌──────────────────┐
                                  │   Relay (HTTP)   │
                                  │  owns bot token  │
                                  │  SQLite state    │
                                  └────────┬─────────┘
                                           │  Telegram Bot API
                                           ▼
                                  ┌──────────────────┐
                                  │  Your private    │
                                  │  Telegram chat   │
                                  └──────────────────┘
```

1. The **relay** owns `TELEGRAM_BOT_TOKEN` and is the only Telegram update receiver for the bot.
2. A **CLI installation** creates a one-time pairing QR/link.
3. Telegram pairs the installation to a **device credential**.
4. The **local watcher** observes the user's agent and posts activity to the relay.
5. The relay maps the authenticated device to its Telegram chat and delivers formatted messages.

The relay uses SQLite for device ownership, pairing expiry, revocations, Telegram update offsets, receipts, message IDs, and stream generations. It does not store source code or the bot token in the database.

### Shared-bot model

All users use the same bot, but each installation has its own pairing credential and chat mapping. The bot token must stay on the relay host. End users should never receive the token or the relay owner's `.env` file.

One relay/update receiver must run for a bot. A local `127.0.0.1` relay is only reachable from the same computer. A public multi-user product needs one always-on HTTPS relay URL.

### Source map

| File | Responsibility |
| --- | --- |
| `src/cli.ts` | CLI commands, QR pairing, session selection, watcher and delivery loop |
| `src/agents.ts`, `src/adapter.ts` | Adapter selection, observation feeds and native OpenCode client |
| `src/acp.ts`, `src/acp-controls.ts` | Shared ACP lifecycle, events, commands, skills and permissions |
| `src/catalog.ts` | Capability names, private Telegram menus and validation shared with the relays |
| `src/activity.ts` | Source event to neutral activity conversion |
| `src/lifecycle.ts` | Active-run state, interruption and stale-delivery cancellation |
| `src/local.ts` | Local journal, checkpoints and batching |
| `src/protocol.ts` | Telegram presentation operations and content formatting |
| `src/relay-main.ts`, `src/relay.ts` | HTTP server, Telegram update receiver and message delivery |
| `src/store.ts` | SQLite pairing, device and delivery state |
| `src/telegram.ts`, `src/widget.ts` | Telegram API calls and optional status widget/fallback |
| `src/test/` | CLI, presentation, relay and widget tests |

### Pairing & operating details

The CLI requests a pairing, displays a QR and polls with a separate bearer credential. Pairing tokens expire after ten minutes and are single-use. A private Telegram `/start` message completes the pairing. The relay stores hashes of pairing and device credentials; the local client keeps its own device credential in its AethraLive home directory. Protect the local home directory and relay database as sensitive data. `/revoke` revokes the sender's devices; `aethralive unpair` revokes one device. Pairing credentials are not interchangeable with the bot token.

`aethralive connect` pairs without selecting an agent. `aethralive` starts watching. `status` reports local state and `stop` requests watcher shutdown. The shared relay is the default. Remote URLs must use HTTPS.

### Delivery guarantees & boundaries

Text is batched mechanically, without summarizing, and continues into new messages at 3,600 UTF-16 units. Telegram may rate-limit sends or edits, so the watcher retries. Events are journaled locally and delivery is at least once: a crash after Telegram accepts a message but before its receipt is saved can produce a duplicate. Interruptions suppress stale pending presentation while preserving pairing. Telegram and the relay necessarily receive the activity text; avoid sending sensitive project contents if this is unacceptable. No automatic journal-retention policy is implemented.

OpenCode uses its existing service. ACP processes run for the lifetime of their connection and use the locally configured agent permissions. Stopping the watcher closes that ACP connection.

---

## 🏠 Run Locally (Relay Owner Only)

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

---

## 🚢 Deploy & Validate

Use one always-on Node process behind HTTPS, with persistent SQLite storage configured through `AETHRALIVE_DB`. Set `AETHRALIVE_HOST=0.0.0.0` only inside the intended private container/network and proxy it securely. CLI remote URLs must use HTTPS. Monitor `/health`, disk space and sanitized logs. Disable request-body/Authorization logging at the proxy. The relay caps JSON requests at 2 MiB and queued operations at 100.

Polling is the development default. For webhooks, set `TELEGRAM_MODE=webhook`, generate `TELEGRAM_WEBHOOK_SECRET` (32–256 URL-safe characters), and explicitly register `/telegram/webhook` through Telegram's `setWebhook` with the same `secret_token` and `allowed_updates: ["message", "callback_query"]`. Callback queries must be acknowledged with `answerCallbackQuery`. Polling refuses to run while a webhook exists. Back up SQLite using SQLite-aware backup or a stopped process.

```powershell
npm.cmd test
npm.cmd pack
```

Tests use temporary databases and fake sources/Telegram transport, including the actual CLI subprocess. They cover readable streaming, Unicode continuation, attachments, lifecycle cancellation, queue races, account isolation, pairing persistence, and alternate adapters. The package excludes local history, tokens, databases, tests and the source transcript. Publishing and hosting are separate operations.

---

## 👻 Ghost Mode (Windows, reversible)

`/ghost on` from Telegram (or `aethralive ghost on`) keeps the laptop awake with the lid closed, so the agent keeps running and the chat stays live. It temporarily sets three Windows power values — lid-close action, automatic sleep timer and automatic hibernate timer — to "do nothing", for **both** plugged-in (AC) and battery (DC). Nothing else changes: no OpenCode configuration, no files, no drivers.

- **Originals saved first.** Before changing anything, the current AC and DC values of all three settings are stored in `ghost.json` inside the AethraLive home directory. `/ghost off` restores those exact values and deletes the marker.
- **Refusal over guessing.** If any current value cannot be read (hidden setting, localized output), Ghost Mode refuses to enable and changes nothing.
- **Recovery agent.** Two per-user scheduled tasks (logon + every 5 minutes) run `aethralive-ghost-recovery`, which restores the originals when the watcher process is dead, the session expired, or the laptop was shut down mid-session — Windows never reverts `powercfg` changes by itself across a reboot. `aethralive ghost install|remove` manages the tasks; they are installed automatically on the first `/ghost on`.
- **8-hour expiry.** The marker expires after 8 hours; the recovery agent restores the originals even if the chat is unreachable.
- **Heat warning.** Every enable reply warns: hard surface, vents clear, never inside a bag — a running laptop with a closed lid builds heat.

---

## 📊 Status Widgets

Private native status cards show the current agent, latest observed state, device, observation time and expandable session details. The fixed HTML uses Telegram theme variables and system fonts with no network access. `sendWidget` creates a card and `editMessageWidgetData` updates message-specific `chat_data`; no session content is published as shared widget data.

Set `AETHRALIVE_WIDGETS=false` on the relay to use a regular editable status message. Unsupported requests (Bot API 400/404) disable widgets for that device and automatically fall back to that readable status message. Re-pair to retry native widgets after upgrading the API. Older Telegram clients may show unsupported media; expandable thought/tool blocks remain independent of widget support. A timestamp is an observation, not a heartbeat.

`node scripts/widget-preview.mjs` generates local light/dark previews. Tests check Telegram HTML/compression/state limits and the local details toggle. A real Telegram client is needed to verify native rendering.

---

## 🎬 Presentation & Lifecycle

- Assistant text appears directly. IDs, JSON envelopes, model metadata, usage accounting, and lifecycle bookkeeping never appear as chat messages.
- Thoughts and tool inputs/results use native expandable Telegram block quotations. Tool start, input, and completion update the same card. End events finalize streamed blocks without repeating their full content.
- Text continues in a new message after 3,600 UTF-16 units, preserving Unicode pairs. Consecutive queued updates for the same message combine mechanically without summarizing content.
- Large tool outputs become `.txt` attachments containing actual output. Files larger than 512 KiB split into byte parts; concatenate them numerically to recover the full content. Source HTML is escaped before relay-generated formatting is applied.
- Interrupting a run, an unfinished run becoming idle, or a source disconnection cancels pending presentation for that run. Late tool/text events are suppressed. Pairing and monitoring remain alive; the next root Running event resumes delivery. Successful completion preserves its final reply.
- The relay enforces per-device delivery generations and cancels an in-flight request when the generation changes. A message Telegram already accepted cannot be recalled by cancelling its request.
- Closing a TUI alone does not mean its shared background service stopped working. State reflects the actual agent session, not whether a window is visible.
- Telegram API throttling remains in effect. Active-run deliveries retry after `retry_after`; interruption supersedes the old queue. Detailed rate-limit tuning is deferred.

---

## 💾 Storage, Reconnects & Privacy

Raw events are flushed to local `events.jsonl` before delivery. The checkpoint saves presentation state after acknowledgement. An active run can resume delivery through network failures. Interrupting or restarting the watcher intentionally skips old pending presentation while preserving the local archive. A torn final append is repaired; completed corrupt records fail loudly. Unknown agent events stay local until an adapter gives them presentation semantics.

The relay SQLite database stores pairing ownership, hashed credentials, revocation, message IDs, operation hashes, delivery generations, and the polling offset. It does not store code or chat-history payloads. The relay handles outgoing contents transiently; Telegram stores delivered messages. Protect local files with OS permissions, including Windows ACLs.

Delivery is at least once. A crash after Telegram accepts a message but before its receipt is committed can duplicate that message. Local logs and receipt metadata currently have no automatic retention policy.

---

## 🔒 Security

- Never commit `.env`, Telegram tokens, npm tokens, Convex deploy keys, or GitHub credentials.
- Do not paste secrets into chat.
- Keep the GitHub repository private unless public source distribution is intentional.
- Review `npm pack --dry-run` before every npm publish.
- The bot token must stay on the relay host; end users never receive it.
- Protect the local home directory and relay database as sensitive data.

---

## ⚠️ Limitations

- The original relay is a long-running Node process using native SQLite. A separate Convex implementation now exists and has been deployed without Telegram activation; live end-to-end testing and cutover remain outstanding.
- PocketBase, Cloudflare Workers, and Trigger.dev are not drop-in deployment targets for the original Node server.
- JSONL and explicit Codex observation are view-only. The local SQLite relay queues prompts in memory, so pending tasks expire on restart. The dashboard and screen stream require Convex.
- No automatic journal-retention policy is implemented.
- Real incoming Telegram task verification remains outstanding (see `todo.md` / `convex.md`).

---

## 🤝 Contributing

1. Fork and clone the repository.
2. Install dependencies: `npm.cmd install`.
3. Build: `npm.cmd run build`.
4. Run tests: `npm.cmd test`.
5. Open a pull request against `main`.

Please keep the GitHub repository private unless public source distribution is intentional, and never commit secrets.

---

## 📄 License

License information is available in the repository. (No license file is currently declared in `package.json`.)

---

## 🙏 Sources

- [OpenCode client](https://opencode.ai/docs/build/client/)
- [Telegram Bot API](https://core.telegram.org/bots/api)
- npm: [`aethralive`](https://www.npmjs.com/package/aethralive)
- GitHub: [VUPPALA-AKSHAY/AethraLive-](https://github.com/VUPPALA-AKSHAY/AethraLive-)
