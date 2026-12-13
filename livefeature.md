# Live Screen Share — feature specification

Status: shipped in `aethralive@0.3.9`; current release `0.4.0`. Last update: 2026-12-13.
Owner: AethraLive. Scope: Windows laptop watcher → phone viewer through VDO.Ninja WebRTC.

---

## 1. Purpose

Let the paired Telegram owner watch the laptop screen **live and continuously** while the AI agent
works on it — the same experience as a Google Meet screen share, but:

- started from Telegram in one tap ("Open Live"),
- viewable from the phone inside Telegram,
- strictly limited to the admin Telegram account,
- with no installed streaming software on the laptop.

The first implementation streamed individual JPEG frames through the Convex relay (~5 fps,
per-frame polling). That was rejected as a slideshow. This feature replaces it with real
WebRTC video via VDO.Ninja, while keeping the relay only as the bot + link authority.

---

## 2. Requirements

| # | Requirement | Implementation |
|---|---|---|
| R1 | Admin-only | `ADMIN_USER_ID` check in the watcher before a link or capture window is issued |
| R2 | Consistent secret stream id | `VDO_STREAM_ID` env, else persisted random 24-char id in `<home>/live.json`, else generated |
| R3 | One-tap start from Telegram | `/live` and the menu button "Open Live"; the login window opens by itself |
| R4 | Direct capture of the agent window | Chrome launch flag `--auto-select-window-capture-source-by-title` |
| R5 | No media picker | Chrome is started fresh with a dedicated profile so the auto-select flags apply |
| R6 | Watch link for the phone | Inline URL button "Watch Live Screen" → `https://vdo.ninja/?view=<id>&autoview` |
| R7 | Clean end | "End Live" button → capture window is closed and the publisher disconnects; closing the window manually also ends sharing |
| R8 | Cleanup on watcher exit | `stopHostCapture()` runs in the watcher `finally`, so a stopped/revoked watcher never leaves a publishing window |

---

## 3. Why VDO.Ninja

Evaluated options for screen transport:

| Option | Latency | Telegram WebView | Install | Verdict |
|---|---|---|---|---|
| Convex JPEG frames (v1) | ~1–2 s | yes | none | rejected: slideshow |
| HLS / MSE | 1–3 s | iOS risk | none | poor latency |
| Self-built WebRTC + TURN | ~100–300 ms | yes but flaky in WebViews | none | weeks of work, infra cost |
| **VDO.Ninja (WebRTC)** | **~100–300 ms** | **works** | **none** | **chosen** |

Security review performed before adoption: clean on Google Safe Browsing, VirusTotal, PhishTank,
OpenPhish, Urlhaus, Spamhaus, SURBL, DNSFilter; the only known CVE (CVE-2025-62613, reflected XSS
in an examples page) was fixed in 28.4. VDO.Ninja is a static HTTPS frontend; the stream itself is
peer-to-peer WebRTC, so the site never carries the video. Exposure trade-off: the viewer sees the
publisher IP (acceptable — the viewer is the owner) and Cloudflare logs the full URL (acceptable
with a random id).

---

## 4. Architecture

```
Telegram (admin phone)
   │  /live  (or "Open Live" button)
   ▼
Watcher CLI ── resolveLiveConfig(home)
   │             ├─ stream id from VDO_STREAM_ID / live.json / new random
   │             ├─ admin check (ADMIN_USER_ID)
   │             ├─ launchHostCapture(): chrome.exe --app=<hostUrl> --user-data-dir=<home>/capture-profile
   │             │                            --auto-select-window-capture-source-by-title=<VDO_CAPTURE_WINDOW>
   │             └─ reply card: [Watch Live Screen] [End Live] [Menu]
   ▼
Laptop Chrome capture window (vdo.ninja publisher, auto-started screen share)
   │  WebRTC (STUN/TURN as needed, P2P)
   ▼
Phone browser (vdo.ninja viewer) — opened by the "Watch Live Screen" URL button
```

Nothing in the video path touches Convex. The relay only delivers the Telegram card and the
command that triggers/ends the capture.

---

## 5. URLs and parameters

Host URL (laptop, printed at startup and used by the launcher):

```
https://vdo.ninja/?push=<STREAM_ID>&screenshare&sharp&autostart&easyexit
```

