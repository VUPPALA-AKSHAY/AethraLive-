# AethraLive technologies and connectivity

This document explains the technologies actually used in AethraLive, their purpose, their connections, and the limits of the current implementation. It is based on the repository source, not on a proposed architecture.

Related guides: [project context](context.md), [Convex operations](convex.md), [deployment](deployment.md), [GitHub workflow](github.md), [npm releases](np.md), and [remaining work](todo.md).

## 1. What the product connects

AethraLive connects a coding agent running on a user's computer to that user's private conversation with a shared Telegram bot.

There are two directions:

1. **Activity out:** the agent emits activity; the local watcher formats it and sends it through the relay to Telegram.
2. **Tasks back:** the user sends a task in Telegram; the relay routes it to an active paired watcher; the watcher submits it to the selected existing agent session.

OpenCode supports both directions. The current Codex and generic JSONL adapters support activity observation only.

The AI model runs through the coding agent's existing setup. AethraLive does not run its own model, create a new OpenCode harness, or configure the agent's model/provider for each task.

## 2. System map

```mermaid
flowchart LR
    subgraph Computer["User computer"]
        Agent["Existing OpenCode session"]
        Other["Codex logs or external JSONL"]
        Watcher["Node.js AethraLive watcher"]
        Files["Local config, journal and checkpoint"]
        Agent -->|"Live API events"| Watcher
        Watcher -->|"Queued user prompt via API"| Agent
        Other -->|"New log records"| Watcher
        Watcher <--> Files
    end
    subgraph Cloud["Hosted backend"]
        API["Convex HTTP actions"]
        State["Convex tables and mutations"]
        API <--> State
    end
    Telegram["Telegram Bot API"]
    User["User in Telegram"]
    Watcher -->|"HTTPS: activity, pairing and task polling"| API
    API -->|"Task returned to authenticated watcher"| Watcher
    API -->|"Send/edit messages and send documents"| Telegram
    Telegram -->|"HTTPS webhook: user messages"| API
    User <--> Telegram
```

The watcher opens outbound connections to Convex and the existing agent service. The hosted relay does not need an inbound port exposed on the user's laptop. The laptop still needs to remain online with the watcher and agent running for agent observation and task submission.

## 3. Technology inventory

Versions below are the declarations in the repository's `package.json`. A caret range allows compatible dependency versions; `package-lock.json` records the resolved dependency tree.

| Technology | Where used | What it provides | Main connections |
| --- | --- | --- | --- |
| Node.js 24+ | User CLI and optional local relay | Runtime, filesystem, HTTP, timers, crypto and process control | Agent adapters, local storage, HTTPS relay |
| TypeScript, `^5.9.3` | CLI and backend source | Typed contracts and compile-time checks | Compiles CLI source to JavaScript; Convex checks its backend separately |
| npm / npx | Distribution and developer tooling | Installs packages, executes the CLI, builds and publishes releases | npm registry to user computers; developer to release workflow |
| `@opencode/client`, `2.3.0` | OpenCode adapter | Existing-service discovery, session APIs, event subscription and prompt submission | Watcher to the user's OpenCode service |
| `qrcode`, `^1.5.4` | First-time CLI pairing | Terminal QR and PNG containing the Telegram pairing link | CLI pairing response to Telegram app |
| Convex SDK/CLI, `^1.50.0` | Hosted backend development/deployment | HTTP routes, transactional database functions, generated bindings and scheduled cleanup | Public relay API to persistent backend state and Telegram |
| Convex managed database | Hosted relay | Pairings, device ownership, commands, delivery receipts and locks | Internal queries/mutations called by HTTP actions |
| Telegram Bot API | Hosted and optional local relay | Private-chat messages, message edits, document uploads and incoming updates | Relay to Telegram infrastructure and the Telegram user |
| SQLite through `node:sqlite` | Optional original local relay; migration source | Local persistent relay state | Local Node relay to `pairing.sqlite`; migration to Convex |
| JSON / JSONL | HTTP and local files | Structured request/response data and append-only event records | Adapters, journal, queue, checkpoint and relay |
| HTML message formatting | Telegram presentation | Escaped text, expandable thought/tool blocks and status text | Presentation layer to Telegram message rendering |
| Git and GitHub | Source control | Commit history, branches, private source repository and deployment source | Developer workspace to private GitHub repository |
| GitHub CLI (`gh`) | Maintenance only | Browser-based repository authorization and account checks | Developer to GitHub; unrelated to runtime device authentication |
| Node test runner and `node:assert` | Local integration/unit tests | Tests for the watcher, local relay, formatting and lifecycle | Real local test processes with fake agent/Telegram endpoints |
| Vitest, `^5.1.0`, and `convex-test`, `^0.0.71` | Convex tests | Backend simulation and HTTP/mutation tests | Convex schema/functions to controlled test inputs |
| `@types/node` and `@types/qrcode` | Development only | Type definitions for Node and QR APIs | TypeScript tooling; they do not provide runtime services |

