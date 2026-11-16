# AethraLive project context

## Product

AethraLive streams coding-agent activity into private Telegram chats. It is the renamed successor to CodeRemote. The bot is `@AethraLiveBot`.

The transport separates agent observation from presentation:

- OpenCode adapter: observes an existing OpenCode v2.3 service through the official client.
- Codex adapter: experimental local-session-log adapter.
- JSONL adapter: neutral integration for other agents.
- Telegram presentation: readable text, expandable thoughts/tool blocks, continuation messages, attachments for large output, retries, and lifecycle cancellation.

The relay never sends raw event JSON as the user-facing message. It keeps agent/session identity and lifecycle metadata internal.

## Current architecture

The current implementation is a Node.js relay plus a local CLI watcher:

1. The relay owns `TELEGRAM_BOT_TOKEN` and is the only Telegram update receiver for the bot.
2. A CLI installation creates a one-time pairing QR/link.
3. Telegram pairs the installation to a device credential.
4. The local watcher observes the user's agent and posts activity to the relay.
5. The relay maps the authenticated device to its Telegram chat and delivers formatted messages.

The relay uses SQLite for device ownership, pairing expiry, revocations, Telegram update offsets, receipts, message IDs, and stream generations. It does not store source code or the bot token in the database.

## Shared-bot model

All users use the same bot, but each installation has its own pairing credential and chat mapping. The bot token must stay on the relay host. End users should never receive the token or the relay owner's `.env` file.

One relay/update receiver must run for a bot. A local `127.0.0.1` relay is only reachable from the same computer. A public multi-user product needs one always-on HTTPS relay URL.

## Current package

Pairing repair (2026-11-16, release 0.3.4): the CLI now prints a banner and supports a separate 60-bit AL- code as a fallback to Telegram links. The relay accepts a code sent alone, `/pair CODE`, or `/start CODE`; legacy deep links still work. Codes are hashed and expire in ten minutes. A private user's code redemption is rate-limited to ten attempts per minute and is atomic with webhook deduplication. A used code cannot transfer ownership or revive a revoked device. Repeating a valid consumed code from its original owner returns an already-connected message. `/start` reports the owner's actual connection state.

Telegram native controls (release 0.3.5): `/menu`, `/models`, `/sessions`, `/agents`, `/commands`, `/devices`, permissions, questions and Ghost Mode use inline keyboards. Long lists are paginated; callback queries are acknowledged and edit the originating menu message. Dynamic selections use short watcher-local opaque action IDs so Telegram's 64-byte callback limit never exposes long model/session commands. Stop, new chat and compaction require confirmation. User/device ownership checks remain on the Convex relay; no OpenCode harness or configuration is changed.

The saved session/agent are also stored in `resume.json` without device credentials. Revocation clears invalid credentials but preserves this selection. First use chooses a recent non-child session, preferring the current project directory; later runs resume the saved ID. `--select-session` explicitly opens the terminal picker. With the same home directory, a repeated launch redisplays pending pairing details or reports that a valid watcher is already running. A legacy watcher stuck before session selection is asked to stop through its own stop file, then setup continues. No OpenCode configuration or power settings are changed by these onboarding fixes.

- npm package: `aethralive`
- Published version: `0.3.0` (registry version and `latest` tag verified).
- Node requirement: `>=24`
- GitHub repository: `https://github.com/VUPPALA-AKSHAY/AethraLive-` (private)
- Main branch: `main`
- Check the current commit with `git log -1 --oneline`; it changes as work continues.

## Security rules

Owner preference recorded 2026-11-15: use the existing `TELEGRAM_BOT_TOKEN` in local `.env` for deployment. The owner explicitly authorized its continued use and asked not to repeat token-rotation reminders. Keep its value private and outside source control and packages.

- Never commit `.env`, Telegram tokens, npm tokens, Convex deploy keys, or GitHub credentials.
- Do not paste secrets into chat.
- Keep the GitHub repository private unless public source distribution is intentional.
- Review `npm pack --dry-run` before every npm publish.

## Current limitations

The original relay is a long-running Node process using native SQLite. A separate Convex implementation now exists and has been deployed without Telegram activation; live end-to-end testing and cutover remain outstanding. PocketBase, Cloudflare Workers, and Trigger.dev are not drop-in deployment targets for the original Node server.

## Two-way prompting in progress

Version `0.3.0` adds a prompt capability to the agent adapter, implemented for OpenCode using `session.prompt` on the already selected session. The Convex relay can route a Telegram message to an active paired device, and `/devices` and `/use` resolve ambiguity. Codex and JSONL do not currently support remote prompting. This capability is implemented, mock-tested, merged to `main`, and published to npm; real incoming Telegram task verification remains outstanding. See `todo.md` and `convex.md` for remaining work and failure behavior, and `techloies.md` for the detailed technology and connection map.

## Source map

| File | Responsibility |
| --- | --- |
| `src/cli.ts` | CLI commands, QR pairing, session selection, watcher and delivery loop |
| `src/agents.ts`, `src/adapter.ts` | Codex, JSONL and OpenCode source adapters |
| `src/activity.ts` | Source event to neutral activity conversion |
| `src/lifecycle.ts` | Active-run state, interruption and stale-delivery cancellation |
| `src/local.ts` | Local journal, checkpoints and batching |
| `src/protocol.ts` | Telegram presentation operations and content formatting |
| `src/relay-main.ts`, `src/relay.ts` | HTTP server, Telegram update receiver and message delivery |
| `src/store.ts` | SQLite pairing, device and delivery state |
| `src/telegram.ts`, `src/widget.ts` | Telegram API calls and optional status widget/fallback |
| `src/test/` | CLI, presentation, relay and widget tests |

## Pairing and operating details

The CLI requests a pairing, displays a QR and polls with a separate bearer credential. Pairing tokens expire after ten minutes and are single-use. A private Telegram `/start` message completes the pairing. The relay stores hashes of pairing and device credentials; the local client keeps its own device credential in its AethraLive home directory. Protect the local home directory and relay database as sensitive data. `/revoke` revokes the sender's devices; `aethralive unpair` revokes one device. Pairing credentials are not interchangeable with the bot token.

`aethralive connect` pairs without selecting an agent. `aethralive` starts watching; use `--agent opencode`, `--agent codex`, or `--agent jsonl --events <file>`. `status` reports local state and `stop` requests watcher shutdown. The default relay is localhost; remote URLs must use HTTPS. An installation tied to a different relay must currently unpair before changing it.

## Delivery guarantees and boundaries

Text is batched mechanically, without summarizing, and continues into new messages at 3,600 UTF-16 units. Telegram may rate-limit sends or edits, so the watcher retries. Events are journaled locally and delivery is at least once: a crash after Telegram accepts a message but before its receipt is saved can produce a duplicate. Interruptions suppress stale pending presentation while preserving pairing. Telegram and the relay necessarily receive the activity text; avoid sending sensitive project contents if this is unacceptable. No automatic journal-retention policy is implemented.

OpenCode discovery observes an existing service and does not require modifying the user's OpenCode configuration. Other agents require an implemented adapter or a compatible JSONL producer.