| Param | Meaning |
|---|---|
| `push=<id>` | publisher role for this stream id |
| `screenshare` | screen-share mode instead of camera |
| `sharp` | sharper screen encoding |
| `autostart` | connect and start publishing as soon as capture is ready |
| `easyexit` | the page's exit control does not ask for confirmation |

Viewer URL (sent as a Telegram URL button):

```
https://vdo.ninja/?view=<STREAM_ID>&autoview
```

The stream id is the access key: whoever knows it can watch. It must stay secret; a 24-char
alphanumeric random value gives ~143 bits.

---

## 6. Capture auto-launch (no picker)

Chrome cannot be told by a web page which window to share — `getDisplayMedia()` always shows the
picker unless the browser itself is started with an auto-select switch. Therefore the watcher
starts a **dedicated Chrome/Edge process**:

- executable discovery order: Google Chrome (Program Files, Program Files x86, LocalAppData),
  Microsoft Edge — Windows; `/Applications/...` on macOS; `/usr/bin/...` on Linux
- `--app=<hostUrl>`: chromeless app window, no address bar
- `--user-data-dir=<home>/capture-profile`: a fresh profile guarantees the flags are honoured even
  when Chrome is already running
- `--no-first-run --no-default-browser-check --autoplay-policy=no-user-gesture-required
  --auto-accept-camera-and-microphone-capture`
- exactly one auto-select switch:
  - window mode: `--auto-select-window-capture-source-by-title=<VDO_CAPTURE_WINDOW>`
  - screen mode: `--auto-select-desktop-capture-source=Entire screen`

The window-title switch matches a substring of the capture-source name. Default target:
`Visual Studio Code` (where OpenCode normally runs). Override examples:

```powershell
$env:VDO_CAPTURE_WINDOW='Windows PowerShell'   # capture the agent's terminal
$env:VDO_CAPTURE_SCREEN='1'                    # capture the entire primary screen
```

No Chrome or Edge found, or spawn failure → the reply says so and still shows the watch link, so
the owner can open the host URL manually.

### Debounce and reuse

- `captureRunning()` — if the tracked process is alive, `/live` reports "already open" and does not
  spawn a second window.
- A 10 s `lastLaunch` guard covers the gap before the process is visible.
- The child's `exit` event clears the tracked handle.

---

## 7. Start / end lifecycle

### Start

1. Admin sends `/live` (typed, "Open Live" menu button, or mini-app button).
2. Watcher resolves config, verifies admin, launches the capture window.
3. Chrome opens, auto-attaches to the target window, `autostart` publishes immediately.
4. Reply card: **Watch Live Screen**, **End Live**, **Menu**. The `capture` note confirms the
   window opened.
5. The phone taps the watch button; the VDO.Ninja viewer connects peer-to-peer.

### End — three equivalent paths

| Path | Mechanism |
|---|---|
| **"End Live" button** | sends `/live off` → watcher calls `stopHostCapture()` → `child.kill()` + `taskkill /T /F` on Windows → window closes → publisher disconnects → viewer shows the disconnected state |
| **Closing the capture window** | Chrome exits; the `exit` handler clears state; the peer connection drops |
| **Watcher exit / Ctrl+C / revocation** | the watcher `finally` calls `stopHostCapture()` unconditionally |

`/live off` (aliases `/live end`, `/live stop`) with nothing running answers "No live share is
running." and still offers **Watch Live Screen** / **Start again**.

The mini app's control grid contains **Open Live** and **End Live** buttons that send the same
commands through `web_app_data`.

---

## 8. Security model

| Control | Detail |
|---|---|
| Admin gate | if `ADMIN_USER_ID` is set, only that numeric Telegram id receives a link/launch; others get "restricted" with no buttons. If unset, only the paired device owner can reach the watcher at all |
| Secret id | random 24 chars, persisted in `<home>/live.json` with 0600-style home permissions |
| Persistence | explicit env values override and are written back, so a later bare `npx aethralive` keeps the same id and admin id |
| No relay involvement | the video never transits Convex; frame/episode state cannot leak through the bot |
| Revocation | `/revoke` stops the watcher via HTTP 401; the `finally` closes the capture window |
| Profile isolation | the capture profile carries no personal Chrome data (fresh `--user-data-dir`) |
| No install | vdo.ninja is HTML/JS only; no binary beyond the browser already present |

Residual risks: anyone with the viewer URL can watch (share it only with yourself), and the
publisher IP is visible to the viewer by WebRTC design.

