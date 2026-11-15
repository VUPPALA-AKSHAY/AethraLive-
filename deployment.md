# Deployment guide

## Important deployment decision

The current relay needs:

- one continuously running Node.js process;
- a public HTTPS URL for remote clients;
- persistent storage for `pairing.sqlite`;
- one Telegram polling receiver, or a carefully implemented Telegram webhook mode.

Do not deploy the current relay to a stateless/serverless host without persistent storage. Lost storage means lost pairings and delivery state.

## Current relay deployment

Use a Node host, VPS, or an always-on machine. Configure:

```text
TELEGRAM_BOT_TOKEN=<secret stored only on the relay>
AETHRALIVE_HOST=0.0.0.0
AETHRALIVE_DB=/data/pairing.sqlite
PORT=<host-provided port, if required>
```

Build and start:

```powershell
npm.cmd install
npm.cmd run build
npm.cmd run relay
```

Attach a persistent volume mounted at `/data`, expose HTTPS through the host, and verify `/health`. Give end users the resulting URL:

```powershell
npm.cmd install --global aethralive
aethralive connect --relay https://relay.example.com
```

## Cloudflare Tunnel option

For testing, keep the relay on the owner's machine and run:

```powershell
cloudflared tunnel --url http://127.0.0.1:8787
```

The temporary `trycloudflare.com` URL remains valid only while that tunnel process runs. A named tunnel with a domain provides a stable hostname, but the relay machine must remain online.

## Convex option

Convex provides a stable production `*.convex.site` URL, but the current relay cannot be deployed unchanged. A Convex migration must replace SQLite with Convex tables, expose HTTP actions, and replace Telegram polling with webhook processing. See `convex.md`.

## Deployment checklist

- [ ] Relay token is set as a host secret, not committed.
- [ ] `AETHRALIVE_HOST` allows the hosting platform to reach the process.
- [ ] SQLite path is on persistent storage.
- [ ] Only one Telegram update receiver is active.
- [ ] HTTPS is enabled.
- [ ] Health endpoint and logs are monitored.
- [ ] Pair one test device before inviting users.
- [ ] Confirm a relay restart preserves the pairing.

## Operations and troubleshooting

1. Check Node with `node -v` (24 or newer), build with `npm.cmd run build`, then start the relay in its own terminal.
2. Request `http://127.0.0.1:8787/health` locally, or `https://<your-host>/health` through the proxy. A successful health response alone does not verify Telegram pairing or delivery.
3. Pair from a separate client, send an agent response, and confirm readable text and tool activity in that client's Telegram chat.
4. Restart the relay and verify the same device remains paired; test a second Telegram account to check isolation.
5. Store backups using a SQLite-aware backup method or stop the relay before copying the database. Restrict access to backups; they contain pairing metadata and hashed credentials.

For `401`, check whether the device was revoked and pair again if needed. For connection failures, check the relay URL, process, DNS, HTTPS proxy and firewall. For `429`, allow the queue to retry according to Telegram's response. Do not run another polling relay for the same bot. Before switching the bot to webhooks, verify Telegram's existing webhook configuration and plan a reversible cutover.

The authenticated Convex team is `vuppala-akshay`, project `aethralive`. Production uses `https://standing-armadillo-358.convex.site`, and the bot webhook is configured there. The old local relay is stopped; device credentials and the local watcher pairing were migrated. The current token is used with the owner's explicit approval. See `convex.md` for the setup script and rollback procedure. The published CLI `0.3.0` defaults to this hosted relay; the public npm package and the hosted backend are deployed separately.
