# AethraLive: Convex and two-way Telegram work

- [x] Authorize Convex and create an isolated development project under `vuppala-akshay`.
- [x] Provision production deployment and verify its HTTPS health endpoint.
- [x] Configure the approved existing bot token, migrate device credentials, activate the Convex webhook, and restart the existing OpenCode watcher.
- [ ] Complete and test Convex pairing, authentication, device isolation, webhook handling, streaming delivery, retry behavior and lifecycle cancellation.
- [x] Implement Telegram task routing to a specific active paired device and selected session; automated isolation tests pass.
- [x] Add prompting as an adapter capability and implement the existing OpenCode session API call; unit and mock CLI integration tests pass.
- [x] Push the tested implementation to the private `feature/convex-two-way` branch, then fast-forward and push `main` at the owner's explicit request.
- [ ] Test concurrent users/devices, stale or revoked devices, duplicate updates, prompt delivery, delivery interruptions, security and recovery.
- [ ] Validate end-to-end using a Telegram bot, and plan a reversible cutover for the shared bot.
- [x] Deploy Convex and verify the stable HTTPS URL, production secrets and Telegram webhook configuration. Application flow verification is tracked separately above.
- [x] Update project documentation, package onboarding, and the detailed root-level technology/connectivity guide `techloies.md`. Live-test status remains explicit.
- [x] Run the automated test suites and check package contents and secrets: 31 Node tests, 12 Convex tests, zero runtime dependency advisories, and no secrets/local state in the 39-file package preview.
- [x] Commit and push checked changes to the private GitHub repository's `main` branch.
- [x] Publish `aethralive@0.3.0` and verify registry version and `latest` tag as `0.3.0` after release checks.

## Current status

The owner approved continued use of the current `.env` bot token. Its deployment to Convex is complete, and that preference is recorded in `context.md`. A synthetic production prompt test was rejected by automatic approval review because the exact prompt and side effects needed explicit approval. The owner can either send the requested test task in Telegram or approve the exact prompt. No alternate production prompt was submitted after that rejection. The checked `0.3.0` changes have been merged and pushed to `main`. npm publication completed successfully, and registry version and `latest` were verified as `0.3.0`.

Convex project `vuppala-akshay/aethralive` has development and production deployments. Production HTTP origin is `https://standing-armadillo-358.convex.site`. The owner explicitly approved the existing `.env` token; production secrets and webhook are configured. Two local device records were imported, and the active OpenCode watcher now uses Convex. Telegram reported no webhook errors after activation. Real incoming Telegram task verification is pending. Task claims favor avoiding duplicate execution: if the watcher crashes after claiming a task and before submitting it, the user may need to resend it. A generation change cannot guarantee cancellation of a Telegram request already in flight on a separate Convex action. Automated tests and the package/runtime audit are recorded as each release check completes.
