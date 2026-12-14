# wowget

A CLI that installs, lists and updates World of Warcraft addons from a declarative manifest.
The client is PowerShell 7, shipped with its own private runtime; release resolution, search
and the registry run in the wowget service, a Cloudflare Worker in the same repository.

This file is the instructions for every coding agent working here. `CLAUDE.md` imports it and
adds only Claude Code specifics. The service is an app-kit app in `service/`: its command block
is in `service/AGENTS.md`, and the shared workflow at the end of this file comes from app-kit.

## Read when the task calls for it

Don't load these into every prompt; read the one for the area you change.

- `README.md`: what users see: commands, manifest format, install.
- `docs/PLAN.md`: the roadmap, the product decisions and the reasons behind them.
- `docs/SPEC-POWERSHELL.md` (the client) and `docs/SPEC-SERVICE.md` (the service). They build
  on older specs written for the Bun client and trimmed to the rules that still apply
  (`SPEC-MVP.md`, `SPEC-TARGETS-WINDOWS.md`, `SPEC-SEARCH.md`, `SPEC-REGISTRY-SUGGEST.md`);
  where they disagree, the two new specs win. A change follows the spec of the area it
  touches. A change in behaviour updates that spec in the same pull request.

## This repository is public

Commits, PR descriptions and comments are public: no local paths, no names of private
repositories or machines, no secrets, no personal data.

## Commands

```
client (PowerShell 7.6; Pester 5.9.1 and PSScriptAnalyzer 1.25.0 on $env:PSModulePath):
pwsh client/tests/run.ps1          Pester tests
pwsh client/tests/run.ps1 -Lint    PSScriptAnalyzer
pwsh client/tests/smoke-install.ps1 -RuntimeArchive <archive>   installer smoke test
pwsh client/wowget.ps1 <command>   run the client from the checkout

service: the command block in service/AGENTS.md (`vp run …` in service/)

repository scripts, from the root (plain Node 26, no dependencies):
node --test "scripts/*.test.ts"   their tests
node scripts/codex-review.ts      Codex's review state and unresolved threads (see Pull requests)
node scripts/pr-reviews.ts        unresolved review threads, and replies (app-kit's)
```

PowerShell 7.6 for `client/`; Windows PowerShell 5.1 only runs `client/install.ps1`. Node, pnpm
and Vite+ for `service/`, plain Node for `scripts/`. No Bun, npm, npx or yarn. CI pins
PowerShell in `client/runtime.json`, and Node and pnpm in `service/.node-version` and
`service/package.json`; use the same versions.

CI: `client-ci.yml` runs Pester, PSScriptAnalyzer and the installer smoke test on Linux and
Windows when `client/` changes. CI runs nothing on macOS by default, since macOS runners often
never start and a job waiting for one blocks the pull request: the `macos` job in `client-ci.yml`
runs those checks and the release's install check on macOS only when started by hand
(`gh workflow run client-ci.yml --ref <branch or tag>`, or the Actions tab). `wowget.yml`, written by `app-kit sync`, calls
app-kit's reusable `worker.yml` for `service/`: `verify:full` and the deploy dry run when
`service/` or app-kit's managed files change, and on `main` the D1 migrations, the foreign-key
check (`migrate:check`) and the deploy to wowget.aews.dev. `scripts-ci.yml` tests `scripts/`.
`pr-title.yml` lints every PR title. The addon registry lives in the service's D1 database;
suggestion issues are added there by hand until the suggestion queue exists.
`release.yml` builds the release with `client/build-release.ps1`, installs it with the built
installers on Linux and Windows, then publishes it; on a pull request that changes the release
it signs with a throwaway key and publishes nothing. The macOS release is not installed by CI
before it is published. To check a commit on macOS, run the `macos` job on it: it builds that
commit with a throwaway key and the test registry, not the published files, and only refs that
contain this job can start it.

## Layout

