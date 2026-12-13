# AethraLive agent adaptability implementation

## Purpose

AethraLive now uses one Telegram, pairing, relay, activity, and session flow across multiple coding agents. The watcher selects an adapter for the active agent. That adapter reports available controls and translates the agent's events into AethraLive's shared activity format. The user can switch agents from Telegram with `/runtimes` while keeping the same paired device.

This document describes the implementation in the current source tree. The OpenCode integration remains available. Codex, Claude Code, Antigravity, and a configurable ACP agent use the shared Agent Client Protocol connection. Codex log and generic JSONL observation remain available as view-only modes.

## The pieces

| File | Responsibility |
| --- | --- |
| `src/adapter.ts` | Defines the common `AgentAdapter` contract and the existing OpenCode connection. |
| `src/agents.ts` | Chooses an adapter from `--agent`. Keeps Codex log and JSONL observation paths. |
| `src/acp.ts` | Starts an ACP process, initializes the connection, manages sessions and turns, and converts incoming ACP events. |
| `src/acp-controls.ts` | Builds the ACP Telegram menu from advertised commands, skills, models, and pending permissions. |
| `src/catalog.ts` | Lists runtime identifiers and shared control identifiers. Validates presence and Telegram buttons. |
| `src/controls.ts` | Provides OpenCode controls and reports which ones are available. |
| `src/cli.ts` | Pairs the watcher, selects and switches agents and sessions, polls tasks, and delivers activity. |
| `src/mcp.ts` | Runs a stdio MCP server and owns the temporary Telegram pairing for one host connection. |
| `src/relay-client.ts` | Validates the relay origin and shares authenticated HTTP requests between the CLI and MCP. |
| `src/activity.ts`, `src/protocol.ts`, `src/lifecycle.ts`, `src/local.ts` | Turn source events into Telegram actions, manage interruption and stream generations, and journal activity locally. |
| `convex/state.ts`, `convex/http.ts`, `convex/schema.ts` | Store device presence and queued commands, enforce ownership, and serve the shared Telegram bot. |
| `convex/miniapp.ts` | Displays controls for the selected online device. |
| `src/local-commands.ts`, `src/relay.ts` | Give the local SQLite relay the same inbound task and control path. |

## Setting up Telegram through MCP

MCP is the interface a coding assistant uses to start AethraLive. The watcher still uses OpenCode's service or ACP to list chats, send prompts and stream activity. The Telegram `/mcps` control has a separate purpose. It shows the selected agent's own MCP controls when that agent exposes them.

### What the user does

1. Register AethraLive once in the coding host. From a source build use the local command `node` with the absolute path to `dist/cli.js`, followed by `mcp`, `--cwd` and the absolute path to the project. With an installed build that includes this feature use `aethralive mcp --cwd PROJECT`. The host owns stdin and stdout and keeps the process running.
2. Ask the assistant to set up AethraLive in Telegram for the current project. The assistant calls `aethralive_setup` and presents a private Telegram link. The intended user opens it and taps **Start**. The bot checks that the Telegram sender owns the private chat. A user ID supplied by the assistant cannot replace that step.
3. Send a task in Telegram, or open `/menu` and choose a chat. Ask the coding assistant for AethraLive status to check the runtime, session ID and pause state. If multiple devices are paired, check `/devices` before sending a prompt.
4. To end this connection, ask the assistant to call `aethralive_disconnect` or disconnect the MCP server in the host. Closing a chat tab only works if the host also closes its MCP transport. Some hosts share one server process across tabs. Telegram's `/revoke` affects **all** devices for that Telegram user.

### What runs on the laptop

The server registers three tools with the MCP SDK. Only setup starts pairing. Merely listing tools does not start a watcher or contact Telegram. The app selects the runtime from the local `--agent` override, then the setup tool's agent argument, then a recognized client name. An unknown host needs an explicit supported agent. Local settings choose the relay, working directory and executables.

| Tool | Behavior |
| --- | --- |
| `aethralive_setup` | Requests a temporary pairing. Returns a single-use Telegram Start link while the server polls for confirmation. A repeated call keeps the existing connection. |
| `aethralive_status` | Reports waiting, starting, connected, paused or disconnected state for this MCP process. It omits the device credential, pairing poll secret and link. |
| `aethralive_disconnect` | Cancels an unused link or revokes the active device and stops the watcher. Setup can be called again in the same process. |