Convex and the test tools are development dependencies in this npm package. The CLI talks to Convex through ordinary HTTPS requests, so an end user does not need the Convex SDK or a Convex account.

Transitive packages are tracked in `package-lock.json`; they are dependencies of the listed tools rather than additional hosted services chosen for AethraLive.

## 4. Node.js and the local watcher

Entry point: [src/cli.ts](src/cli.ts). The npm binary named `aethralive` points to `dist/cli.js`.

The watcher performs these jobs:

- Reads its saved pairing and selected relay.
- Creates a first-time pairing and displays the QR/link.
- Discovers supported agent sessions and lets the user choose one.
- Observes new activity and saves it locally before delivery.
- Sends presentation operations to the relay.
- Polls for Telegram tasks when the adapter supports prompting.
- Requests agent prompt submission and reports success or failure.
- Handles stop requests, connection failures and revocation.

Important built-in Node facilities include:

| Facility | How AethraLive uses it |
| --- | --- |
| `node:fs` and `node:path` | Config, journal, checkpoints, QR path, watcher lock and stop files |
| `node:crypto` | Random values and SHA-256 hashing in the local relay and setup tools |
| `node:os` | Default home directory and device hostname |
| `node:util` | CLI argument parsing |
| `node:readline/promises` | Interactive session selection |
| `node:timers/promises` | Polling and retry delays |
| `node:http` | Optional local relay and local test endpoints |
| `node:sqlite` | Optional local relay database and migration reads |
| `node:zlib` | Optional widget size/compression checks |
| Built-in `fetch`, `FormData`, `Blob` | HTTP JSON requests and document uploads |
| `AbortController` and `AbortSignal` | Stop signals, timeouts and local delivery-generation cancellation |

The Convex HTTP functions use Convex's server runtime and web-style APIs. They do not run the Node HTTP server or open the local SQLite file.

## 5. TypeScript, build output and contracts

TypeScript source in `src/` builds into `dist/` using `npm.cmd run build`. The CLI compiler targets ES2024 and uses NodeNext module resolution.

The project uses JavaScript ES modules: `package.json` declares `"type": "module"`. Generated output includes JavaScript, type declaration files and source maps.

The important shared concepts are:

- **AgentAdapter:** lists sessions, watches activity, and optionally implements prompt submission.
- **Activity:** a neutral representation such as text, thought, tool, status or notice.
- **Action:** an outgoing presentation operation such as text, document or status.
- **StreamState:** tracks partial text/tool blocks so later updates can edit the same message.
- **Epoch:** a device's current delivery generation, used to reject stale pending operations.

This separation prevents the Telegram renderer from depending directly on every agent's native event shape.

The backend has a separate `convex/tsconfig.json`. Convex generates API and database types in `convex/_generated/`. Deploying the CLI build and deploying Convex functions are separate operations.

## 6. Agent adapters

### OpenCode

Implementation: [src/adapter.ts](src/adapter.ts).

The adapter discovers an already running OpenCode service through `Service.discover()`, or uses an explicit endpoint supplied through `--opencode-url`. It creates the official network client with the existing service's authentication information.

The connections are:

1. `session.list` obtains sessions, including paginated results.
2. `session.get` reads initial session state when the event connection opens.
3. `event.subscribe` observes the service event stream.
4. Events are filtered to the selected session and known descendant sessions.
5. `session.prompt({ sessionID, text, delivery: 'queue' })` submits a Telegram task to that same session.

The prompt uses queue delivery, so it can wait behind an active run. Submission is acknowledged separately from task completion. The subsequent work is observed through the normal event stream.

OpenCode remains responsible for the model, tools, permissions, working directory and execution behavior. This integration does not rewrite its configuration or harness.

### Codex

Implementation: [src/agents.ts](src/agents.ts).

The Codex adapter scans recent local session JSONL files, normally under `CODEX_HOME/sessions` or the default Codex home. It tails newly appended records and converts recognized assistant messages, exposed reasoning summaries, tool activity and lifecycle events.

