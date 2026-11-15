# Ghost Mode + Full Telegram Control — Build TODO (todo1.md)

Date: Nov 16 2026 · Status markers: `[ ]` pending · `[~]` in progress · `[x]` done · `[P]` = runs in PARALLEL

**User decision (recorded):** Ghost Mode sets **BOTH "Plugged in" AND "On battery"** lid/sleep/hibernate values to **Do nothing**. Originals for both saved + restored. Auto-expiry 8h, recovery agent, heat warnings all stay.

---

## Track A — Ghost Mode core (LOCAL) 🚦 start first
- [x] **A1. `src/ghost.ts`** — Ghost Mode engine
  - GUIDs: LIDACTION `5ca83367-6e45-459f-a27b-476b1d01c936` (SUB_BUTTONS `4f971e89-…`), STANDBYIDLE `29f6c6db-…`, HIBERNATEIDLE `9d7815a9-…` (SUB_SLEEP)
  - Save originals (AC **and** DC) by parsing `powercfg /q` locale-independently (last two `0x…` lines = AC, DC)
  - Capture active scheme GUID via `powercfg /getactivescheme`
  - `/ghost on` → save → `setacvalueindex`+`setdcvalueindex` = 0 ×3 → `setactive SCHEME_CURRENT` → write marker `ghost.json` (home, scheme, saved, expires = +8h, created, pid, instance)
  - `/ghost off` → restore saved values → delete marker
  - `/ghost status` → marker state + expiry + warning text
  - Refuse to enable if ANY original can't be parsed (never change what we can't restore)
  - Injectable command runner (tests mock it); Windows-only guard
- [x] **A2. `src/recovery-main.ts`** — standalone recovery bin `aethralive-ghost-recovery`
  - `--home DIR`; reads `ghost.json`; restores if watcher pid dead OR expiry passed; logs `ghost-recovery.log`; deletes marker after restore
- [x] **A3. `src/ghost-tasks.ts`** — Windows scheduled tasks (no admin, per-user)
  - `AethraLiveGhostRecovery` (on logon) + `AethraLiveGhostRecoveryCheck` (every 5 min)
  - install / remove / status via `schtasks`; auto-installed on first `/ghost on`
- [x] **A4. `src/cli.ts`** — `aethralive ghost install|remove|status|on|off` CLI subcommand

## Track B — Telegram routing + session switching (LOCAL) [P] with Track A
- [x] **B1. `src/lifecycle.ts`** — make `LiveQueue.root` mutable + `switchRoot(next)` (epoch++, discardPending, reset controller/stopped/completed)
- [x] **B2. `src/cli.ts`** watch loop — restartable: `pendingSession` var, per-iteration turn signal, on switch → `switchRoot`, save config, re-sync epoch
- [x] **B3. `src/cli.ts`** commands loop — route:
  - `/ghost …` → local ghost handler (never sent to OpenCode)
  - other `/…` → `adapter.control(session, text)` → reply text (≤4000) + optional session switch
  - plain text → `adapter.prompt` (unchanged)
- [x] **B4. `src/controls.ts`** — add `/ghost on|off|status` line to menu + `/ghost status` button

## Track C — Convex relay changes [P] with Tracks A/B
- [x] **C1. `convex/state.ts` `telegramCommand`** — queue `/` commands only when `device.controls === true`; friendly error otherwise; keep `/devices` `/use` `/revoke` as-is
- [x] **C2. `convex/state.ts` `takeCommand`** — slash commands exempt from session-match deletion; keep 10-min cleanup
- [x] **C3. `convex/state.ts` `finishCommand`** — accept optional `text` (≤4000), return chat
- [x] **C4. `convex/http.ts`** — `/commands/result` sends the returned control text to Telegram (fallback to fixed messages); `/commands/poll` unchanged

## Track D — package + tests [P] after code lands
- [x] **D1. `package.json`** — bin `aethralive-ghost-recovery` → `dist/recovery-main.js`
- [x] **D2. `src/test/ghost.test.ts`** [P] — mock runner: save/apply/restore round-trip, locale-independent parse, refuse-on-unreadable, expiry, on/off/status text
- [x] **D3. extend `src/test/cli.test.ts`** [P] — `/ghost status` round-trip through a mock relay (no powercfg in CI: ghost handler invoked but reports "unsupported" gracefully on non-Windows)
- [x] **D4. extend `convex/state.test.ts`** [P] — slash command requires `controls`, passes through with `controls`, result text passthrough
- [x] **D5. `npm run build`** + `npm test` (node --test) + `npm run test:convex` (vitest)

## Track E — docs + ship (after tests green, user confirms)
- [x] **E1.** README: Ghost Mode section (what changes, recovery agent, heat warning, "never in a bag")
- [x] **E2.** Verify real powercfg GUID parse on this machine (read-only query, no changes)
- [x] **E3.** Commit + push to `main` — ONLY after user says yes
- [x] **E4.** `npm version patch` + publish 0.3.1 — ONLY after user approves in browser/2FA
- [x] **E5.** `npx convex deploy` production — after tests

## Parallel plan
```
A1 ghost.ts ──┬─→ A2 recovery ─→ A4 CLI ghost cmd
              └─→ B1 lifecycle ─→ B2/B3 cli wiring ─→ B4 controls
C1–C4 convex (independent) ──────────────┘
D1–D4 tests (after A+B+C land) → D5 build+test → E docs → ask user → commit/push
```

## Safety rules fixed in design
1. Windows-only; other OS gets a clear "not supported" message, no changes
2. Originals saved BEFORE any change; restore exact values
3. 8h auto-expiry; recovery agent at logon + every 5 min
4. OpenCode harness/config never touched
5. Heat warning sent on every `/ghost on`: never in a bag, hard surface, vents clear
6. Battery at 5% still force-hibernates (Windows built-in last resort) — unchanged

