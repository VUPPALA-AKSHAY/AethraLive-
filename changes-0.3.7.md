# AethraLive 0.3.7 — Change record

This file records the implementation changes prepared in the current work. Version `0.3.7` is set in `package.json`; this version has **not** been published. The Convex changes have **not** been deployed, and these changes have **not** been pushed to GitHub.

## Telegram controls

- Arranged model selection buttons in two columns, with a one-column option in `/settings`.
- Added `/skills` to list skills from the active OpenCode project and load a selected skill into the active session. Skill IDs are checked against the current project before loading.
- Added `/mcps` to show the configured MCP servers and their connection states, with connect/disconnect actions validated against the current server list. Authorization that requires an interactive OpenCode login must still be completed there.
- Added `/plugins` as a read-only list of installed OpenCode plugins; installation and authorization stay in OpenCode.
- Expanded `/commands` to include AethraLive controls and registered project commands, including when no custom project commands exist. The button grid has two columns.
- Added Telegram command-menu entries for skills, MCP servers, plugins, settings, and previously implemented controls.
- Added per-process random prefixes to callback IDs so buttons from a prior watcher process expire after restart instead of accidentally invoking a new action.
- Added plain/formatted-card and one/two model-column preferences, stored locally in `display.json`.
- Removed emoji decoration from control replies and buttons at the watcher/relay send boundary.

## Session activity and task flow

- Added OpenCode question-event rendering as readable questions and answer choices, with an **Answer questions** button that opens `/questions`.
- Added a heartbeat-driven Telegram typing indicator while the selected OpenCode session is working. It is tied to the active session and clears on session switch.
- Suppressed empty success acknowledgements, including routine “Task queued/submitted” messages, so successful task replies do not create extra clutter. Error replies remain visible.
- Existing live streaming, session switching, formatted agent activity, output attachments, status widget, and pairing flow were retained.

## Verification performed

- `npm test`: build passed; 44 tests passed.
- `npm run test:convex`: 17 tests passed.
- Live read-only smoke check used the saved pairing and OpenCode session to render `/menu`, `/models`, `/skills`, `/mcps`, `/plugins`, `/commands`, and `/questions` in Telegram. Telegram accepted the formatted messages and buttons, including the two-column model keyboard. Telegram accepted a typing action. The smoke check left one final diagnostic message with an **Open controls** button in the paired chat.
- The saved pairing endpoint returned HTTP 200; OpenCode was discovered and the saved session existed and was idle.
- The smoke check did not load a real skill, connect/disconnect an MCP server, or send a coding task, so those side-effect flows were not exercised against the live project.

## Release status

- Current published npm version checked: `0.3.6`.
- Local package version prepared: `0.3.7`.
- `git push` was attempted but GitHub authentication was unavailable (`SEC_E_NO_CREDENTIALS`).
- Convex deployment was blocked by the automatic approval usage limit; production still needs deployment before the relay-side typing, acknowledgement, and question-button changes take effect.
- No OpenCode harness or configuration was changed.
