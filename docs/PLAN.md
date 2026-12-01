# wowget: product decisions and roadmap

`wowget` is a small CLI that installs, lists and updates World of Warcraft
addons from a declarative manifest, without CurseForge's client. Think
`Brewfile` for addons, not an app store.

This file keeps the product decisions and the reasons behind them, and what is
next. How each part works is in the specs: [SPEC-POWERSHELL.md](SPEC-POWERSHELL.md)
for the client and [SPEC-SERVICE.md](SPEC-SERVICE.md) for the service.

## Where it stands

1.0.0 (2026-11-30) is the account-free release: the PowerShell client with
its installers and signed releases, and the wowget service with release
resolution, search, the registry in D1, its admin pages and scheduled checks.
The Bun client it replaced went through these milestones, all done or dropped:
an MVP with GitHub and URL sources, WoWInterface, `reconcile`, `rollback` and
several targets, `pin`, `search` with the registry, and a terminal UI that the
rewrite retired. CurseForge and Wago were dropped (see below).

The 1.0.x patch releases since then bound every download and zip, key the
download cache by source, make commands that change several targets change
all or none, keep recovery copies and a journal of interrupted operations
that `doctor` reports, and let a fork deploy its own service and publish its
own releases without code changes.

## What is next

- **Service phase 3b** ([SPEC-SERVICE.md](SPEC-SERVICE.md), "Phases"): the
  suggestion queue (`POST /v1/suggestions`, its check Workflow and admin page),
  after which `wowget suggest` sends to it instead of opening a GitHub issue;
  the admin Service page; the public web catalogue, and with it the option of
  a public registry change history.
- **Phase 4**: passkey accounts, the optional dashboard, device sync
  (`wowget login`, `sync`, `logout`) and catalogue contributions with their
  opt-out (SPEC-POWERSHELL.md, "Optional device sync", and SPEC-SERVICE.md).
  Its open questions are in SPEC-SERVICE.md, "Open questions".
- **Smaller open items**: how WoWInterface marks Forever
  ([SPEC-SEARCH.md](SPEC-SEARCH.md), "Open questions"); Workers Caching once
  the service has traffic; the Ctrl+C prompt of the Windows launcher, which
  phase 0 could not test.

## Core rules

These have held since the first plan:

- Resolve updates by **source-specific release identifier**, not by parsing
  version strings. Versions across sources are not comparable.
- Install is **atomic**: download to cache, verify hash, extract to temp, swap
  folders in, keep the previous zip for rollback.
- Record every folder an install produced: one zip often creates several
  addon folders (DBM, Details, ElvUI), and those are what `remove` and
  `update` must delete.
- Never touch `WTF/` or `SavedVariables`.
- Never delete a folder wowget did not install.
- Refuse a build whose flavor cannot be confirmed rather than install a
  Classic Era build that will not load in Forever: prefer a file tagged for
  the flavor, then the zip's TOC suffixes and interface numbers, else stop.
  `--force` overrides only a check that cannot decide.

## Decisions (2026-11-01)

- **No CurseForge integration.** Its API needs a key granted by application,
  authors can opt out of third-party distribution, and scraping the website
  is fragile and against its terms. CurseForge-only addons show as unmanaged
  in `reconcile`; `url:` is the escape hatch.
