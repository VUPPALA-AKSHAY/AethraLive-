# GitHub guide

## Repository

- Owner: `VUPPALA-AKSHAY`
- Repository: `AethraLive-`
- Visibility: Private
- Remote: `https://github.com/VUPPALA-AKSHAY/AethraLive-.git`
- Default branch: `main`

The repository was initialized locally and pushed using a temporary isolated GitHub CLI profile. Existing GitHub profiles were not removed or changed.

## Normal change workflow

```powershell
git status
git pull --ff-only origin main
# edit files
npm.cmd test
git diff
git add <specific-files>
git commit -m "Describe the change"
git push origin main
```

Never force-push `main` unless the owner explicitly requests it. Never commit `.env`, package tarballs, databases, logs, or tokens.

## Authentication

Use GitHub browser authentication rather than pasting a token into chat. GitHub CLI supports browser login:

```powershell
gh auth login --hostname github.com --git-protocol https --web
gh auth status --hostname github.com
```

For this project, an isolated temporary `GH_CONFIG_DIR`/`GIT_CONFIG_GLOBAL` was used so the push did not alter the user's saved profiles. Do not remove accounts merely to fix a repository-authentication issue.

## Private-repository checks

```powershell
gh repo view VUPPALA-AKSHAY/AethraLive- --json nameWithOwner,isPrivate,url
git status --short
git log -3 --oneline
```

The expected result is a private repository owned by `VUPPALA-AKSHAY`.

## GitHub and npm are separate

Pushing to this private GitHub repository does not publish the npm package. For npm releases, follow `np.md`, run `npm pack --dry-run`, and then publish with the npm account `vuppalaakshay`.

## Pull-request workflow (recommended for larger changes)

```powershell
git switch -c feature/short-description
npm.cmd test
git add <files>
git commit -m "Describe the change"
git push -u origin feature/short-description
```

Open a pull request on GitHub, review the diff and checks, then merge into `main`. Publish to npm only after the merged commit has passed the package-content review.

## Account selection and troubleshooting

The normal credential helper previously supplied `shuroq064-a`, which did not have access to this private repository. A successful push used a browser-authorized `VUPPALA-AKSHAY` session in an isolated temporary GitHub CLI configuration. A 404 for a private repository can therefore mean missing access, not that the repository is absent. Check the authenticated account and `gh repo view` before changing repository settings. Temporary profiles can expire or be removed; reauthorize when needed. Avoid logging tokens or putting credentials in remote URLs.

Before adding files, use `git status --short`, `git diff` and `git diff --cached`. Use `git check-ignore -v .env` to confirm that `.env` is ignored. `.gitignore` does not protect secrets already tracked or embedded in source; inspect staged contents as well. If a secret is exposed, rotate it at the provider; deleting the file in a later commit does not erase earlier copies.

After pushing, compare `git rev-parse HEAD` with the authenticated remote's `refs/heads/main`. If the remote has new commits, fetch and reconcile without a force push. Keep the repository private: a public npm package remains public independently of GitHub visibility.
