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

- npm package: `aethralive`
- Published version: `0.2.0`
- Node requirement: `>=24`
- GitHub repository: `https://github.com/VUPPALA-AKSHAY/AethraLive-` (private)
- Main branch: `main`
- Latest documented commit: `65b4cfc`

## Security rules

- Never commit `.env`, Telegram tokens, npm tokens, Convex deploy keys, or GitHub credentials.
- Do not paste secrets into chat.
- Rotate the Telegram bot token through BotFather if exposed.
- Keep the GitHub repository private unless public source distribution is intentional.
- Review `npm pack --dry-run` before every npm publish.

## Current limitations

The existing relay is a regular long-running Node process using native SQLite. Convex, PocketBase, Cloudflare Workers, and Trigger.dev are not drop-in deployment targets for this code. Moving to one of those services requires a deliberate backend adapter/rewrite.
