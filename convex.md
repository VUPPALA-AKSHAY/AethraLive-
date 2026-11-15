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
5. CLI changes so `--relay` targets the Convex `.convex.site` URL.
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

The GitHub account used for this repository is `VUPPALA-AKSHAY`. The npm account is `vuppalaakshay`. No Convex account has been authorized or selected in this workspace yet. Do not invent an account identity; record the actual Convex organization/project only after the owner signs in.

## Decision

Convex is a valid permanent-URL target, but it is a backend rewrite. For an immediate release, deploy the existing Node relay to a persistent Node/VPS host. For a managed serverless product, perform the Convex migration as a separate change.
