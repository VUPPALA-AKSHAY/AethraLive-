# Convex plan and CLI notes

## What Convex provides

Convex HTTP actions are exposed at a stable production URL like:

```text
https://<deployment-name>.convex.site
```

Production deployments do not expire. Preview deployments on Free/Starter plans expire after five days. Custom domains require Convex Pro.

## What must be rewritten

Convex is not a drop-in host for the current Node relay. The migration needs:

1. Convex tables for devices, pairings, receipts, messages, settings, and stream generations.
2. HTTP actions for pairing creation/status, authenticated device activity, revocation, and health checks.
3. Telegram webhook handling instead of the current long-polling loop.
4. A server-side Telegram action that sends and edits messages without exposing the bot token.
5. Preserve the existing CLI HTTP contract, so `--relay` can target the Convex `.convex.site` URL without requiring a new CLI version solely for the hostname; changes may still be needed for compatibility.
6. Tests for transactionality, replay protection, device isolation, rate-limit retry, and webhook deduplication.

Do not claim the migration is complete until these tests pass in a production deployment.

## CLI setup (after Convex authorization)

Use `npx.cmd` on Windows if PowerShell blocks `npx.ps1`:

```powershell
npx.cmd convex login
npx.cmd convex dev
npx.cmd convex deploy
```

The CLI creates/uses a Convex project and prints the deployment URL. Keep deploy keys in environment variables or the platform secret manager; never commit them.

## Account record

The GitHub account used for this repository is `VUPPALA-AKSHAY`. The npm account is `vuppalaakshay`. On 2026-11-15, `npx.cmd convex login status` confirmed access to `VUPPALA AKSHAY's team` (team slug `vuppala-akshay`). The Convex account username/email has not been verified. Project `aethralive` has development deployment `determined-ram-764` and production deployment `standing-armadillo-358`. Production HTTP origin: `https://standing-armadillo-358.convex.site`. Its `/health` response was verified. The Telegram token and webhook are not configured on production; the bot has not been cut over or tested end to end.

## Decision

The initial Convex backend and OpenCode prompt adapter are implemented. Automated tests do not replace a real end-to-end Telegram test. Keep the existing Node relay available until the token has been rotated and the new bot route is verified.

## Current implementation and limitations

`convex/schema.ts`, `state.ts`, `http.ts` and `crons.ts` implement the relay state, HTTP routes and expiry cleanup. Pairing tokens and device credentials are hashed before storage. Telegram prompts are stored temporarily in Convex and are scoped to an active user's device and its selected session. `/devices` lists active devices, and `/use <device-id>` chooses one. With exactly one active device and no prior selection, it is chosen automatically. The watcher accepts prompts only for an adapter with a prompt capability; currently this is OpenCode. Codex and JSONL remain observation-only.

Tasks are marked claimed before leaving Convex to avoid automatic duplicate execution. A process crash or lost response between claim and OpenCode submission can lose a task; the user must resend it. Telegram activity delivery remains at least once: the external Telegram call and Convex receipt cannot be atomic. Stream-generation checks suppress stale sends before claiming, but a request already in flight cannot be guaranteed cancelled by a separate Convex request. These limitations need explicit coverage during live validation.

Run `npm.cmd test` and `npm.cmd run test:convex` before deployment. Production requires securely configured `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, and `TELEGRAM_WEBHOOK_SECRET`. A token previously exposed in chat must be rotated before configuring production. Switching the bot webhook changes the update receiver and interrupts the current polling relay; do not perform cutover until a rollback and live test are ready.

## HTTP compatibility contract

The existing client expects JSON responses at the root of the relay origin. Preserve these routes and status/error semantics when implementing the replacement:

| Method and route | Purpose |
| --- | --- |
| `GET /health` | Health response |
| `POST /pairings` | Create one-time pairing; return token, poll credential, device credential, expiry and Telegram deep link |
| `GET /pairings/status` | Poll pairing using its bearer credential |
| `POST /telegram/webhook` | Receive authenticated Telegram updates |
| `GET /device` | Validate a paired device and return device and bot information |
| `DELETE /device` | Revoke the requesting device |
| `POST /stream` | Set the current device generation |
| `POST /activity` | Deliver one validated operation and acknowledge it |
| `POST /commands/poll` | Authenticate an active OpenCode watcher and claim a task for its selected session |
| `POST /commands/result` | Record task-submission outcome and notify the device's Telegram chat |

The client treats 400, 401, 403, 409 and 413 as fatal; 429 uses `retryAfter` seconds. Requests have a 55-second timeout. Preserve input limits and private-chat ownership checks, and never log credentials, webhook bodies, or agent activity by default.

## Migration risks and acceptance tests

Convex mutations can atomically create a device and consume a pairing, but Telegram sends are external side effects. Design explicit per-device ordering, operation receipts, idempotency, retry handling and generation checks around that boundary; transactional database updates alone cannot guarantee exactly-once Telegram delivery. Test concurrent duplicate operations, stale generations, revocation during sending, crashes after Telegram accepts a message, 429 retries, and delivery ordering. A webhook must validate Telegram's secret-token header and handle duplicate updates safely.

Test two Telegram users in separate chats, single-use and expired QR links, document attachments, Unicode, message edits, live text, stop/restart, and revoked devices. Deploy a separate development bot for testing. Telegram can have only one webhook configuration per bot: changing the live bot's webhook or polling setup is a cutover affecting existing users and should happen only after the replacement passes tests. Export/backup existing state and plan a rollback before cutover; existing SQLite pairings will not automatically migrate to Convex.

## Useful commands

```powershell
npx.cmd convex login status
npx.cmd convex project --help
npx.cmd convex dev --help
npx.cmd convex deployment --help
```

`convex dev` configures and syncs a development deployment; `convex deploy` targets production. Confirm the selected team, project and deployment before running either, and do not commit `.env.local`. Consult the [CLI reference](https://docs.convex.dev/cli/overview) and [HTTP action documentation](https://docs.convex.dev/functions/http-actions) for current behavior.
