# AethraLive: Convex and two-way Telegram work

- [x] Authorize Convex and create an isolated development project under `vuppala-akshay`.
- [x] Provision production deployment and verify its HTTPS health endpoint. Telegram is not configured or switched yet.
- [ ] Complete and test Convex pairing, authentication, device isolation, webhook handling, streaming delivery, retry behavior and lifecycle cancellation.
- [x] Implement Telegram task routing to a specific active paired device and selected session; automated isolation tests pass.
- [x] Add prompting as an adapter capability and implement the existing OpenCode session API call; unit and mock CLI integration tests pass.
- [x] Push the tested in-progress implementation to the private `feature/convex-two-way` branch; `main` and npm release remain pending live verification.
- [ ] Test concurrent users/devices, stale or revoked devices, duplicate updates, prompt delivery, delivery interruptions, security and recovery.
- [ ] Validate end-to-end using a Telegram bot, and plan a reversible cutover for the shared bot.
- [ ] Deploy and verify the Convex production relay and stable HTTPS URL.
- [ ] Update the project documentation and package onboarding for the verified behavior.
- [ ] Run the full test suite, review the changes and check package contents and secrets.
- [ ] Commit and push verified changes to the private GitHub repository.
- [ ] Publish and verify a new npm version after release checks.

## Current status

Convex project `vuppala-akshay/aethralive` has development and production deployments. Production HTTP origin is `https://standing-armadillo-358.convex.site`; `/health` works, but Telegram is not configured there. Pairing, device isolation and message flows have automated tests; real Telegram/OpenCode end-to-end testing and cutover remain outstanding. The previously exposed Telegram bot token requires rotation before public activation. Task claims currently favor avoiding duplicate execution: if the watcher crashes after claiming a task and before submitting it, the user may need to resend it. A generation change cannot guarantee cancellation of a Telegram request already in flight on a separate Convex action. On 2026-11-15, 31 Node tests and 11 Convex tests passed, and the production runtime dependency audit reported zero vulnerabilities.
