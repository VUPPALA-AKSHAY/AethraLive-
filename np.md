# npm release guide

## Package identity

- Package: `aethralive`
- Current published version: `0.2.0`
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

Update the version without manually editing unrelated fields:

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

## User installation

```powershell
npm.cmd install --global aethralive
aethralive connect --relay https://relay.example.com
```

Users do not need the Telegram bot token. They only need the published CLI and the relay URL.

## Release safety

Never publish from a directory containing `.env` if package inclusion rules have not been reviewed. Publishing is public distribution even when the GitHub repository is private. The package should contain only the runtime files, README, package metadata, and placeholder `.env.example`.