The pairing link is sensitive. Whoever opens it first can control the agent. The assistant and its host can see it in the setup result. Never paste it into a public issue, shared transcript or another bot. The device credential and polling secret stay in process memory. A fresh temporary folder inside the AethraLive home keeps watcher state and the local activity journal separate from normal CLI files. Normal shutdown removes this folder. A forced process kill can leave the folder on disk.

After pairing, the server calls the same watcher entry point used by the CLI. In MCP mode the watcher skips the QR flow, terminal picker and banner. Only protocol messages go to stdout. Startup prefers a recent main chat in the launch project. Use `--session ID` to select a known session explicitly. With automatic selection, an exclusive lock on a desktop ACP thread can require a fresh chat. In that case AethraLive tells the user and sets `newChatDueToLock` in status. An explicitly selected locked session fails instead of opening another chat. An ACP connection streams turns it starts. A desktop application's foreground tab and live transcript are not universally exposed through MCP or ACP.

### How disconnect works

The relay must support temporary pairings. Deploy the updated Convex schema, functions and routes together, or restart the updated local relay. The local store adds nullable lease data to existing SQLite databases. Old CLI devices keep their permanent pairing behavior. MCP setup declines a relay response without temporary pairing support.

- `POST /pairings` with `mcp: true` creates a ten-minute link. The returned link carries the Start token. The MCP response from the relay omits the separate typed code.
- Before the watcher has a device, `DELETE /pairings` uses the secret polling credential. It cancels the pending link and handles a simultaneous Telegram Start by revoking the device if pairing just completed.
- After confirmation, watcher polls renew the temporary device's two-minute lease. Expired credentials cannot renew themselves. Normal disconnect uses `DELETE /device` with the device credential. The watcher aborts on stdin closure, transport closure, SIGINT or SIGTERM.
- If the host is killed or the relay is unreachable, live command routing ages out after about 20 seconds without presence. A paired MCP credential expires two minutes after its last renewal. An unused link can remain valid until its original expiry if the server could not cancel it.

## Pausing on the laptop and continuing from Telegram

Suppose the bot is following chat A. Send `/pause`, wait for confirmation, then start working in chat B in the same project. Send `/continue` when leaving the laptop. If B has the freshest reported main-chat activity since the pause, AethraLive selects B and confirms the choice in Telegram. Messages written while muted are skipped. The next prompt goes to B. To override the choice, open `/sessions` and tap the desired chat.

1. The watcher handles `/pause` before dispatching agent commands. `LiveQueue.setPaused(true)` records the time, aborts the current delivery generation, advances the stream epoch and clears the journal's pending checkpoint. Already delivered Telegram messages remain visible. An in-flight send that has already reached Telegram may still arrive.
2. The watcher continues polling for controls. It stops sending typing indicators and drops incoming stream events before journaling them. A new Running event cannot clear this manual pause. Plain-text tasks receive a reminder to resume. Explicit controls still work. Pausing does not stop a running task, change the laptop's power settings or end screen sharing.
3. While paused, `/continue`, `/resume` and the spelling `/conutine` request a fresh session list. `resumeChat` checks project paths and ignores child sessions. The newest eligible update wins. If no newer activity is visible, the current chat remains selected when available. Missing or tied metadata can require a manual choice. An unavailable or locked destination leaves updates muted. A silent tab switch may produce no timestamp change.
4. Choosing a session explicitly also resumes delivery. Switching chats replaces the old event subscription and updates presence. Unmuting starts another clean delivery generation, so the paused interval does not produce a backlog. With updates already active, the adapter's normal chat selection commands remain available.
5. Read-only watchers handle pause and continue locally. Codex observation rescans up to 100 recent logs and reads project metadata on resume. Explicit log paths and single JSONL feeds remain on their configured source. These watchers reject prompts, runtime switching and machine controls.

## How adaptability works

