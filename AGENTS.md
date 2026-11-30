# wowget

A CLI that installs, lists and updates World of Warcraft addons from a declarative manifest.
The client is PowerShell 7, shipped with its own private runtime; release resolution, search
and the registry run in the wowget service, a Cloudflare Worker in the same repository.

This file is the instructions for every coding agent working here. `CLAUDE.md` imports it and
adds only Claude Code specifics.

## Read when the task calls for it

Don't load these into every prompt; read the one for the area you change.

- `README.md`: what users see: commands, manifest format, install.
- `docs/PLAN.md`: the roadmap, the product decisions and the reasons behind them.
- `docs/SPEC-POWERSHELL.md` (the client) and `docs/SPEC-SERVICE.md` (the service). Where they
  disagree with the older specs (MVP, targets and Windows, search, registry suggestions, TUI),
  which describe the Bun client, they win. A change follows the spec of the area it touches.
  A change in behaviour updates that spec in the same pull request.

## Commands

```
client (PowerShell 7.6; Pester 5.9.1 and PSScriptAnalyzer 1.25.0 on $env:PSModulePath):
pwsh client/tests/run.ps1          Pester tests
pwsh client/tests/run.ps1 -Lint    PSScriptAnalyzer
pwsh client/tests/smoke-install.ps1 -RuntimeArchive <archive>   installer smoke test
pwsh client/wowget.ps1 <command>   run the client from the checkout

cd service, then (Vite+; `pnpm exec vp` without the global `vp`):
vp install               service dependencies; run it first in every new checkout or worktree
vp run check             format check, lint and type check over the service, tests and scripts
vp run test              Vitest in the Workers runtime, with local D1
vp run build             cf build: the Worker into .cloudflare/output/
vp run deploy            cf deploy: build and upload (needs Cloudflare credentials)
vp run deploy:check      build, then a cf deploy dry run that checks the bindings (what CI runs)
vp run deploy:prebuilt   cf deploy of that build (what CI runs on main, with Cloudflare credentials)
vp run dev               cf dev: the Worker in workerd through the Cloudflare Vite plugin
vp check --fix           format and apply lint fixes
vp run migrate:local     apply migrations/ to the local D1 database (migrate:remote: Cloudflare's)
vp run catalogue:import --local   load the WoWInterface catalogue into the local D1
node scripts/check-registry.ts    check registry/addons.toml against the live sources

repository scripts, from the root (plain Node 26, no dependencies):
node --test "scripts/*.test.ts"   their tests
node scripts/pr-reviews.ts        Codex review status and unresolved review threads (see Pull requests)
```

Use `vp run <task>`, not the bare built-ins (`vp check`, `vp test`): the tasks in
`service/vite.config.ts` generate `src/generated/registry.ts` first.

PowerShell 7.6 for `client/`; Windows PowerShell 5.1 only runs `client/install.ps1`. Node, pnpm
and Vite+ for `service/`, plain Node for `scripts/`. No Bun, npm, npx or yarn. CI pins
PowerShell in `client/runtime.json`, Node 26 and the pnpm version in `service/package.json`;
use the same versions.

CI: `client-ci.yml` runs Pester, PSScriptAnalyzer and the installer smoke test on Linux,
Windows and macOS when `client/` changes. `service-ci.yml` runs the service's check, tests and
deploy dry run when `service/` or the registry changes, and on `main` applies the D1 migrations
and deploys to wowget.axelekwall.se. `scripts-ci.yml` tests `scripts/`.
`registry.yml` checks registry changes and updates the registry daily, `registry-suggest.yml`
turns suggestion issues into pull requests, and `pr-title.yml` lints every PR title.
`release.yml` builds the release with `client/build-release.ps1`, installs it with the built
installers on all three platforms, then publishes it; on a pull request that changes the release
it signs with a throwaway key and publishes nothing.

## Layout

```
client/        the PowerShell client (docs/SPEC-POWERSHELL.md, "Code layout"): the Wowget
               module, wowget.ps1, Pester tests, installers and uninstallers, launchers and
               build-release.ps1
service/       the Cloudflare Worker (Hono, D1, cf CLI) of docs/SPEC-SERVICE.md; its own pnpm
               and Vite+ project with src/, test/ (Vitest), migrations/ and scripts/
registry/      addons.toml, the curated registry the service serves and search reads
scripts/       release versioning, PR title lint and review status, on plain Node
install.sh, install.ps1   forward older install instructions to the release installers
```