This is an experimental local-log integration. Timing depends on when Codex writes the records, so token-by-token display is not guaranteed. Encrypted reasoning and duplicate agent-message records are ignored.

This adapter has no prompt-submission method. Telegram tasks are therefore not sent into Codex by the current implementation.

### Generic JSONL

The generic adapter tails an explicitly supplied file from another integration. That producer must write the expected neutral activity contract.

A compatible file producer makes another agent observable; it does not automatically provide a way to send that agent a task. A future adapter must implement and verify its own prompt method for two-way operation.

## 7. Local journal, formatting and lifecycle

Relevant files: [src/activity.ts](src/activity.ts), [src/local.ts](src/local.ts), [src/lifecycle.ts](src/lifecycle.ts), [src/protocol.ts](src/protocol.ts).

The activity path is:

```text
Native agent event
  -> adapter and activity conversion
  -> lifecycle decision
  -> append-only local journal
  -> presentation rendering and mechanical batching
  -> authenticated relay request
  -> Telegram message/edit/document
  -> acknowledged local checkpoint
```

The journal uses `events.jsonl`. Each complete line is one event. A checkpoint records how far delivery has progressed and the current presentation state. Config and checkpoint updates use a temporary file, flush and rename.

Queued consecutive updates for the same text block can be combined by retaining the latest accumulated text. This is mechanical batching, without an AI summary.

Presentation behavior includes:

- Text continuation after 3,600 UTF-16 units, with surrogate pairs preserved.
- HTML escaping of source text before Telegram formatting.
- Expandable block quotations for thoughts and tool details.
- Message edits for an existing block instead of a fresh message for every delta.
- Actual large output as document attachments.
- Document byte chunks of 512 KiB when output is larger than that chunk size.

Lifecycle handling distinguishes an agent run stopping from the pairing being revoked. An interrupted or stopped run can discard stale pending presentation while retaining the pairing and the watcher. A subsequent Running event resumes activity.

Restarting the watcher intentionally discards its old pending presentation while preserving the local archive. An active watcher can retry delivery during a temporary relay outage. The OpenCode source itself is live-only: events missed during an event-stream disconnection cannot be reconstructed from this adapter.

## 8. Hosted Convex relay

Production HTTP origin:

```text
https://standing-armadillo-358.convex.site
```

The production deployment is `standing-armadillo-358`; the development deployment is `determined-ram-764`. The Convex project is `aethralive`, under team `vuppala-akshay`.

These are API origins. The bare production URL currently has no `GET /` page, so opening it in a browser can display “No matching routes found.” `GET /health` is the implemented health route.

### HTTP actions

Implementation: [convex/http.ts](convex/http.ts).

HTTP actions validate requests, hash credentials, call internal state functions and make Telegram API requests. They are the public boundary of the hosted relay.

| Route | Client | Connection purpose |
| --- | --- | --- |
| `GET /health` | Operator/health checker | Check that an HTTP handler is reachable |
| `POST /pairings` | Unpaired CLI | Create expiring pairing credentials and a bot link |
| `GET /pairings/status` | Pairing CLI | Check completion using the separate poll bearer credential |
| `GET /device` | Paired CLI | Authenticate and read device/bot information |
| `DELETE /device` | Paired CLI | Revoke its own pairing |
| `POST /stream` | Watcher | Set the current stream generation |
| `POST /activity` | Watcher | Deliver a validated presentation operation |
| `POST /commands/poll` | OpenCode watcher | Advertise the active session and claim a task |
| `POST /commands/result` | Watcher | Report whether task submission succeeded |
| `POST /telegram/webhook` | Telegram | Receive bot messages through the webhook secret check |

The CLI sends JSON over HTTPS and puts its device credential in an Authorization bearer header. Recipients are derived from authenticated device ownership; clients do not choose arbitrary Telegram recipients in activity requests.

### Queries, mutations and database state

Implementation: [convex/state.ts](convex/state.ts) and [convex/schema.ts](convex/schema.ts).

Queries read state. Mutations make transactional state changes. The exported state operations are internal functions, called by the HTTP layer or authorized administrative tooling.