`AgentAdapter` supplies a label and `sessions()` and `watch()` methods. An interactive adapter can also supply `prompt()`, `control()`, `select()`, `create()`, `busy()`, `close()`, and `features()`. The watcher calls these methods without needing to know the agent's protocol. OpenCode implements the contract through its existing client. The ACP implementation handles the other interactive agents. Observation feeds omit prompt and control methods.

`src/catalog.ts` defines stable runtime IDs and control IDs. The watcher sends its current agent, session, and supported control IDs in `/commands/poll` presence requests. The relay validates those IDs and updates the private Telegram command menu for the selected user. The `/menu` card and Convex mini app use the same current capabilities. Detailed skill names, model options, and button actions are discovered and handled on the laptop. They are fetched when the user opens the corresponding control.

ACP capabilities can change during a session. `available_commands_update` replaces the command list. `config_option_update` replaces model options. Opening `/menu`, `/skills`, `/commands`, or `/models` reads the current lists. Buttons carry short opaque IDs which resolve to actions held by the watcher. A button from a previous session or watcher may expire, so the user can refresh its menu.

## Connections by agent

| Agent | Startup and behavior |
| --- | --- |
| OpenCode | The official OpenCode client discovers an existing local service, lists sessions, watches its events, submits prompts, and exposes its own controls. |
| Codex | The included `codex-acp` adapter connects through ACP. On Windows, AethraLive prefers an installed npm Codex executable when available. `CODEX_PATH` can choose another executable. |
| Claude Code | The included `claude-agent-acp` adapter connects through ACP and the local Claude Code sign-in. |
| Antigravity | AethraLive starts `agy acp`. `AETHRALIVE_AGY_PATH` can point to the executable. The user signs in to Antigravity CLI locally. |
| Custom ACP | `AETHRALIVE_ACP_COMMAND` contains a local JSON array with the executable and its arguments. The watcher launches that trusted command. |
| Codex observation | `--agent codex --observe` or `--events FILE` tails Codex session logs. This mode receives activity only. |
| Generic JSONL | `--agent jsonl --events FILE` reads AethraLive activity records. This mode receives activity only. |

The ACP connection initializes protocol version 1 over standard input and output. The watcher scopes session discovery to its current working directory. It resumes a selected session or creates a new one when the agent supports it. It starts a turn with `session/prompt`, accepts `session/update` notifications, and uses `session/cancel` for `/stop`. A resumed session may replay history. The adapter only sends activity to Telegram while a turn started through this connection is running.

## Telegram request flow

1. The paired user sends text or taps a button in the private bot chat.
2. The relay verifies the Telegram update and identifies the user's selected active device.
3. The relay queues the command with its device, agent, and session. The watcher polls with its credential.
4. The watcher handles AethraLive controls locally or calls the active adapter. Plain text goes to `prompt()`. Agent commands go through `control()`.
5. The adapter emits common activity records. The local journal saves them and the delivery loop sends formatted text, tool cards, status, and attachments through the relay.
6. A control result returns to the same private chat. A button callback can edit its original message.

The relay records processed Telegram update IDs to avoid repeating a task on webhook retries. A queued request for an earlier agent is skipped after a runtime switch, and the user is told to resend it. Session switches use a new stream generation so stale output from the previous session does not appear in the new one.

## Agent and session switching

`/runtimes` lists the available runtime choices. Selecting another runtime presents a confirmation and, for ACP agents, a new-chat option. The watcher starts the target adapter, selects a saved chat for this project when available, updates its active agent and session, and closes the old adapter. The local configuration stores a session ID for each agent. `/sessions` changes the chat within the selected agent. `/new` creates a new ACP chat. `--select-session` and `--new` are available at startup.

An ACP agent may lock a chat already open in another client. AethraLive reports that condition. The user can close that chat in the other client, choose a different chat, or start a new one.

## Skills, commands, models, and approvals

The ACP agent advertises commands in `available_commands_update`. Codex advertises many skills with a `$` prefix. Other agents may list skills as ordinary slash commands. `/skills` shows the advertised skills or a combined skills and commands list when a separate skill list is unavailable. Selecting a skill stores it for the next plain-text task. Sending that task adds the skill invocation once. `/unskill` clears the selection. OpenCode continues to use its existing skill loading API.