## Rules

- Tests never touch the real manifest, markers, cache or AddOns folders: client tests pass
  paths and environment explicitly and replace `Http.ps1` with a fake. Tests never hit the
  network; service tests use a fake fetch.
- Windows is the main platform. Build paths with `[System.IO.Path]`, expect files to be locked
  while the game runs, and mark POSIX-only Pester tests to skip on Windows.
- The manifest, marker, registry and API formats are read by clients already installed on
  users' machines. Keep changes backwards compatible, or stop and ask.
- The client ships as scripts on a runtime Microsoft signs; it never adds a binary the project
  builds. The service runs in the Workers runtime: no native dependencies there.
- Comments only for non-obvious logic, self-contained: no issue numbers, plan references or
  mentions of the work session.
- Only change tests for code the branch changes.

## Commits, releases and pull requests

- Conventional Commits. Pull requests are squash-merged, so the PR title (or the single
  commit's header) becomes the commit on `main`. `release-on-merge.yml` releases on every
  push to `main` that contains `feat`, `fix` or `perf` (`!` or `BREAKING CHANGE` for a
  major). Choose the type for what users get: `docs`, `ci`, `build`, `chore`, `refactor` and
  `test` ship nothing.
- One logical change per pull request, on a branch cut from an up-to-date `origin/main`.
- Description: short bullets of what changed and why, then `Decisions:` with the
  implementation decisions a reviewer could question. No test plan section.
- **This repository is public.** Commits, PR descriptions and comments are public: no local
  paths, no names of private repositories or machines, no secrets, no personal data.

## Worktrees

- The main checkout stays on `main`. Work happens in one worktree per branch, inside the
  repository under `.claude/worktrees/<name>` (ignored by git), or wherever your agent creates
  its own worktrees. Never in temporary or scratch directories, which get cleaned up from under
  you.
- Run `vp install` in `service/` in a new worktree before working on the service. Without its
  own `node_modules`, a worktree inside the repository resolves packages from the main
  checkout's, which differ whenever the branch changes dependencies.
- Worktrees run tests in parallel safely: tests use their own temp directories.
- Remove the worktree once its pull request is merged (`git worktree remove <path>`).

## Working agreement

**Allowed without asking:** create branches, commit, push branches you created (rebase and
`--force-with-lease` on them are fine), open and update pull requests, reply to and resolve
review threads on pull requests you opened, request a Codex review, and make implementation
decisions inside the spec. List those decisions in the PR description.

**Stop and ask, without proceeding, for:**

- contradicting a spec or `docs/PLAN.md`, or an incompatible change to the manifest, state or
  registry formats;
- a new dependency, and any native one;
- anything outside this repository;
- repository settings, secrets and Actions permissions on GitHub;
- irreversible actions: merging a pull request (never run `gh pr merge`), pushing to `main`,
  force-pushing a branch you did not create, deleting branches or tags, creating tags or
  releases by hand.

## Pull requests and the Codex review

Codex reviews every pull request automatically. The loop for each one:

1. Implement, with tests for the obvious cases.
2. The checks for what the change touches pass: the client's Pester tests and lint, the
   service's `vp run check` and `vp run test`, the scripts' tests.
3. Review your own diff against the spec and the rules above. For a large change, also hand
   the diff, the spec section and these rules to a reviewer with a fresh context (a subagent or
   a new session that only reads), without your own conclusions, and handle its findings.
4. Commit, push, and open the pull request **ready for review**, not as a draft: Codex starts
   when a PR is opened or marked ready, not on later pushes.
5. Handle the Codex review with the `pr-feedback` skill (`.agents/skills/pr-feedback/SKILL.md`):
   wait for it with `node scripts/pr-reviews.ts wait <pr>`, verify each finding against the code,
   fix the valid ones in this PR, answer the rest with a reason, resolve the threads, then
   comment `@codex review` once to have the fixes reviewed. Handle what that second review
   finds the same way, then report; never request a third review.
6. CI is green (`gh pr checks <pr> --watch`).
7. Report: what changed, the check output, the decisions, and every review finding with how it
   was handled.

## Completion

A change is done when its checks pass and you have seen the output, not when it looks right.
Report the summary lines, not a statement that they passed. Expected skips are the POSIX-only
client tests on Windows; any other skip is a finding. A pull request is done when CI is green and the Codex review is handled. Say when a
check failed, was skipped or was not run.