| Table | Stored purpose | Why it connects to other components |
| --- | --- | --- |
| `pairings` | Hashed pairing/poll/device credentials, expiry, name and paired device reference | Connects a QR link and CLI poll to the resulting device |
| `devices` | Credential hash, Telegram user/chat ownership, name, revocation, epoch and active-session metadata | Connects the authenticated computer to its Telegram recipient |
| `receipts` | Device, operation ID and payload fingerprint | Makes acknowledged activity retries idempotent and detects operation-ID reuse |
| `messages` | Device/block key to Telegram message ID | Lets later text/status operations edit the correct message |
| `limits` | Shared pairing-creation count/window | Applies a backend-wide pairing creation limit |
| `locks` | Per-device delivery owner and expiry | Prevents simultaneous delivery attempts from racing |
| `updates` | Processed Telegram update IDs | Suppresses duplicate task, pairing and revocation updates |
| `selections` | Telegram user to selected device | Resolves which active device receives the next task |
| `commands` | Device, session, task text, creation time and claim state | Temporarily holds Telegram tasks until the correct watcher claims them |

The database does not contain the Telegram bot token. Ordinary streamed activity text is handled transiently by the HTTP action rather than being stored as a chat-history table. Task text is different: it is stored temporarily in `commands` until completion or expiry cleanup.

### Scheduled cleanup

[convex/crons.ts](convex/crons.ts) schedules cleanup every ten minutes. It removes expired pairing records, old task records, and Telegram update records older than seven days. Deletion is bounded per table per invocation, so a large backlog can require multiple passes.

Receipt/message metadata and local journals do not currently have a comprehensive automatic retention policy.

## 9. Pairing: how Telegram and a computer become connected

1. A fresh CLI contacts `POST /pairings`.
2. The backend creates random pairing, polling and device credentials; hashes are persisted.
3. The CLI receives a Telegram deep link containing the one-time pairing token.
4. `qrcode` renders the link as a terminal QR and a temporary PNG.
5. The user scans it and sends the bot's `/start <token>` message.
6. Telegram sends that update to the Convex webhook.
7. A transaction consumes the token once and creates the device's user/chat ownership mapping.
8. The CLI polls with its separate polling credential until pairing completes.
9. The CLI saves its device credential and relay origin locally.
10. The temporary QR file is removed on completion/exit.

Pairing expires after ten minutes. The bot accepts private human-chat pairing, rather than group-chat or bot-originated pairing. A pairing link is temporary; the configured relay origin is the ongoing connection used afterward.

One shared bot supports multiple users through separate device/chat mappings. End users need their own pairing, not a copy of the owner's bot token.

## 10. Telegram tasks: how a new task reaches OpenCode

1. The OpenCode watcher first establishes agent observation.
2. It polls `/commands/poll` with its device credential, selected agent and session.
3. The backend updates that device's active-session heartbeat.
4. A user sends plain task text in their private bot chat.
5. Telegram delivers an HTTPS webhook.
6. Convex validates the webhook secret and checks private-chat identity.
7. The mutation deduplicates the Telegram update ID and resolves an owned active device.
8. If multiple devices make the target ambiguous, the user selects one with `/devices` and `/use <device-id>`.
9. The task is queued with both the device and session.
10. The watcher claims the task and calls the OpenCode adapter's prompt method.
11. The adapter submits a normal queued user prompt to the existing selected OpenCode session.
12. The watcher reports submission success/failure through `/commands/result`.
13. Agent progress and the answer travel through the normal activity path back to Telegram.

Polling currently waits about two seconds between attempts. The backend considers a prompt-capable device active if it was seen within the last twenty seconds. These values are implementation settings, not a promise of exact delivery latency.

Task text is limited to 1–4000 characters. The queue caps pending tasks per device. A queued task is not forwarded into a different session if the watcher changes sessions; old tasks expire after ten minutes.

## 11. Delivery and task execution have different guarantees

### Activity delivery

An activity operation can be retried until acknowledged. A fingerprint distinguishes a retry of the same operation from reuse of its ID with different content.

Telegram is an external service. A Telegram send and a database receipt cannot form one atomic transaction. If Telegram accepts a send and the relay crashes before saving its receipt, a retry can duplicate the message.

Stream-generation checks suppress stale operations before a new send is claimed. A separate Convex request cannot guarantee cancellation of a Telegram request already in flight. A message already accepted by Telegram cannot be withdrawn merely by aborting the local request.

### Task execution

A task is marked claimed before the response returns to the watcher. This favors avoiding duplicate task execution after reconnect.

If the watcher crashes, loses the response or fails between claiming the task and submitting it to OpenCode, that task can be lost. The user may need to resend it. This is not an exactly-once task execution guarantee.

A submission result means that the OpenCode API accepted or rejected the prompt attempt; it does not mean the agent finished the task.