---

## 9. Files

| File | Role |
|---|---|
| `src/live.ts` | config resolution + persistence, admin gate, capture target selection, browser discovery, argument builder, launcher/stopper, reply card text, startup line |
| `src/cli.ts` | imports the module; `/live` subcommand dispatch (`off`/`end`/`stop` vs start); `stopHostCapture()` in the watcher `finally`; startup print |
| `src/controls.ts` | "Open Live" in the `/menu` keyboard (sends `/live`) |
| `convex/miniapp.ts` | "Open Live" / "End Live" grid buttons |
| `convex/http.ts` | URL-button validation (https-only, ≤512 chars) used by the card |
| `convex/state.ts` | claimed commands return the device owner id for the admin check |
| `src/test/live.test.ts` | stream-id persistence, env precedence, target selection, argument builder, admin gate, card contents, stop no-op |
| `<home>/live.json` | persisted `{ streamId, adminUserId }` |
| `<home>/capture-profile/` | dedicated Chrome profile of the capture window |

---

## 10. Failure modes and troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Viewer spins forever | no publisher (window closed / never opened) | tap `/live` again; confirm a window titled "vdo.ninja is sharing a window" exists |
| Picker still appears | Chrome already running and the profile dir is shared, or the title matched nothing | confirm the launcher is used (dedicated profile); adjust `VDO_CAPTURE_WINDOW` to a substring of the real window title |
| "No Chrome or Edge installation was found" | neither browser in a standard path | install Chrome/Edge or open the host URL manually |
| Window opens on the wrong screen | screen mode with multiple monitors | use window mode, or move Chrome to the intended display before `/live` |
| Stream ends when Chrome is closed | expected | start again with `/live` |
| Black frames | target window minimized (some windows stop compositing) | keep it restored/visible |
| Viewer cannot connect on mobile data | symmetric NAT | VDO.Ninja TURN fallback applies; retry; Wi-Fi usually direct |

---

## 11. Configuration

| Variable | Default | Meaning |
|---|---|---|
| `VDO_STREAM_ID` | generated + persisted | stream id (16–64 of `[A-Za-z0-9_-]`) |
| `ADMIN_USER_ID` | unset = paired owner only | numeric Telegram id allowed to use `/live` |
| `VDO_CAPTURE_WINDOW` | `Visual Studio Code` | capture-source window title substring |
| `VDO_CAPTURE_SCREEN` | unset | `1/true/yes/on/screen/entire` → whole primary screen |

Startup prints the host URL and the stream id, plus a hint that `/live` opens the capture window.

---

## 12. Tests

`src/test/live.test.ts` covers:

- generated id shape, persistence across restarts, URL shapes (`push`, `screenshare`, `sharp`,
  `easyexit`, `view`)
- explicit `VDO_STREAM_ID` precedence and verbatim use
- target defaults/overrides, exactly one auto-select switch per mode
- admin gate (allowed, other user, missing user id), persistence of the admin id
- reply card buttons (`Watch Live Screen` URL, `End Live` → `/live off`), launch notes, failure note
- `stopHostCapture()` no-op when idle

Outstanding manual checks: real Chrome window capture on the owner machine, end-button teardown,
mobile viewer over cellular, and behaviour after revocation.

---

## 13. Known limitations

- Requires a Chromium browser (Chrome/Edge) installed and a desktop session; headless/servers are
  out of scope.
- The auto-select switches are Chrome testing-oriented; a future Chrome change could restore the
  picker (the manual host URL stays as fallback).
- One stream id per installation; one capture window at a time.
- The capture window is a normal browser window and can be closed by the user at any time.
- WebRTC needs UDP; restrictive networks rely on TURN with added latency.
- `/live` triggers a process spawn on the laptop, so a very fast double tap relies on the 10 s
  guard plus the running-process check.

---

## 14. Release checklist

1. `npm.cmd run build` and `npm.cmd test` (60 Node tests green).
2. `npm.cmd run test:convex` (22 Convex tests green).
3. Manual: `/live` opens the VS Code capture window without a picker; phone plays it; `End Live`
   closes the window and the viewer drops; watcher Ctrl+C closes the window.
4. Convex deploy → `git push` → version bump → `npm publish` (see `convex.md`, `github.md`, `np.md`). Completed for `0.4.0` on 2026-12-13.