- **Sources, in order:** GitHub releases (most big addons publish through the
  BigWigs packager, whose `release.json` names each file's flavor), direct
  URL, WoWInterface (an open JSON API with direct downloads). Wago is optional
  later: it needs a developer key, so it is not "no key".
- **GitHub specifics:** a per-addon `prerelease` flag, because the
  latest-release endpoint skips pre-releases.
- **Architecture:** a core with no console I/O (resolve, plan, apply,
  progress events) and the CLI as a thin layer over it.
- **Manifest in dotfiles.** The manifest is the intent (sources, targets,
  pins) and can live in a dotfiles repository; machine state stays out of it.

The 2026-11-01 choices of Bun and TypeScript, a SQLite state database and a
TOML manifest that wowget edited as text, and the 2026-11-02 OpenTUI terminal
UI, were replaced on 2026-11-20.

## Decisions (2026-11-20)

These replace the stack, state and manifest-writing decisions of 2026-11-01,
the terminal UI of 2026-11-02, and the registry file and suggestion workflow of
the Bun client. Details in [SPEC-POWERSHELL.md](SPEC-POWERSHELL.md) and
[SPEC-SERVICE.md](SPEC-SERVICE.md). The suggestion queue and the public web
catalogue (3b), and accounts, the dashboard, device sync and catalogue
contributions (phase 4) are decided here but not built yet.

- **Why the stack changes.** Windows 11 Smart App Control blocked
  `wowget self-update` on a machine in enforcement mode: the compiled Bun
  binary is a new unsigned file on every release, and Smart App Control only
  runs executables that are signed or known to Microsoft's reputation service.
  Paying for code signing is ruled out. Running the project's code as scripts
  on a runtime its vendor signs passed the same check (Bun's signed `bun.exe`
  with a bundled `.js`, zero Code Integrity events, 2026-11-20). Phase 0 of
  SPEC-POWERSHELL.md repeated the test with the pinned PowerShell (no Code
  Integrity events, 2026-11-21).
- **Runtime: PowerShell 7 LTS, shipped privately on every platform.** Chosen
  over Node, Python, Java and Bun because Windows is the main platform,
  PowerShell is Microsoft's own and every binary in the checked Windows
  package is signed by Microsoft. Users install nothing first. The costs
  include about 110 MB for the first Windows download and slower startup.
  Keeping one PowerShell version gives the client one test matrix.
- **Command-only client.** Retire the OpenTUI terminal UI and drop the planned
  Terminal.Gui port. Use a compact, Git-style summary for an explicit sync, with
  optional terminal color and structured JSON output.
- **Formats: JSON for the manifest, marker files for state.** `wowget.json`
  replaces `wowget.toml`; comments in the manifest are no longer possible. A
  `.wowget.json` marker in every installed addon folder replaces `state.db`,
  so the manifest, the markers and a rebuildable cache are the whole local
  state. Nothing is migrated (decided 2026-11-30): the client reads neither
  `wowget.toml` nor `state.db`, and `wowget init` followed by
  `wowget reconcile --adopt` picks up the addons already installed.
- **A wowget service.** Release resolution, search, the registry and
  registry suggestions move to a Cloudflare Worker in this repository. The
  client depends on it for resolution and search, with no fallback that talks
  to GitHub or WoWInterface directly; `url:` sources stay in the client. The
  registry moves from `registry/addons.toml` to the service database, managed
  through a private admin interface signed in with an admin key. Suggestions
  go to a queue there instead of GitHub issues (until that queue exists, the
  maintainer adds suggestion issues by hand).
- **Account-free by default.** The CLI uses public search and resolution
  and keeps its inventory local. Reconciliation uses local metadata and
  the registry snapshot. Dotfiles keep working through `WOWGET_MANIFEST`.
- **Public web catalogue and optional dashboard.** Anyone can browse and
  search. Users can create a passkey account without an email address or
  phone number, save a recovery code, and approve each device in the browser
  with `wowget login`. The dashboard shows last reported versions per device
  and lets users queue add, remove and update operations. The local CLI
  applies them only during an explicit `wowget sync` and reports the outcome.
  The service can read the limited fields synced for this feature.
- **Dashboard authentication.** Use Better Auth on Cloudflare Workers with
  its D1 adapter, Passkey plugin, and Device Authorization plugin for
  `wowget login`. Validate passkey-first signup without collecting email
  or phone and device-scoped revocation before building the dashboard.
  The PowerShell client uses HTTP for device enrollment and sync.
  [Better Auth on D1](https://better-auth.com/blog/1-5)
- **Catalogue contributions.** During installation and device approval,
  explain that enrolled devices contribute public addon IDs on explicit
  sync by default and show how to opt out. Validate candidates and publish
  verified public metadata in batches, without linking it to contributors.
  Deliberate `wowget suggest` submissions remain available without accounts.
- **Service operations on Cloudflare.** The service runs on Workers Paid.
  Workflows run catalogue imports, registry and suggestion verification,
  and housekeeping. GitHub Actions handles development, deployment and
  releases. (Decided 2026-11-29: Paid lifts the 10 ms CPU limit that made
  GitHub Actions the alternative for heavy jobs.)
- **Release order.** Ship the account-free CLI with public search and
  resolution before the dashboard and device sync. Before 1.0 the registry
  moves into D1 with a private admin interface and scheduled checks; the
  suggestion queue and the public web catalogue follow 1.0 (decided
  2026-11-30, SPEC-SERVICE.md "Phases").
- **Signed releases.** The project signs each release zip with its own ECDSA
  key, and clients verify it before updating. This is not Authenticode and
  does not involve Windows; it stops the service, or a tampered download, from
  pushing code to clients.
- **One public repository** for client and service. The service's defences do
  not depend on its code being private; secrets live in Cloudflare and GitHub.

## Related work and lessons (2026-11-20)

The Strongbox directory is a starting point. Verify provider support in
each project's own documentation. For example, the directory marks
CurseForge as unsupported for WowUp, whose current guide documents a
dedicated CurseForge edition.
[Addon manager directory](https://ogri-la.github.io/wow-addon-managers/)
and [WowUp provider guide](https://wowup.io/guide/get-addons/overview).

- **wowaddon** uses Bun, TypeScript, React and OpenTUI. It has editable
  manifests per flavor, JSON output, dry runs, and a way to adopt existing
  installs. Its standalone binaries target Linux. Plan output and adoption
  are useful references for wowget. One manifest with named cross-platform
  targets remains worth testing on a fresh Windows and macOS setup. Its
  CurseForge adapter reads the website's file list and download endpoint.
  Search uses a developer key or the community `api.curse.tools` proxy.
  [README](https://github.com/cjber/wowaddon)
  and [CurseForge adapter](https://github.com/cjber/wowaddon/blob/HEAD/src/sources/curseforge.ts).
- **forever-addons** uses Python's standard library, a JSON manifest,
  several AddOns directories, backups and rollback. It can reapply local
  patches after an update. This is a close reference for a small manifest
  CLI and for keeping rollback local. It uses the official CurseForge API
  when given a key and otherwise uses the website endpoints by project ID.
  [README](https://github.com/julius-retzer/forever-addons)
  and [source adapters](https://github.com/julius-retzer/forever-addons/blob/HEAD/forever_addons/sources.py).
- **instawow** has a Python CLI and a Svelte desktop frontend, broad
  provider coverage, profiles and rollback. Its resolver is a reference
  for flavor-aware file selection and reporting when a file is unavailable
  for third-party distribution. CurseForge's official endpoint uses a
  developer token configured by the user.
  [README](https://github.com/layday/instawow)
  and [CurseForge resolver](https://github.com/layday/instawow/blob/main/src/instawow/_sources/cfcore.py).
- **WowUp** uses TypeScript, Angular and Electron. It offers automatic
  updates and an export string for reinstalling an addon list. WowUp says
  Overwolf approved its dedicated CurseForge edition, which uses
  Overwolf's Electron build. It sets the desktop convenience benchmark.
  The dashboard proposal addresses a different workflow: checking what
  a specific device last reported and queuing an edit for its next sync.
  [Addon management](https://wowup.io/guide/my-addons/addons),
  [import and export](https://wowup.io/guide/my-addons/addon-import),
  and [CurseForge edition announcement](https://www.patreon.com/jliddev/posts/next-thing-74232257).
- **CurseBreaker** offers a Python terminal client, headless updates and
  multiple WoW installs. Its current source list omits CurseForge. It shows
  how far an open-source provider workflow can go without that integration.
  [README](https://github.com/AcidWeb/CurseBreaker).
- **wowpkg** is a C CLI with a package-manager workflow for GitHub
  releases. **Strongbox** uses Clojure and maintains a searchable catalogue
  for open providers. Both are precedents for pieces of wowget's core
  workflow. Strongbox also documents dropping CurseForge updates and
  helping users migrate sources.
  [wowpkg](https://github.com/ccassise/wowpkg)
  and [Strongbox](https://github.com/ogri-la/strongbox).
- **Underwolf** uses Python and Selenium to check versions and route
  downloads through Firefox. It shows the additional dependencies a
  browser automation approach can bring. The existing wowget plan keeps
  normal terminal output and a command-only client. **clet** offers an
  optional terminal Markdown renderer if richer summaries become useful.
  Its upstream README describes direct Windows downloads as unsigned.
  [Underwolf](https://github.com/Lesona-Systems/Underwolf)
  and [clet](https://github.com/tui-cs/clet#native-binaries-install).

### CurseForge findings for later work

The website file-list endpoint returned metadata without a key for Questie,
Deadly Boss Mods and Details! on 2026-11-20. The website download endpoint
redirected to ForgeCDN for each, and the followed requests returned 404 from
the test environment. The community search proxy returned 403 for the Questie
query. This verifies metadata lookup for known project IDs. Automatic ZIP
delivery and reliable broad search still need verification. CurseForge
documents API-key authentication for direct CDN downloads.
[CDN authentication](https://blog.curseforge.com/introducing-api-key-authentication-for-curseforge-file-downloads/).

A future feature could accept a CurseForge project URL, track its file ID,
and open the exact file page for a browser download and local ZIP import.
The existing contribution model could also accept verified public project
IDs and show them as browser-download entries in public search. Seek
approval for an official key if automated downloads are pursued, including
the intended Cloudflare delivery and metadata-cache design. The rewrite
release does not depend on these experiments.
[API application guide](https://support.curseforge.com/support/solutions/articles/9000208346)
and [third-party API terms](https://support.curseforge.com/support/solutions/articles/9000207405-curseforge-3rd-party-api-terms-and-conditions).