## 12. Telegram presentation and optional widgets

The active Convex relay uses ordinary Telegram messages, message edits, expandable HTML block quotations and document uploads. It sends status updates as editable text.

The original Node relay also contains an optional widget implementation in [src/widget.ts](src/widget.ts), with inline HTML/CSS/JavaScript and compressed-size checks. That path attempts widget API methods and disables widgets per device when unsupported, falling back to status text.

The Convex HTTP relay does not currently call those widget methods. A hosted web dashboard or Telegram Mini App is not required for the current pairing and messaging flow.

No React application or frontend build is needed to run this CLI/relay product.

## 13. Original local Node/SQLite relay

Relevant files: [src/relay-main.ts](src/relay-main.ts), [src/relay.ts](src/relay.ts), [src/store.ts](src/store.ts), [src/telegram.ts](src/telegram.ts).

The original implementation remains available for local development or self-hosting:

```text
Local watcher -> local Node HTTP relay -> Telegram Bot API
                         |
                         v
                 SQLite relay state
```

The local relay uses Node's HTTP server and SQLite through `DatabaseSync`. SQLite enables WAL mode and persists pairings, devices, receipts, message IDs, settings and stream generations.

It can receive Telegram updates using polling, or its implemented webhook mode. The shared production bot currently uses the Convex webhook; another local polling receiver must not compete for that same bot.

SQLite is not a required database on every end user's computer in the hosted setup. Their watcher uses local JSON/JSONL files, while shared relay state lives in Convex.

The migration tool imports existing device ownership and credential hashes from the SQLite relay into Convex. It does not upload the bot token as database content.

## 14. Where information lives

| Information | Location | Who needs access |
| --- | --- | --- |
| Raw local agent activity archive | AethraLive home's journal | The user on that computer |
| Local device credential and saved relay/session | AethraLive home `config.json` | The local watcher |
| Watcher process lock/stop state | AethraLive home | Local CLI processes |
| Pairing hashes and ownership | Convex, or SQLite for a local relay | Relay functions/operator |
| Pending task text | Convex `commands` table | Authorized relay functions and selected watcher |
| Delivered message content | Telegram | Telegram and the intended chat participant |
| Bot token | Owner's local `.env` and Convex secret configuration | Authorized relay/setup tooling |
| Webhook verification secret | Convex configuration and ignored cutover state | Telegram webhook setup/receiver |
| OpenCode service authentication | Existing local service discovery or optional local environment | The local adapter |
| Agent model/provider credentials | The agent's existing configuration | The agent's own runtime |
| GitHub/npm/Convex CLI authorization | Developer machine/provider tooling | Maintainers doing deployments/releases |

The default user home is `~/.aethralive`; `--home` or `AETHRALIVE_HOME` can change it. The repository's development environment may select a project-local ignored home.

HTTPS protects the network connections; it does not make forwarded activity invisible to the relay or Telegram. If a tool output contains sensitive file content, that output can enter the local archive and Telegram presentation. The project does not implement universal secret redaction.

## 15. Configuration and credentials are separate connections

- **Telegram bot token:** authorizes the relay to call Telegram as the shared bot.
- **Webhook secret:** verifies incoming Telegram webhook requests.
- **Device bearer credential:** authenticates one paired CLI installation to its relay.
- **Pairing token:** links a private Telegram user with a new device once.
- **Pairing poll credential:** lets the waiting CLI check that one pairing.
- **OpenCode service credential:** lets the local adapter access the existing agent API.
- **Convex CLI authorization:** lets the maintainer deploy and configure the backend.
- **GitHub authorization:** lets the maintainer push the private source repository.
- **npm authorization/2FA:** lets the maintainer publish package versions.

These credentials solve different problems and must not be substituted for each other. The user's laptop does not need the shared Telegram bot token.

The owner has explicitly approved using the current token from local `.env`. Its value is not part of this document.

## 16. Build, tests, source control and release connections

### Build and tests

```powershell
npm.cmd run build
npm.cmd test
npm.cmd run test:convex
npm.cmd pack --dry-run
```

- The TypeScript build creates the runtime `dist/` files.
- Node tests exercise the local pipeline, fake Telegram transport and local fake OpenCode service. Some tests launch the real CLI subprocess.
- Convex tests exercise transactional state and HTTP handlers using `convex-test`, with external Telegram calls mocked where needed.
- Package preview shows what npm would distribute.
- A live user-originated Telegram task test is a separate check; automated tests do not establish that it has happened.

