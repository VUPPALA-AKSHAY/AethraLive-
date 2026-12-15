# npm release guide

## Package identity

- Package: `aethralive`
- Current published version: `0.4.0`, verified as the registry's `latest` version.
- Changes in `0.4.0`: multi-agent adapters (Codex, Claude Code, Antigravity, custom ACP) through Agent Client Protocol, MCP-based Telegram setup (`aethralive mcp`), `/pause` and `/continue` resumption, runtime switching with `/runtimes`, and the VDO.Ninja live screen share. Real incoming Telegram task verification remains tracked separately in `todo.md`.
- Registry: `https://registry.npmjs.org/`
- npm account used: `vuppalaakshay`

## First-time account setup

1. Create/verify the npm account.
2. Enable 2FA for publishing.
3. Log in from the release machine:

```powershell
npm login
npm whoami
```

## Before publishing

Run tests and inspect the exact tarball contents:

```powershell
npm.cmd test
npm.cmd pack --dry-run
```

Confirm `.env`, databases, logs, credentials, source transcripts, and local archives are absent. `.env.example` is safe only if it contains placeholders, never real secrets.

## Release a new version

On a clean worktree, choose a new version. By default `npm version` also creates a Git commit and tag; review that behavior before running it:

```powershell
npm version patch
```

Use `minor` or `major` only for intentional semver changes. Then build, test, preview, and publish:

```powershell
npm.cmd test
npm.cmd pack --dry-run
npm publish
```

Complete the browser/2FA prompt if npm requests it. Verify availability:

```powershell
npm view aethralive version
npm view aethralive dist-tags --json
```

## Publication record (0.3.8 — 2026-11-24)

`aethralive@0.3.8` is published and verified as the registry `latest` tag. It adds the Agent Live View: the `/app` mini app streams the paired laptop's screen (~5 fps JPEG) through the Convex relay, authorized by Telegram Mini App initData signatures; `/screen on|off|status` controls the laptop streamer. Convex production (`standing-armadillo-358`) was deployed first, the GitHub `main` push (`48d99b8`) followed, then npm publication with browser 2FA approval by the owner. Automated verification: 46 Node tests and 18 Convex tests. Package preview: 65 files, 80.5 kB, no local credentials or state. A real capture smoke test on the laptop compiled the C# helper and streamed ~4.7 fps with visually verified frames. The laptop's previous pairing was found revoked; the owner must re-pair with `npx aethralive@latest` before using the live view. Note: a PowerShell capture prototype was rejected because Windows Defender (AMSI) blocks PowerShell screen-capture streaming; the shipped capture is a small C# helper compiled with the .NET Framework compiler that ships with Windows.

## Publication record (0.4.0 — 2026-12-13)

`aethralive@0.4.0` is published and verified as the registry `latest` tag. It briefly showed **Validating** while npm's automated review ran (a 404 on `/aethralive/0.4.0` in the meantime); the review cleared on 2026-12-13 and `npm view aethralive version` now returns `0.4.0`. The published tarball matches the local pack preview: shasum `88fb56f5f3ca330791e5a50cdc4fbfda9a80d637`, 86 files, 509.6 kB unpacked.

Release contents: multi-agent adapters (Codex, Claude Code, Antigravity, custom ACP) over Agent Client Protocol with `/runtimes` switching, MCP-based Telegram setup (`aethralive mcp`, `aethralive_setup`/`aethralive_status`/`aethralive_disconnect`), `/pause` and `/continue` session resumption, and the VDO.Ninja live screen share from 0.3.9. Automated verification on the release machine: 60 Node tests and 22 Convex tests passing. Package preview: 86 files, 117.1 kB, no local credentials, state or transcripts. Convex production `standing-armadillo-358` was deployed before publication and `/health` returned `{"ok":true}`. GitHub `main` was pushed as `a189d02`; unpublished working files (cookies, token-capture and environment-scan scripts, other project folders) were intentionally excluded and remain local. Note: the GitHub repository was observed as public at release time even though `github.md` describes it as private; confirm its visibility.

## Publication record (0.4.1 - 2026-12-13)

`aethralive@0.4.1` is published and verified as the registry `latest` tag. Release contents: the adaptive Telegram live panel (`src/telegram-ui.ts`), MCP setup that talks to the agent in its own words, ACP project-chat copies through `session/fork`, and one shared Telegram formatter for tables, code, bold text and collapsible tool cards.

Automated verification on the release machine: **72 Node tests and 24 Convex tests**, 96 in total, plus a clean `tsc` build of the Convex functions. The new coverage exercises an OpenCode to ACP and back round trip, in-place card edits, rejection of a stale or unexpected button, and pause and resume driven from the card itself. Package preview: 89 files, 134.2 kB packed, 585.0 kB unpacked, shasum `2521e4ab1fadf2a2146d8e4bfc052b2c598934a8`, no local credentials, state or transcripts.

Order of operations: Convex production `standing-armadillo-358` was deployed first and `/health` returned `{"ok":true}`; GitHub `main` was pushed as `b36e0c1` with tag `v0.4.1`; npm publication followed with the owner's one-time pass. The companion `AethraLiveDOCS` site was committed as `d4a3a70` and deployed to Vercel (17 static pages, the adaptive card section and the MCP lifecycle page verified live). Unpublished working files (cookies, token-capture and environment-scan scripts, other project folders) remain local by design.

