# AethraDocs — maintenance guide

This folder is the **AethraLive documentation website**. It is a Next.js static
export deployed on **Vercel**. This file is the single place that explains how
to change the site, push it, and redeploy it — read it before touching anything.

> A copy of this guide also lives in the docs site repo at
> `C:\Users\Akshay\Desktop\AethraLiveDOCS\AethraDocs.md`
> (https://github.com/VUPPALA-AKSHAY/AethraLiveDOCS-). Keep both in sync.

## Identity

| Item | Value |
| --- | --- |
| Live site | https://aethralive.vercel.app |
| Git repo (push here) | https://github.com/VUPPALA-AKSHAY/AethraLiveDOCS- |
| Vercel project | `aethralive` (`prj_hEzvfBeVP2Ux9sSMFhvxQ6S0sJ9A`) |
| Vercel team | `vuppala-akshays-projects` (`team_tGHCjE3WvdxIaZuX6CoGGDLA`) |
| Local branch | `aethra-main` |
| Remote branch | `main` (same commits — local branch was renamed) |
| Framework | Next.js 15 static export, pnpm workspace |

## What lives where

- `package/example/` — the docs site app (workspace name `feedback-tool-example`).
  - `src/app/<route>/page.tsx` — one file per docs page:
    `/` `install` `features` `architecture` `agents` `commands` `ghost` `security` `faq`
  - `src/app/docs-navigation.ts` — sidebar/top navigation entries (add new pages here)
  - `src/app/docs.scss`, `globals.scss` — styling; light/dark theme with a floating toggle
- `package/` — the `agentation` npm package (boilerplate toolbar library; the docs site
  renders its feedback widget). Changes here affect the package, not just the docs.
- `mcp/` — `agentation-mcp` MCP server (boilerplate).
- `skills/` — agent skills (boilerplate).
- `vercel.json` — Vercel build config: builds the example app, publishes
  `package/example/out`.
- `.vercel/project.json` — Vercel project link (gitignored).
- `.env.local` — **Vercel credentials (secret, gitignored). See below.**

## Editing the docs

```bash
pnpm install                                # once, or after dependency changes
pnpm --filter feedback-tool-example dev    # local site at http://localhost:3000
```

Edit the page file for the route you are changing
(`package/example/src/app/<route>/page.tsx`). Add a new route by creating a new
folder with a `page.tsx` and listing it in `docs-navigation.ts`.

## Building

```bash
pnpm --filter feedback-tool-example build   # static export -> package/example/out
```

## Deploying to Vercel (production)

The site deploys with the Vercel CLI:

```bash
vercel --prod
```

- Vercel credentials come from `.env.local` (`VERCEL_OIDC_TOKEN`) and the project
  link in `.vercel/project.json`; the CLI picks both up automatically.
- The OIDC token is **short-lived**. If `vercel --prod` fails with an auth error,
  run `vercel login` in a normal terminal (browser approval) and
  `vercel link` to refresh the project link, then retry.
- **Never print, commit, or paste the token.** `.gitignore` already excludes
  `.env*` and `.vercel`; keep it that way.

## Pushing changes to GitHub

```bash
git status
git add <specific files>
git commit -m "Describe the docs change"
git push origin aethra-main:main
```

- The remote branch is `main`; the local branch is `aethra-main`, so push with
  `aethra-main:main` (or rename the local branch to `main` to push normally).
- If pushes fail with "Repository not found", the default GitHub account lacks
  access — use the isolated CLI profile, same as the main AethraLive repo:

  ```powershell
  $env:GH_CONFIG_DIR='C:\Users\Akshay\AppData\Local\Temp\aethralive-gh-auth'
  gh auth setup-git
  git push origin aethra-main:main
  ```

- Never commit `.env*`, `.vercel`, `node_modules`, or build output (`out/`, `.next/`).

## Updating the docs — checklist

Whenever the user asks to change anything in this folder (content, pages,
styling, links), follow this order so the live site actually updates:

1. Edit the files under `package/example/src/app/` (and `docs-navigation.ts` if
   a page was added or renamed).
2. Run `pnpm --filter feedback-tool-example build` and fix any errors.
3. Commit and push (`git push origin aethra-main:main`).
4. Deploy: `vercel --prod` (uses the credentials above).
5. Verify https://aethralive.vercel.app shows the change (hard-refresh; Vercel
   may cache the old page for a few seconds).

If the user changes something in the **main** AethraLive repo (features, Ghost
Mode, commands) and asks to sync the docs, update the matching page here
(`commands`, `ghost`, `features`, `architecture`, `install`, `security`, `faq`)
and repeat steps 2–5.

## Secret safety

- `.env.local` (Vercel OIDC token) and `.vercel/` are gitignored — never force-add.
- The token expires; refresh with `vercel login` when deployments fail.
- The repo is private; keep the live URL and repo URL out of public commits if
  the user asks for a public mirror.