```
client/        the PowerShell client (docs/SPEC-POWERSHELL.md, "Code layout"): the Wowget
               module, wowget.ps1, Pester tests, installers and uninstallers, launchers and
               build-release.ps1
service/       the Cloudflare Worker (Hono, D1, cf CLI) of docs/SPEC-SERVICE.md; an app-kit app
               with its own pnpm and Vite+ project, src/, test/ (Vitest in workerd), tests/
               (app-kit's managed tests), migrations/ and scripts/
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

## Commits and releases

- Conventional Commits. Pull requests are squash-merged, so the PR title (or the single
  commit's header) becomes the commit on `main`. `release-on-merge.yml` releases on every
  push to `main` that contains `feat`, `fix` or `perf` (`!` or `BREAKING CHANGE` for a
  major). Choose the type for what users get: `docs`, `ci`, `build`, `chore`, `refactor` and
  `test` ship nothing.
- A branch is cut from an up-to-date `origin/main`, or from the branch below it in a stack.

## Where wowget differs from the shared workflow

These take precedence over the shared workflow below where the two disagree.

- **Also allowed without asking:** resolving review threads on pull requests you opened, and
  requesting a Codex review (`@codex review`), within the limits of the loop below.
- **Stop and ask, without proceeding, also for:** contradicting a spec or `docs/PLAN.md`; an
  incompatible change to the manifest, state, registry or API formats; any new dependency,
  native or not; and creating tags or releases by hand (`release-on-merge.yml` releases).
- **No decision log and no plan progress log.** Decisions a reviewer could question go in the
  pull request description under `Decisions:`. There is no `docs/decisions.md`, no
  `docs/plans/` and no `Active:` line: the open pull requests and the issues are the state.
- **Pull request descriptions:** short bullets of what changed and why, then `Decisions:`. The
  plan section is the issue the pull request belongs to.
- **Codex reviews every pull request** (below), on top of your own pass and the fresh-context
  review.
- **Checks:** the shared workflow's gate is the service's. A change to `client/` runs the
  client's Pester tests and lint, and a change to `scripts/` their tests. Expected skips are
  the POSIX-only client tests on Windows and the two `mise.toml` tests in
  `service/tests/toolchain.test.ts`, since wowget has no `mise.toml`; any other skip is a
  finding. A pull request is done when CI is green and its Codex review is handled.
- **The stack summary** is the report of step 7 below, posted on the stack's top pull request.
- **Worktrees:** the main checkout stays on `main`. Remove a worktree once its pull requests are merged
  (`git worktree remove <path>`). Never work in temporary or scratch directories, which get
  cleaned up from under you.

## Pull requests and the Codex review

Codex reviews every pull request automatically. The loop for each one:

1. Implement, with tests for the obvious cases.
2. The checks for what the change touches pass: the client's Pester tests and lint, the
   service's `vp run verify:full`, the scripts' tests.
3. Your own review and the fresh-context review, as the shared workflow describes.
4. Commit, push, and open the pull request **ready for review**, not as a draft: Codex starts
   when a PR is opened or marked ready, not on later pushes.
5. Handle the Codex review with the `pr-feedback` skill (`.agents/skills/pr-feedback/SKILL.md`):
   wait for it with `node scripts/codex-review.ts wait <pr>`, verify each finding against the
   code, fix the valid ones in this PR, answer the rest with a reason, resolve the threads, then
   comment `@codex review` once to have the fixes reviewed. Handle what that second review
   finds the same way, then report; never request a third review.
6. CI is green (`gh pr checks <pr> --watch`).
7. Report: what changed, the check output, the decisions, and every review finding with how it
   was handled.

<!--
  template:agent-workflow begin
  Everything from here to "template:agent-workflow end" is written by `app-kit sync` from the
  @axelekwall/app-kit package, and a test fails when it drifts. Change it in the app-kit
  repository. App-specific rules go in the sections above.
-->

## The shared workflow

This block and the one in `CLAUDE.md` come from `@axelekwall/app-kit`
(`github.com/axelekwall/app-kit`), a dev dependency pinned to a release, with its managed files. At
the repository root: `.githooks/pre-push`, `scripts/pr-reviews.ts`, `.claude/settings.json`, and
a workflow for each app whose `app-kit.json` has `ci` values (`.github/workflows/ci.yml` for an
app at the root, `<app>.yml` for one in a directory). In each app's directory, the one holding its
`app-kit.json`: `tests/agents-commands.test.ts`, `tests/toolchain.test.ts` and
`tests/app-kit.test.ts`. `vp run kit:sync` writes them for every app in the repository, and
`tests/app-kit.test.ts` fails when one drifts: change them in app-kit, never here. `app-kit.json`
holds each app's own values: the permission entries it adds to the shared list, and the inputs
of the reusable CI workflow. An app in a directory keeps its command block in an `AGENTS.md`
there, with a `CLAUDE.md` beside it holding `@AGENTS.md`. To upgrade, bump the tag in every app,
run `pnpm install` in each and `vp run kit:sync` in any one, and follow the release's upgrade
notes in app-kit's `CHANGELOG.md`. In the app-kit repository
itself these are its own files, and `kit:sync` rewrites them from those.

## Working agreement

Agreed with the owner. It applies to every agent working here.

**Allowed without asking:** create branches, commit, push feature branches you created
(rebase and `--force-with-lease` on them is fine), open and update stacked pull requests, post
and reply to comments on pull requests you created, add non-native npm dependencies, make
implementation decisions.

**Log decisions.** An implementation decision a later reader could question goes into the
decision log, in its format, and is listed in the stack summary. The log is
`docs/decisions.md`, with a new entry under the next free D-number and status
`accepted-by-default`, unless the sections above name another log, numbering or format.

**Stop and report back, without proceeding, for:**

- a major decision: contradicting the spec or the decision log; changing anything expensive to
  migrate (record shapes, identifiers, data formats, the auth model); a heavy or unusual
  dependency; anything security-relevant beyond what the app template specifies;
- anything outside this repository (other repositories, dotfiles, global configuration).
  Reading is fine;
- external settings: repository settings on the forge, branch protection, secrets, Actions
  permissions, password managers, network and DNS providers;
- irreversible actions: merging any pull request, pushing to `main`, force-pushing branches you
  did not create, deleting branches or tags, publishing anything. **Never run `gh pr merge`.**
  The owner merges stacks.

**Signing.** Commits are signed. If signing fails, try once more, then commit with
`git -c commit.gpgsign=false commit …` and keep going. Record which commits are unsigned in the
stack summary.

**Messages.** Conventional commits, ending with a `Co-Authored-By:` line for the agent. Pull
request descriptions: short bullets of what changed and why, including the plan section the
change implements and, for a change with a UI, one bullet on what the browser check covered;
then "Decisions" if any. No test plan section, and no references to local, untracked files.

**No agent-specific guard.** These rules bind every agent (Claude Code, Codex, agy) as written.
Where the forge allows it, the owner protects `main`: a change needs a pull request with passing
CI, and force pushes and deletion are refused. Where it does not, the rule rests on this
agreement, and the pre-push hook only catches mistakes. Per-tool permission lists, such as
`.claude/settings.json`, spare prompts for routine commands and refuse a few irreversible forms
of them; they match command text, so they catch slips rather than enforce the agreement, and
changing them is a configuration change that needs the owner's approval.

## Stacks and handover

Work arrives as stacks of pull requests: each targets the branch of the one below it, the
first targets `main`. One logical change per pull request.

**One worktree per stack**, created from an up-to-date `origin/main` for a new stack, or from
its top branch when resuming one. Run `vp run setup`, then `vp run verify`, before changing
anything. A worktree inside the repository, as Claude Code's
native ones are, needs its own `vp run setup` even though commands seem to work without it:
Node walks up to the parent checkout's `node_modules` and runs on another checkout's
dependencies. Each pull request's branch starts from the one below it.

For each pull request: implement → the browser check, for a change with a UI, or `curl`
against the running dev server for one with an HTTP surface → `vp run verify:full` → review
your own diff (correctness, the app contract, the rules above) → a fresh-context review →
`vp run verify:full` again if the reviews changed anything → commit → push → open the pull
request → update the plan's progress log. Run `vp run verify` before every commit, and commit
nothing that is red.

**The fresh-context review.** After your own pass, hand the change's diff against the branch
below (`main` for the first pull request) to a reviewer with a fresh context: a subagent, or a
new session of any agent, which only reads. Give it the diff, the plan section the change
implements and the rules to check it against, but not your own conclusions: a reviewer handed
your reading of the change tends to confirm it. Ask for ranked findings, each with file, line
and consequence. Fix the valid ones in the pull request they belong to, and answer the rest
with a one-line reason.

No automated reviewer runs on pull requests, so your own pass and the fresh-context review are
the only reviews before the owner's: make both real passes, not skims. Before handing over, run
`node scripts/pr-reviews.ts` across the stack: fix valid findings in the pull request they
belong to (restack with rebase and `--force-with-lease`), and answer invalid ones with a
one-line reason. `node scripts/pr-reviews.ts [<pr>…] [--all] [--json]` lists unresolved review
threads for the named pull requests, or for every open one; `node scripts/pr-reviews.ts reply
<thread-id> <body>` answers one.

**The browser check.** Run the change in a browser against the worktree's own dev server and
database (seeded where the repository can seed one), never another checkout's: at 1280 and 390
pixels wide, in light and dark, and along the keyboard path through every new control. Use the
browser tool the sections above name, or `playwright-cli` where they name none, in a session of
its own that you close afterwards.

When the stack is ready, post a **stack summary** comment on its top pull request: what it
covers, how it was verified, the decisions logged, every review finding (your own pass, the
fresh-context review and any review thread) and how each was handled, unsigned commits, and
the merge order.

**Merging a stack.** The owner merges bottom-up with squash merges. A squash merge leaves the
branches above it holding the merged commits under their old hashes, so replay them onto
`main` before the next is merged or built on. From the stack's top branch, run
`git rebase --onto origin/main <old tip> --update-refs`, where `<old tip>` is the merged pull
request's last commit (`gh pr view <number> --json headRefOid -q .headRefOid`, which survives
the deleted branch). `--update-refs` moves every branch in between. Push each moved branch
with `--force-with-lease`, and retarget the lowest open pull request to `main`. A stack
created as GitHub stacked pull requests (`gh stack`) merges in one action instead: merging its
top pull request merges every pull request below it, through GitHub's asynchronous merge.

**One agent per stack at a time.** The plan's progress log has an `Active:` line naming the
agent and the machine. Check it before starting; set it when you start and clear it when you
hand over.

**Session context and agent memory are not state. The repository and GitHub are.** Anything
the next agent needs goes into the plan's progress log, a decision entry, a commit or a pull
request comment.

## Resuming work

1. `git fetch --prune`, then `gh pr list` to see the open stack. With no open pull requests,
   `main` is current.
2. Check out the top branch of the stack, or `main` when nothing is open. The plan on that
   branch is the current one: the copy on `main` is stale while a stack is open. If a pull
   request of the stack was squash-merged since, replay the branches above it first (Merging a
   stack, above).
3. Read the progress log in the current plan under `docs/plans/`. Check the `Active:` line
   and take it over by updating it (one agent per stack).
4. `node scripts/pr-reviews.ts` for unanswered review threads.
5. `vp run setup`, then `vp run verify` for a green baseline.
6. Continue from the log's "Next" entry.

## Completion

A change is done when `vp run verify:full` passes and you have seen the output, not when it
looks right. When you report, show the gate's output (its summary lines), not a statement that
it passed. A pull request is done when CI says so. Say when a check failed, was skipped or was
not run.

<!-- template:agent-workflow end -->