`/commands` pages through the agent's advertised commands. `/run NAME [arguments]` invokes an advertised command. AethraLive validates the name against the current command list. The agent's `configOptions` provide model choices. `/models` shows the current options and `session/set_config_option` applies a choice. MCP, plugin, compact, and fork controls appear when their relevant command or capability is present.

ACP permission requests are held by the watcher and displayed through `/permissions`. The user may allow a single action or deny it. The adapter does not offer persistent approval through this menu. A request disappears when answered, cancelled, or when the run stops. One ACP turn runs at a time in the selected session. A second task asks the user to wait or stop the current run.

## Relays and dashboard

The Convex relay stores the selected device's agent, session, controls, and capability IDs. Its HTTP endpoint accepts only known runtime and control IDs. It changes Telegram's command menu for the owner's private chat when the capabilities change. The mini app fetches `/app/state` and builds its buttons from the selected online device. Its screen view uses Convex endpoints.

The local SQLite relay gained `/commands/poll` and `/commands/result` through `src/local-commands.ts`. It keeps pending prompt text in memory, authenticates the device, scopes the bot menu to the private chat, and supports callback buttons. Pending tasks disappear if this relay restarts. Its screen-stream control is hidden because the Convex dashboard serves that feature.

Pairing remains per device. The bot token stays with the relay. The watcher sends credential-authenticated requests and stores its pairing in its local AethraLive home. Agent subprocesses receive a filtered environment that excludes Telegram, AethraLive, Convex, live-view, and admin settings.

## Commands to run

Build the source and start a watcher from the project directory.

```powershell
npm.cmd install
npm.cmd run build
npm.cmd start -- --agent opencode
npm.cmd start -- --agent codex
npm.cmd start -- --agent claude
npm.cmd start -- --agent antigravity
```

Run one watcher per AethraLive home. Stop it before launching a different watcher from the terminal. Once running, use `/runtimes` in Telegram to switch agents. Use `npm.cmd start -- --agent codex --new` to create a fresh Codex chat when an existing one is locked. Use `npm.cmd start -- --agent codex --observe` for the log viewer.

The source watcher and relay need compatible versions. An older deployed Convex relay accepts only OpenCode. This implementation is released as `aethralive@0.4.0` with the matching Convex production deployment.

## Verification and current limits

The MCP and pause changes passed 60 Node tests and 22 Convex tests. Run `npm test`, `npm run test:convex` and `node node_modules/typescript/bin/tsc -p convex` to repeat the checks. A package dry run also verified that the compiled CLI, MCP server, relay client and README are included.

The integration test in `src/test/mcp.test.ts` launches the built CLI over stdio using an MCP SDK client. A local SQLite relay handles the real pairing and delivery routes, with simulated Telegram and OpenCode services. The test cancels an unused link, pairs a second link, pauses chat A, creates chat B, resumes, checks that only new text from B arrives, then closes the client. It verifies that the temporary device is revoked and a separate CLI credential still works. Other tests cover ambiguous timestamps, child chats, unrelated directories and Codex observation. Convex tests exercise link cancellation, lease renewal and refusal to renew after expiry.

Earlier adapter checks covered the common ACP adapter with simulated Codex, Claude Code, and Antigravity peers, permission handling, runtime switching through a local relay, queue isolation, and the existing OpenCode behavior. A live Codex ACP connection discovered five sessions for this project, including a session that advertised 76 commands and 65 skills. Claude Code completed an ACP handshake and session listing. Antigravity was tested with a simulated ACP peer because `agy` was unavailable on this machine.

The live Codex check did not submit a task. One chat was locked by another Codex client, which is why the watcher supports selecting or creating another chat. A real Telegram message and a deployed Convex update were outside this verification. The source code and test results establish the local behavior described here.

## Extending the integration

An additional ACP v1 agent can use `--agent acp` with a trusted `AETHRALIVE_ACP_COMMAND`. Its advertised commands and models feed the same menus. If an agent has another API, implement `AgentAdapter` and register its runtime in `src/catalog.ts` and `src/agents.ts`. The new adapter should map its events to the `Activity` contract in `src/activity.ts`, report its supported controls through `features()`, and handle session and prompt operations. The pairing, relay, journal, and Telegram presentation then work through the existing shared path.