## Publication record (0.4.2 - 2026-12-15)

`aethralive@0.4.2` is published and verified as the registry `latest` tag. Release contents: the MCP pause handoff that survives closing the Telegram app — `/pause` persists the handoff so another MCP-connected agent opened on the same laptop with the same AethraLive home can resume via `/continue` without a new pairing link, the relay stores the handoff under a new `devices.by_handoff` index, a paused MCP reconnect announces "Updates are still paused" instead of appearing live, and the README documents the handoff and `/revoke`.

Order of operations: 72 Node tests and 25 Convex tests passed; Convex production `standing-armadillo-358` was deployed first (`--message "Release: pause handoff across MCP agents"`, new `devices.by_handoff` index) and `/health` returned `{"ok":true}`; GitHub `main` was pushed as `ee2436b`; `npm version 0.4.2` produced commit `1782a87` with tag `v0.4.2`, pushed to GitHub; npm publication followed with the owner's browser login and completed as `latest`. Package preview: 89 files, 138.6 kB packed, 612.3 kB unpacked, shasum `703277a6c0b8cda854d1d029c56738d2672a937d`, no local credentials, state or transcripts. Unpublished working files (cookies, token-capture and environment-scan scripts, other project folders) remain local by design; `deployment.md` and `github.md` stay untracked working notes under the `.gitignore` `*.md` allowlist.

## Publication record (0.3.9 — 2026-11-24)

`aethralive@0.3.9` is published and verified as the registry `latest` tag. It adds Live Screen Share through VDO.Ninja: the watcher reads `ADMIN_USER_ID` and `VDO_STREAM_ID` from the environment (generating and persisting a 24-character stream id in the AethraLive home directory when absent), prints the vdo.ninja host push URL at startup, and answers `/live` — also reachable as an "Open Live" button in the `/menu` keyboard and the mini app grid — with a "Watch Live Screen" https URL button opening the vdo.ninja viewer. `/live` is restricted to the configured admin Telegram id (the relay now returns the device owner id with claimed commands; other users receive a restricted notice). The relay validates https URL buttons and rejects anything else. Security review of VDO.Ninja before adoption: clean on all eight threat databases, one patched example-page XSS (CVE-2025-62613, fixed 28.4), no malware; stream ids remain secret because the id is the access key. Convex production was deployed first, GitHub `main` pushed (`94c1da0`), then npm publication completed with the owner's browser 2FA; the version passed npm's automated review before availability. Verification: 49 Node tests and 20 Convex tests.

## User installation

Publication record (2026-11-16): `aethralive@0.3.4` is published. After initial propagation delay, the registry version endpoint, latest endpoint, and tarball all returned HTTP 200; latest is 0.3.4. The hosted Convex relay was deployed with code-pairing support and stale revoked-device selection recovery. Automated validation: 39 Node tests and 16 Convex tests, zero runtime dependency advisories, and 57 allowed package files without local credentials/state. The real laptop watcher was restarted and its production heartbeat verified. No synthetic agent task was submitted.

Release 0.3.4 fixes QR/code onboarding and reconnects. For the shared hosted bot, users run `npx aethralive@latest`; no relay URL or token is required. A bare `npx aethralive` inside this source repository can resolve the local package, so source users must build after pulling changes. `npm start` loads `.env` whereas `npx aethralive` uses shell environment variables; keep `--home`/`AETHRALIVE_HOME` consistent to reuse the same pairing and session. The CLI prints a new QR/code only when unpaired or revoked; an already paired installation resumes automatically. A fresh pairing preserves the previous saved session but creates fresh credentials and a fresh local delivery journal.

```powershell
npm.cmd install --global aethralive
aethralive connect --relay https://relay.example.com
```

Users do not need the Telegram bot token. They only need the published CLI and the relay URL.

## Release safety

Never publish from a directory containing `.env` if package inclusion rules have not been reviewed. Publishing is public distribution even when the GitHub repository is private. The package should contain only the runtime files, README, package metadata, and placeholder `.env.example`.

## End-to-end release checklist

1. Verify the intended branch and worktree with `git status`; review uncommitted changes before proceeding.
2. Verify `npm whoami` is `vuppalaakshay` and `npm view aethralive version` matches expectations. A published version cannot simply be overwritten; choose a new version.
3. Run tests, then select the version. `npm version patch` changes package metadata and, by default, commits and tags it. Inspect `git status`, `git log -1` and `git tag --points-at HEAD` afterward.
4. Run `npm.cmd pack --dry-run` and inspect every included file. The `files` allowlist in `package.json` controls the normal contents; also check compiled output and source maps for secrets or private content.
5. Run `npm publish` and complete npm's browser or 2FA challenge. Verify `npm view aethralive version` and `npm view aethralive dist-tags --json`; registry propagation may take a short time.
6. Push the release commit and tag explicitly to the intended GitHub remote. Pushing GitHub changes and publishing npm are separate actions; a failure of either needs its own recovery.

`npm install aethralive` installs a local dependency; `npm install --global aethralive` exposes the `aethralive` command on the user's PATH. `npx aethralive` can run the package without a global installation. Version `0.2.0` defaults to localhost; the published `0.3.0` uses `https://standing-armadillo-358.convex.site` automatically. Self-hosters may override it using `--relay` or `AETHRALIVE_RELAY`. GitHub documentation changes do not alter a previously published npm tarball; a new package version is needed for changes to packaged files.
