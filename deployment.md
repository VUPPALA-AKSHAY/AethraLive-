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