The last recorded automated verification passed 31 Node tests and 12 Convex tests. Test counts can change; run the commands to verify a later commit.

### GitHub

Private source repository: `VUPPALA-AKSHAY/AethraLive-`.

Git records source history. GitHub stores the private repository. The GitHub CLI provided browser authorization for the maintainer's push. Existing profiles were preserved by using an isolated CLI configuration.

Source is now merged into `main`. A GitHub push does not automatically publish npm or deploy Convex; those operations have separate commands in the current workflow.

### npm

Package: `aethralive`. Publishing account used: `vuppalaakshay`.

The runtime package contains the declared `dist/` output, README, placeholder `.env.example` and package metadata. Operational state, databases, transcripts, source documentation files and secrets are excluded by the package inclusion rules.

Version `0.2.0` defaults to a local relay. Version `0.3.0` defaults to the hosted Convex origin. The `0.3.0` publication completed, and both the registry version and `latest` tag were verified as `0.3.0`. Verify a later registry state with `npm.cmd view aethralive version`; do not infer publication from `package.json` alone.

Public npm distribution and private GitHub visibility are independent. Publishing runtime JavaScript makes that package publicly downloadable even while GitHub remains private.

### Convex deployment

`npx.cmd convex dev` updates the development deployment. `npx.cmd convex deploy` deploys backend functions and schema to the selected production target.

The maintainer's [scripts/convex-setup.mjs](scripts/convex-setup.mjs) configures secrets through stdin, imports hashed device records, activates the bot webhook, and provides rollback support. Those are administration tasks, not end-user installation steps.

## 17. Availability, connectivity and practical limits

| Component unavailable | What stops | What remains |
| --- | --- | --- |
| Agent service/log source | New activity and/or prompt submission | Saved pairing and existing archives |
| Local watcher | Activity forwarding and task polling | Hosted relay, stored pairing and delivered Telegram messages |
| User computer offline | Agent observation and execution on that computer | Hosted relay URL and server-side pairing state |
| Convex/network connection | New relay requests cannot complete | Local source archive and active-watcher retry path |
| Telegram API throttled/unavailable | Message delivery and/or incoming bot updates are delayed | Existing local records and relay metadata |
| npm registry | New package downloads/updates | Already installed CLI and running backend |
| GitHub | Source fetch/push workflow | Already deployed Convex functions and installed packages |

Convex hosting does not keep the user's local agent running after the laptop is shut down. A stable relay address solves server reachability; the coding work still depends on the agent's own runtime.

Polling and HTTP operations consume backend usage. There is no promise of unlimited free scale. More devices, more activity and frequent polling increase function/database/network usage; monitor the selected hosting account's actual limits.

## 18. Services discussed but not part of the active deployment

Cloudflare Tunnel, Railway, Render, Trigger.dev, PocketBase, HydraDB, Better Auth and YOURLS were considered during hosting discussions. They are not runtime services in the current hosted AethraLive path.

The active arrangement is the local Node watcher plus Convex plus Telegram. The optional Node/SQLite relay is maintained in the source as an alternative. No Cloudflare Tunnel process is needed for the Convex URL.

## 19. Quick source lookup

| Question | Source |
| --- | --- |
| Which CLI options and default relay are used? | [src/cli.ts](src/cli.ts) |
| How does OpenCode connect and receive prompts? | [src/adapter.ts](src/adapter.ts) |
| How do Codex and JSONL records become activity? | [src/agents.ts](src/agents.ts), [src/activity.ts](src/activity.ts) |
| How are messages split, escaped and batched? | [src/protocol.ts](src/protocol.ts), [src/local.ts](src/local.ts) |
| What happens when an agent run stops? | [src/lifecycle.ts](src/lifecycle.ts) |
| Which public hosted routes exist? | [convex/http.ts](convex/http.ts) |
| Which ownership/delivery/task rules are transactional? | [convex/state.ts](convex/state.ts) |
| What is stored in the hosted database? | [convex/schema.ts](convex/schema.ts) |
| What expires automatically? | [convex/crons.ts](convex/crons.ts), [convex/state.ts](convex/state.ts) |
| How does the optional local server work? | [src/relay.ts](src/relay.ts), [src/store.ts](src/store.ts) |
| How are deployment secrets and pairing migration handled? | [scripts/convex-setup.mjs](scripts/convex-setup.mjs) |
| What still needs verification? | [todo.md](todo.md) |
