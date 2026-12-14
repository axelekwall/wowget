# PowerShell client

Replaced the Bun and TypeScript client in 1.0.0. It builds on the older specs
[SPEC-MVP.md](SPEC-MVP.md) (flavors, zips, installs and sources),
[SPEC-TARGETS-WINDOWS.md](SPEC-TARGETS-WINDOWS.md) (targets),
[SPEC-SEARCH.md](SPEC-SEARCH.md) (search and the registry) and
[SPEC-REGISTRY-SUGGEST.md](SPEC-REGISTRY-SUGGEST.md) (`wowget suggest`); where
they disagree, this file wins. "As today" below means as the Bun client did.
The server side is in [SPEC-SERVICE.md](SPEC-SERVICE.md). The reasons are in
[PLAN.md](PLAN.md), "Decisions (2026-11-20)".

Phases 0 to 3 are built and released (see "Phases"). Optional device sync
(`login`, `sync`, `logout`, catalogue contributions) is phase 4 and not built;
the sections that describe it say so.

## Why

Windows 11 Smart App Control blocks executables that are neither signed nor
known to Microsoft's cloud reputation service. `bun build --compile` produces a
new unsigned file for every release, and Smart App Control blocked
`wowget self-update` on a Windows 11 machine in enforcement mode (Code
Integrity events 3077 and 3118, policy `VerifiedAndReputableDesktop`). A
binary built by the project cannot get past it without a code-signing
certificate, which the project does not buy.

A runtime whose vendor signs it can run the project's code as plain script
files. That principle passed on the same machine with Bun's signed `bun.exe`
running a bundled `.js` (no Code Integrity events). Every executable and DLL
in PowerShell 7's Windows package is signed by Microsoft (546 of 546 in 7.7.0,
checked 2026-11-20; phase 0 repeats the check and the Smart App Control test
for the pinned 7.6 package), and PowerShell runs on macOS and Linux from a
relocatable tarball.

## Goals

1. wowget installs and runs on Windows 11 with Smart App Control on, with
   nothing for the user to install first and no binary the project builds.
2. The same scripts run on Windows and macOS, and on Linux as a side effect.
3. Keep the existing non-TUI commands, with the same names and flags except
   where noted below. The local client is command-only.
4. The client is small: release resolution, search, the registry and
   suggestions move to the wowget service. Local state is the manifest and
   marker files in the addon folders.
5. Formats are ones PowerShell reads natively: JSON instead of TOML, files
   instead of SQLite.
6. The default workflow needs no account and uploads no inventory or install
   state. Public search and resolution receive the inputs needed for each
   request. The optional web dashboard (phase 4) manages an enrolled device on
   its next explicit `wowget sync`.

## Runtime and distribution

### Runtime

- PowerShell **7.6 LTS** (7.6.10 in `client/runtime.json`), Microsoft's official archives:
  `PowerShell-<v>-win-x64.zip`, `powershell-<v>-osx-arm64.tar.gz`,
  `-osx-x64.tar.gz`, `-linux-x64.tar.gz`, `-linux-arm64.tar.gz`. The client
  moves to the next LTS line once it is out and tested.
- Each wowget release pins one runtime version in `runtime.json`, with the
  download URL and SHA-256 of every platform archive.
- The runtime is private to wowget. Nothing uses or changes a PowerShell the
  user installed, Homebrew, winget or the system PATH beyond wowget's own
  launcher.
- Windows PowerShell 5.1 is not supported. One language version across
  platforms keeps one test matrix.

### Release artifact

One platform-neutral zip per release, `wowget-<version>.zip`:

```
Wowget/               the PowerShell module (see "Code layout")
registry.json         snapshot of the service registry, the offline fallback
runtime.json          pinned runtime version, URLs and SHA-256 per platform
wowget.ps1            entry point
release-public-key.txt  the release public key (see "Release signature")
launchers/            wowget.cmd and wowget.sh, which the installers copy
LICENSE, THIRD-PARTY-NOTICES.txt
```

`client/build-release.ps1 -Version <v> -RegistryJson <file>` builds the zip,
its `.sha256` and `.sig`, and the installers with the public key filled in.
`registry.json` is the file passed, a `/v1/registry` document; the release
workflow fetches it from the service. Two more values are filled into the
module and the installers, both upstream's by default. `-ReleaseRepo
<owner/name>` is the GitHub repository self-update and the installers
download releases from, and where the registry suggestion link opens an
issue. `-ServiceUrl <https origin>` is the default service. The release
workflow passes the repository it runs in and the service at the repository
variable `WOWGET_DOMAIN`. The launchers ship
in the verified zip so that the installers stay small and carry no copy of them.

The release also publishes `wowget-<version>.zip.sha256`,
`wowget-<version>.zip.sig`, `install.ps1`, `install.sh`, `uninstall.ps1` and
`uninstall.sh`. Nothing is
compiled and there is one artifact for every platform.

`runtime.json` inside the zip is the only place the runtime version and its
archive hashes are defined. The installers and self-update read it from the
verified zip.

### Release signature

Releases are signed so that neither the service nor a tampered download can
push code to clients:

- The release workflow signs the zip's SHA-256 with an ECDSA P-256 key
  (`ECDsa.SignHash`, DER encoding of the signature in `.sig`). The private key
  is the GitHub Actions secret `WOWGET_SIGNING_KEY` (PKCS#8 PEM), used only by
  the release workflow's build job. `release-on-merge.yml` passes it to
  `release.yml` explicitly. To create the pair:
  `openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out key.pem`
  for the secret, and
  `openssl pkey -in key.pem -pubout -outform DER | base64` (on one line) for
  `client/release-public-key.txt`.
- `release.yml` builds the release, installs it from the build artifact with
  the built installers on Windows (in Windows PowerShell 5.1) and Linux, and
  only then creates the GitHub release, so a release that does not install
  there never becomes the latest one. On a pull request that changes the
  release it builds with a throwaway key and publishes nothing.
- macOS is not verified before a release is published: macOS runners often
  never start, and the release would wait for one. The `macos` job in
  `client-ci.yml`, started by hand (`gh workflow run client-ci.yml --ref
  <branch or tag>` or the Actions tab), builds a release with a throwaway key
  from that commit and runs the same install and uninstall check on macOS.
- The public key is defined once, in `client/release-public-key.txt` (base64
  SubjectPublicKeyInfo). The build script copies it into the zip, where the
  module reads it from the app directory, and fills it into both installers.
  Self-update refuses a zip whose signature does not verify with it. The
  maintainer keeps a copy of the private key outside GitHub: self-update trusts
  the key of the installed app, so a new key reaches users only in a release
  signed with the old one, and losing it means every user reinstalls. The build
  script refuses a signing key that does not belong to that public key.
- `install.ps1` runs in Windows PowerShell 5.1, whose .NET Framework lacks
  `ImportSubjectPublicKeyInfo`, so it verifies through CNG (`ECDsaCng` with
  the key as an `ECCPUBLICBLOB` and the DER signature converted to r||s).
  `install.sh` verifies with `openssl dgst -sha256 -verify`, so it needs
  `openssl`, as well as `curl`, `unzip` and `tar`.
- The first install trusts the installer script fetched over HTTPS from this
  repository. Every later update is checked against the key that install put
  on disk.
- Replacing the key needs a release signed with the old key that carries the
  new one.
- `ECDsa` is built into .NET, so verification needs nothing extra.
- A fork publishes its own releases with its own key pair: its public key in
  `client/release-public-key.txt`, the only file it changes, and the private
  key as its `WOWGET_SIGNING_KEY` secret. Its releases follow its own
  repository. Its clients ask the service at `WOWGET_DOMAIN` (upstream's when unset) for
  the latest version, so a fork that ships releases runs its own service
  (SPEC-SERVICE.md, "Repository and deployment") and sets its `RELEASE_KEY`
  as `WOWGET_RELEASE_KEY`; the release workflow refuses a fork's release
  without `WOWGET_DOMAIN`. Registry suggestions open issues in the fork, so it
  enables Issues.

### Layout on disk

| | Windows | macOS and Linux |
|---|---|---|
| Install root | `%LOCALAPPDATA%\wowget\` | `~/.local/share/wowget/` (`$XDG_DATA_HOME/wowget` when set) |
| Runtime | `<root>\runtime\<version>\` | `<root>/runtime/<version>/` |
| App | `<root>\app\<version>\` | `<root>/app/<version>/` |
| Active versions | `<root>\current` (one line: `<app version> <runtime version>`) | `<root>/current` |
| Launcher | `<root>\bin\wowget.cmd`, on the user PATH | `~/.local/bin/wowget` |

`WOWGET_INSTALL_DIR` overrides the install root. For the Bun client it named
the directory of the binary, so the installers also remove a Bun binary found
directly in it. Self-update and the installers also write `<root>/previous`
with the line `current` held before a switch to another app version; the
clean-up keeps the versions both name. It runs only while the command holds
the write lock, and it keeps directories changed in the last hour, since an
installer (which takes no lock) may be about to switch to them. It also
removes the `.update-*` and `.install-*` directories that interrupted runs
left in the root.

### Launchers

Windows, `wowget.cmd`:

```bat
@echo off
setlocal
for /f "usebackq tokens=1,2" %%a in ("%~dp0..\current") do (set "APP=%%a" & set "RT=%%b")
"%~dp0..\runtime\%RT%\pwsh.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass ^
  -File "%~dp0..\app\%APP%\wowget.ps1" %*
```

macOS and Linux, `wowget` (`sh`): reads the two words from `current` the same
way and `exec`s the runtime. The install root is written into it at install
time, since `~/.local/bin` is outside the root. On Linux it sets
`DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1` when no `libicuuc.so*` is found in
the usual library directories and the variable is not set already.

- The launchers never change after install. Both versions come from
  `current`, which self-update replaces in one atomic write, so the app and the
  runtime always switch together.
- Known costs of a `.cmd` launcher: Ctrl+C during a command makes cmd ask
  "Terminate batch job (Y/N)?" (not yet tested, see "Phase 0 results"), and
  cmd's own parsing of the arguments applies (`^`, `&`, and `%` around a
  defined variable). The README documents quoting `url:` sources.
- `-ExecutionPolicy Bypass` because the Windows default policy blocks
  unsigned `.ps1` files. It applies to this process only.
- The launcher does not change the working directory. The module finds its
  own files from `$PSScriptRoot`, and user paths are resolved against the
  directory the command was started in, as today.

### Installers

`install.ps1` (Windows, `irm <url> | iex`) and `install.sh` (macOS and Linux,
`curl -fsSL <url> | sh`):

1. Pick the version: `WOWGET_VERSION` when set, else the latest release from
   `GET /v1/version` on the service (see SPEC-SERVICE.md), else GitHub's
   latest release of this repository.
2. Download `wowget-<version>.zip` and its `.sig` from this repository's
   GitHub release (the URL is built from the version, never taken from the
   service) and verify the signature with the embedded public key.
3. Read `runtime.json` from the zip, download this platform's runtime archive
   from Microsoft's PowerShell release, and check its SHA-256.
4. Extract into `runtime/<version>` and `app/<version>` through a temp
   directory and a rename, write the launcher, then write `current`.
5. Windows: add `<root>\bin` to the user PATH if missing. macOS and Linux:
   print a note when `~/.local/bin` is not on PATH.
6. Remove files left by the Bun client: `bin\wowget.exe`, `bin\wowget.exe.old`,
   `bin\.wowget.exe.new-*` on Windows, and `~/.local/bin/wowget` when it is a
   Mach-O or ELF binary on macOS and Linux.
7. Explain that installation and normal use need no account or inventory
   upload. The installer accepts `WOWGET_CATALOGUE_CONTRIBUTIONS=off` to save
   an opt-out before enrollment. Once device sync ships (phase 4), it also
   explains that an enrolled device's explicit syncs contribute public addon
   IDs to the catalogue by default, and how to opt out during install or
   later; until then it does not mention enrollment.

Implementation notes:

- The opt-out is `<state>/contributions.json`,
  `{ "version": 1, "catalogueContributions": "off" }`, in the machine state
  directory of "Locations" (`WOWGET_STATE_DIR` when set). Phase 4 reads it.
- `install.sh` sets `DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1` for its own run of
  the runtime when libicu is missing, and says so.
- The Bun client's `~/.local/bin/wowget` is replaced by the launcher, which is
  written to the same path; the installer reports it when the old file was a
  Mach-O or ELF binary.
- `WOWGET_DOWNLOAD_BASE` and `WOWGET_RUNTIME_BASE` fetch the release files and
  the runtime archive from another URL or a local directory (`file:` URLs);
  the signature and the SHA-256 are checked all the same, so they weaken
  nothing. `WOWGET_SKIP_PATH=1` leaves PATH alone. The smoke test
  (`client/tests/smoke-install.ps1`, in CI on all three platforms) uses them
  to install a release signed with a throwaway key from local files into a
  temporary root, then runs `wowget --version` and help through the launcher
  and checks that a tampered zip is refused. On Windows it runs `install.ps1`
  in Windows PowerShell 5.1, as `irm | iex` does.

### Uninstallers

`uninstall.ps1` and `uninstall.sh`, published with each release and run the
same way as the installers, remove this client and the Bun client:

- the launcher, `app/`, `runtime/` and `previous`, unfinished `.install-*`
  and `.update-*` directories, then `current` once the rest is gone, so an
  interrupted run can be repeated; the install root and `bin` when left
  empty. All of it only from a root whose `current` names two versions. The
  root is `WOWGET_INSTALL_DIR`, else the one the launcher names (the `root=`
  line of the sh launcher; on Windows the user PATH entry holding
  `wowget.cmd`), else the default. On Windows the `<root>\bin` and
  `%LOCALAPPDATA%\wowget\bin` user PATH entries go; a Bun client's custom
  `WOWGET_INSTALL_DIR` on the PATH is reported and left, since it may hold
  other programs;
- the Bun client's binary: `wowget.exe`, `wowget.exe.old` and
  `.wowget.exe.new-*` in `<root>\bin` or `<root>` on Windows, and a Mach-O or
  ELF `~/.local/bin/wowget` or `<root>/wowget` on macOS and Linux;
- the default state and cache directories of both clients as a whole (the
  Bun client's `state.db` with them; on Windows it sits in
  `%LOCALAPPDATA%\wowget`), unless the manifest lives in one. A
  `WOWGET_STATE_DIR` may be shared, so only the files wowget writes there go
  (`state.db*`, `contributions.json`, `wowget.lock`, `journal.json`); a `WOWGET_CACHE_DIR` is
  reported and left. A leading `~` in these variables is expanded, as the
  client does;
- the manifest (`wowget.json` and `wowget.toml`, or `WOWGET_MANIFEST`) only
  with `WOWGET_REMOVE_MANIFEST=1`. A symlinked manifest loses only the link.

Installed addons and their markers stay. The uninstallers read the same
environment variables as the client and install scripts. The smoke test and
the release workflow run them after installing.

### Self-update

`wowget self-update [--check] [--force]`:

1. `GET /v1/version` for the latest version number (GitHub's latest release
   when the service is unreachable). Equal or older than the running version:
   report `current`, unless `--force`, which reinstalls the latest version.
   `--check` reports `available` or `current` and stops.
2. Download the zip and `.sig` from this repository's GitHub release, verify
   the signature (see "Release signature"), extract into `app/<new>`.
3. If the new `runtime.json` pins a runtime that is not on disk, download it
   from Microsoft's release, check its SHA-256, extract into
   `runtime/<new runtime>`.
4. Run `<new runtime> <app/new>/wowget.ps1 --version` and require the new
   version string.
5. Write `current` (`<new app> <new runtime>`) atomically. This is the
   switch: a crash before it leaves the old app on the old runtime, since the
   launcher reads both from this file.
6. The next run of any command removes app and runtime directories that are
   neither current nor the previous version.

Implementation notes: tar.gz runtimes are extracted with `System.Formats.Tar`,
which keeps file modes; the release download hosts are those of "Sources"
without WoWInterface. A development copy (version `0.0.0-dev`) or a module not
under `<root>/app/<version>/` refuses to self-update with a `usage` error.

Only data files and archives from Microsoft and from this project's releases
are written. No executable built by the project exists, so Smart App Control
has nothing to block. Scripts are not locked while they run, so the update
works while wowget runs.

### Size and speed

- First install: about 110 MB download on Windows (the 7.6.10 `win-x64` zip
  is 109.6 MB), 70 MB on macOS (68.1 MB for `osx-arm64`). Updates that keep
  the runtime: the app zip, a few hundred KB.
- Startup, measured in phase 0 on Windows 11 (see "Phase 0 results"): a
  `wowget --version` round trip through `wowget.cmd`, which imports the module,
  takes 0.40–0.44 s warm (median 0.41–0.42 s over 10 runs) and 0.46 s for
  the first run of a session. The very first start after extraction took
  2.2 s. A bare `pwsh -NoProfile -Command 'exit 0'` takes 0.19 s, so cmd,
  the script and the module import add about 0.22 s. Every command pays this
  once.

## Code layout

```
client/
  Wowget/
    Wowget.psd1, Wowget.psm1     module manifest and loader
    Errors.ps1                   the WowgetError class and its codes
    Fs.ps1                       atomic writes through symlinks, JSON text, the lock, the journal
    Paths.ps1                    locations, env overrides, game directory detection
    Manifest.ps1                 read, validate, write wowget.json
    Markers.ps1                  read and write .wowget.json markers
    Api.ps1                      wowget service client (resolve, registry)
    Http.ps1                     one Invoke-WowgetHttp function; the only network call site
    UrlSource.ps1                url: sources
    Zip.ps1                      extraction and addon-folder normalisation
    Flavor.ps1                   flavors, TOC parsing, folderSupportsFlavor
    Installer.ps1                download cache, stage, swap, rollback, uninstall
    Ops.ps1                      one function per command, returns objects
    Search.ps1                   search over /v1/search, and suggest
    Reconcile.ps1, Doctor.ps1    as today, over markers
    SelfUpdate.ps1
    Cli.ps1                      argument parsing, formatting, --json, exit codes
  wowget.ps1                     entry point: imports the module, calls Cli
  runtime.json                   pinned runtime version, URLs and SHA-256 per platform
  tests/                         Pester 5 tests, mirroring the module; run.ps1 runs them
                                 (and PSScriptAnalyzer with -Lint)
  install.ps1, install.sh        the installers
  uninstall.ps1, uninstall.sh    the uninstallers, for this client and the Bun client
  launchers/                     wowget.cmd and wowget.sh
  build-release.ps1              builds the release zip, checksum, signature and installers
  release-public-key.txt         the release public key
```

`Errors.ps1` loads before every file that throws its error class. `Fs.ps1`
holds the write and lock helpers that the manifest, the markers and the url:
source records share. `Search.ps1` keeps `search` and `suggest` out of
`Ops.ps1`. `/v1/version` is read by `SelfUpdate.ps1`, its only user. Phase 4
adds `Sync.ps1` (explicit device sync and operation receipts) and
`DeviceAuth.ps1` (browser approval and the local device credential).

Rules carried over from the Bun client:

- Nothing outside `Cli.ps1` writes to the host. Ops return
  `[pscustomobject]` results and take an optional `-OnEvent` script block for
  progress events.
- Errors are `WowgetError` exceptions (a class in the module) with a `Code`
  and a message meant for a person. Codes stay as today: `usage`, `manifest`,
  `manifest_exists`, `duplicate`, `not_found`, `network`, `rate_limited`,
  `zip`, `flavor`, `conflict`, `locked`, `source`, `io`. Service errors map
  to them: `rate_limited` to `rate_limited` (the message gives the
  `Retry-After` time), `upstream` and a per-item `flavor` or `source` result to
  `source` or `flavor` for that row, anything else to `network`. A per-item
  `not_found` or `bad_request` (an unknown repository or pin) is also `source`
  for that row, since it says nothing about the network.
- `Http.ps1` is the only file that makes HTTP requests, through
  `System.Net.Http.HttpClient` (see "Sources" for the limits it enforces).
  Tests replace it with a fake through a module-scoped variable, the same
  role `fakeFetch` plays today; the fake's bodies still pass the byte limits.
- No `Add-Type` with C# source: it compiles an unsigned DLL at run time, which
  Smart App Control may block. Use cmdlets and existing .NET types only.
- File writes use .NET (`[IO.File]::WriteAllText` with UTF-8 without BOM) and
  are atomic. A path that is a symlink (a manifest kept in a dotfiles
  repository) is written through, as the Bun client does: resolve the final
  target first (`[IO.FileInfo]::new(path).ResolveLinkTarget($true)`), write
  `<target>.wowget-<random>.tmp` next to the target, then
  `[IO.File]::Move(tmp, target, $true)`. The random part keeps two processes
  that write the same manifest or marker apart even when they do not share a
  state directory, and so are not serialised by the lock. The symlink itself
  is never replaced. On macOS and Linux the
  target's file mode is copied to the new file (`[IO.File]::GetUnixFileMode`
  and `SetUnixFileMode`).

## Locations

| Thing | Windows | macOS | Linux | Override |
|---|---|---|---|---|
| Manifest | `%APPDATA%\wowget\wowget.json` | `~/.config/wowget/wowget.json` | `$XDG_CONFIG_HOME/wowget/wowget.json` | `--manifest`, `WOWGET_MANIFEST` |
| Machine state (lock file, journal, contribution opt-out; from phase 4 also device sync metadata, the target ID map and operation receipts) | `%LOCALAPPDATA%\wowget\state\` | `~/Library/Application Support/wowget/` | `$XDG_STATE_HOME/wowget/` | `WOWGET_STATE_DIR` |
| Cache | `%LOCALAPPDATA%\wowget\cache\` | `~/Library/Caches/wowget/` | `$XDG_CACHE_HOME/wowget/` | `WOWGET_CACHE_DIR` |
| Game directory | as SPEC-TARGETS-WINDOWS.md | | | `WOWGET_GAME_DIR`, `--game-dir` |
| Service | `https://wowget.aews.dev` (the release's, see "Release artifact") | | | `WOWGET_API_URL` |

The machine state directory holds `wowget.lock`, `journal.json` while a
command that moves folders runs (see "Journal") and, when the installer saved
an opt-out, `contributions.json` (the catalogue contribution setting). Phase 4
adds `sync.json` (enrollment, the map from manifest target names to opaque
device-local target IDs, the last report revision). None of them holds the device
credential; see "Data sent by sync".

`GITHUB_TOKEN` and `WOWGET_REGISTRY_URL` are no longer read: the service
talks to GitHub with its own token, and `WOWGET_API_URL` replaces the
registry URL. `WOWGET_API_URL=off` uses the registry snapshot and fails
resolution and search with a `network` error, which tests use.

## Local state

The complete local state of a machine:

1. **The manifest**: what should be installed on this machine. Dotfiles and
   portable targets still work independently of hosted sync.
2. **Marker files** in the installed addon folders: what is installed.
3. **The cache**: downloaded zips, kept for `rollback`, and `url:` source
   validators. Rebuildable.
4. **Device credential and sync metadata** (phase 4), only when device sync is
   enabled. Credentials stay outside the manifest and dotfiles.

There is no database. `state.db` from the Bun client is not read.

### Manifest (`wowget.json`)

```json
{
  "version": 1,
  "targets": {
    "forever": { "folder": "_forever_", "flavor": "forever" },
    "era": { "folder": "_classic_era_", "flavor": "classic" },
    "laptop": { "path": "D:\\Games\\WoW\\_retail_\\Interface\\AddOns", "flavor": "mainline" }
  },
  "addons": [
    { "name": "Questie", "source": "github:Questie/Questie" },
    { "name": "WeakAuras", "source": "github:WeakAuras/WeakAuras2", "targets": ["era"] },
    { "name": "Foo", "source": "url:https://example.com/Foo.zip", "pin": "3f2a…" },
    { "name": "Bar", "source": "github:owner/bar", "prerelease": true }
  ]
}
```

- Same fields and rules as the TOML manifest (SPEC-MVP.md and
  SPEC-TARGETS-WINDOWS.md): target names, `path` or `folder`, `flavor`, addon
  `name` unique case-insensitively, optional `targets`, `pin`, `prerelease`.
- `version` is the format version, `1`. A higher number is a `manifest` error
  that says to update wowget. Unknown keys are a `manifest` error naming the
  key, as today.
- Comments are not supported. That is the cost of a native format.
- Writes rewrite the whole file: targets in insertion order, addons in
  manifest order, keys in the order shown above, two-space indentation, LF
  line endings, a final newline. After writing, the file is read back and must
  equal what was meant; otherwise the previous file is restored and the write
  fails, as today.

### Markers (`.wowget.json`)

wowget writes one marker into every addon folder it installs:

```json
{
  "version": 1,
  "addon": "Questie",
  "source": "github:Questie/Questie",
  "releaseId": "v11.4.2",
  "addonVersion": "11.4.2",
  "filename": "Questie-v11.4.2.zip",
  "sha256": "9c1f…",
  "folders": ["Questie", "QuestieDB", "QuestieTrace"],
  "installedAt": "2026-11-20T10:00:00Z",
  "previous": { "releaseId": "v11.4.1", "addonVersion": "11.4.1", "filename": "Questie-v11.4.1.zip", "sha256": "77ab…" }
}
```

- Every folder of an install carries the same marker, listing all of the
  install's folders.
- A folder belongs to the addon its marker names. The `target` is implied by
  the AddOns directory the folder is in, so the manifest's target names do not
  appear in markers.
- `list` reads the markers of each target's AddOns directory. No network.
- An install is **missing** folders when a folder in its `folders` list is
  absent or carries a marker for another addon.
- A forced install that takes over another addon's folder rewrites that
  folder's marker. The other addon then counts the folder as missing, which
  matches today's "displaced" rule.
- `previous` holds the install that this one replaced, so `rollback` can find
  its zip in the cache. One level of history, as `rollback` uses today. A
  reinstall of the same release (a repair) keeps the marker's `previous`.
  `previous` names no source, so its zip is looked up under the install's
  source. After an entry's source changes in place, the previous release's
  zip is cached under the old source, and `rollback` reports it missing
  instead of installing it under the new source.
- Folders without a marker are unmanaged: `reconcile` lists them, `update`
  and `remove` never touch them. Folders starting with `Blizzard_` are
  ignored.
- A marker that does not parse counts as no marker, and `doctor` reports it.
- A marker naming an addon that the manifest does not have on that target is
  **orphaned**: the addon was removed while that target was not on this
  machine, or through an externally edited manifest. `doctor` reports it as
  an issue (`orphan_marker`), naming the folders. `remove <name> -t <target>`
  also accepts such a name and deletes its folders. Nothing deletes them
  without being asked. `remove` and `target remove` on a target not on this
  machine therefore change only the manifest, with a `target:absent` event;
  there is no state row to forget.
- WoW ignores files in addon folders it does not know. Copying an addon
  folder to another machine carries its marker, which is correct.

### Lock

Commands that write take an exclusive lock on `<state>/wowget.lock`
(`[IO.File]::Open` with `FileShare.None`), so two wowget processes never
install at once. A second process waits up to 10 seconds, then fails with a
`locked` error naming the lock file. Every command except `list`,
`target list`, help and `--version` takes it; `outdated` does because
url: sources write the cache.

### Journal

Commands that may move addon folders (`add`, `remove`, `update`, `install`,
`pin`, `rollback`, `reconcile`, `target remove`) record the moves in
`<state>/journal.json`, so that a run killed before it finished can be told
apart from a clean state:

```json
{
  "version": 1,
  "command": "update WeakAuras",
  "startedAt": "2026-11-30T12:00:00Z",
  "moves": [
    { "addon": "WeakAuras", "targetDir": "<AddOns>", "dir": "<AddOns>/.wowget-old-<random>" }
  ]
}
```

- The installer adds a move, and writes the file, right after it creates a
  `.wowget-old-` directory and before it moves anything into it, for an
  install and an uninstall alike. A command that moves nothing writes no
  journal.
- The journal is removed when the command returns, and also when it fails:
  a failed command has already undone what it could and names in its error
  anything it could not put back. Only a run that is stopped (Ctrl+C, which
  runs no `catch` blocks) or killed leaves it behind.
- A move is pending while its directory exists and is not empty. When one of
  the commands above finds a journal with pending moves, it fails with a
  `conflict` error before doing anything: it names the interrupted command,
  when it started, and each pending directory with its addon and AddOns
  directory, and says to move the folders back to return to the state before
  that command or delete the directory to keep the current folders. A journal
  that cannot be read fails the same way, naming the file to delete once the
  `.wowget-old-*` directories are dealt with. A journal with nothing pending
  is reported as a warning and removed, and the command goes on.
- The journal is only read and written under the lock.
- Nothing is rolled forward or back automatically. The installer moves
  folders one by one, so a killed run can leave any mix of old, new and
  missing folders; which copy the user wants is theirs to decide, and the
  moved-aside directory always holds the folders as they were before.

## Sources

| Source | Resolved by | Downloaded by |
|---|---|---|
| `github:<owner>/<repo>` | service `POST /v1/resolve` | client, from the URL the service returns |
| `wowi:<id>` | service `POST /v1/resolve` | client |
| `url:<https url>` | client | client |

- The client sends every `github:` and `wowi:` row of a command to
  `/v1/resolve` in one request (split into batches of the size the service
  allows), with the flavor of each row's target, `prerelease` and `pin`.
- A download URL from the service must be `https` and on an allowed host:
  `github.com`, `objects.githubusercontent.com`,
  `release-assets.githubusercontent.com`, `cdn.wowinterface.com` (the exact
  list is fixed in phase 0 from real responses). Anything else is a `source`
  error, and nothing is downloaded.
- Downloads follow redirects by hand (no automatic redirects, at most 5
  hops), and every hop must be `https` on an allowed host.
- Every request is bounded. Connecting and receiving the response headers
  take at most 30 seconds, and reading the body may go at most 120 seconds
  without data. The whole request has a deadline: 300 seconds for API
  calls, 1800 seconds for downloads (a 110 MB runtime archive at about
  0.5 Mbit/s). Bodies are counted while they are read, so a missing or wrong
  `Content-Length` changes nothing: API responses stop at 16 MiB, downloads
  (addon zips, `url:` files, runtime archives) at 256 MiB, and a declared
  `Content-Length` over the limit fails before reading. Each is a `network`
  error, and a partly written download is deleted.
- The client verifies the `sha256` or `md5` the service returns, as today.
  When the service returns neither, the client records the SHA-256 it
  computed.
- `url:` sources behave as today (SPEC-MVP.md, "URL"): the release id is the
  file's SHA-256, validators are kept in `<cache>/http/<sha1 of url>.json`.
- The service being unreachable is a `network` error for `github:` and
  `wowi:` rows only. `url:` rows and every command that does not resolve
  (`list`, `remove`, `pin` with an explicit release, `doctor`, `reconcile`
  with the registry snapshot) keep working.
- The client removes duplicate items (same source, flavor, `prerelease` and
  `pin`) before sending, so two targets of one flavor cost one item.

## Installer

The steps of SPEC-MVP.md, "Installer", with markers in place of state rows:

1. Download into `<cache>/<addon>/<releaseId>+<source hash>/<filename>`, verify.
2. Extract into `<AddOns>/.wowget-tmp-<random>/` with
   `System.IO.Compression.ZipFile`, rejecting absolute paths and `..`. A zip
   may hold at most 50,000 entries and unpack to at most 1 GiB: both are
   checked on what the archive declares before anything is written (the
   entry count from its end record, before the entries are loaded), and
   the unpacked size again on the bytes read while extracting. Either is a
   `zip` error; the file being written is deleted and the temporary
   directory removed. The readability check before the checksums reads every
   entry under the same limits.
3. Normalise to addon folders (unchanged rules).
4. Flavor check per folder unless the service returned `flavorVerified`.
5. Ownership check through markers.
6. Write the marker into every new folder, then swap folders in with the
   rollback and locked-file handling of today. Replaced folders wait in
   `<AddOns>/.wowget-old-<random>/` until the swap is done.
7. Remove folders of the previous install that are not in the new set.

Uninstall removes the folders whose marker names the addon. Cache pruning keeps
the zips named by current markers and their `previous` entries.

Commands that change several targets, or targets and the manifest, change all
of them or none. `add`, `pin`, `rollback`, `update`, `remove` and
`target remove` keep the folders they replace or uninstall in
`<AddOns>/.wowget-old-<random>/` until every target is done and the manifest
edit, if any, is saved, and delete them only then. When a target or the
manifest save fails, every target already changed is put back in reverse
order and the command fails with that error, and the manifest stays as it
was. An install error is prefixed with the target name when the command
installs on several targets. `update`
does this per addon: when one target of an addon fails to install, the
addon's other targets are put back and each of its rows reports the error,
while other addons carry on. A row that fails to resolve does not hold back
the addon's other targets. `install` repairs each row on its own.

When an install, an uninstall or the undo of a multi-target change fails and
putting the moved folders back fails too, the `.wowget-old-*` directory holds
the only copy of those folders. wowget writes `.wowget-recovery.json` into it
(`addon`, `operation`: `install`, `uninstall` or `undo`, `createdAt`,
`message`) and the error names the directory. That note makes it a recovery
copy: `doctor` reports it and `--clean` never deletes it while it holds
anything besides the note. If the note cannot be written, the error says so
and tells the user to move the folders out before `doctor --clean`.

Each cache path segment (the addon name in lower case, the release id, the
filename) must be a valid file name on every platform. A segment is used as it
is when it already is one. Otherwise `<>:"/\|?*`, control characters and
trailing dots and spaces become `_`, reserved Windows device names (`CON`,
`PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, with any extension) get a
`_` prefix, and `-` plus the first 6 hex digits of the original's SHA-256 is
appended. The hash keeps names that differ only in those characters (`A?B`,
`A*B`) in separate directories, so pruning one addon's cache never touches
another's.

The release directory is the release id's segment, `+`, and the first 16 hex
digits of the SHA-256 of the source: for `github:` the lower-cased
`github:owner/repo`, for other sources the source as written in the manifest.
Two sources can publish the same release id and file name (a fork with the
same tag and asset), and a cached zip whose release has no checksum is reused
without a download, so a release is only ever reused for the source it came
from.

Release directories from 1.0.0 have no source hash. Nothing reads them: an
addon's next `add` or `update` prunes them, and `doctor` reports them as
`stale_cache` (`--clean` deletes them). Until an install's next update,
`doctor` reports its zip as `missing_cached_zip`, and `rollback` to a release
installed before the upgrade fails with the zip missing.

## Commands

For the non-TUI commands, names, flags, outputs and exit codes stay as the Bun
client's, except:

| Command | Change |
|---|---|
| `init`, `target *` | Write JSON. Otherwise unchanged. |
| `add <source \| name>` | Bare names resolve against the service registry (snapshot when offline). `add wowi:<id>` without `--name` takes the name of the registry entry with that source, else `wowi-<id>`, since the service does not return the WoWInterface title. |
| `list` | Reads markers. |
| `outdated`, `update`, `install` | One `/v1/resolve` request per batch instead of per-addon lookups. |
| `pin`, `unpin`, `rollback` | Pins in the manifest as today; rollback reinstalls `previous` from the cache. `pin <name>` without a release on an install whose marker says `releaseId: "unknown"` is a `usage` error asking for a release or an `update` first. |
| `search` | `GET /v1/search`. `--github` stays. `--refresh` is removed, since the catalogue lives on the service; passing it is an unknown-option `usage` error. `--limit` is at most 50, the service's cap; more is a `usage` error. Rows are marked `inManifest` by comparing sources case-insensitively, as today. |
| `suggest [name...]` | Until the service's suggestion queue exists (service phase 3b), opens the prefilled GitHub issue of SPEC-REGISTRY-SUGGEST.md, which the maintainer now handles by hand (the issue-to-pull-request workflow retired in service phase 3a). Afterwards it sends the manifest addons the registry lacks to `POST /v1/suggestions` and prints the result, with no browser and no GitHub account; `--print` lists what would be sent and sends nothing. |
| `reconcile [--adopt]` | Unmanaged folders (no marker) are grouped first: a folder joins the addon its TOC `Dependencies` or `RequiredDeps` name, else the one whose folder name is its own up to a `_` or `-`, unless their TOCs name different sources. A folder's source comes from its TOC IDs: `X-GitHub`, `X-GitHub-Repo` or `X-Repository` (a GitHub URL or `owner/repo`), then a GitHub URL in `X-Website` or `X-Curse-Repository-ID`, then `X-WoWI-ID`. A group whose TOCs name no source takes the source and name of the registry entry whose `folders` list one of its folders, the root folder first; a folder that several entries list matches none. Groups with the same source are merged. The other `X-Curse-*` fields only mark an addon as CurseForge. Matching runs on the device using the registry snapshot and local TOC IDs. Unmanaged folder names stay local, so the old WoWInterface catalogue-based guess is dropped. `--adopt` writes markers. A group with no source whose TOCs carry `X-Curse-*` fields gets `curseforge: true` and shows "CurseForge only". `--adopt` installs the latest release over the folders, as today, so the markers name a real release; it needs the service. The manifest edit is checked before anything is installed, and the hand-installed folders are kept until the manifest is saved: when saving fails, the install is undone and they are put back. |
| `doctor [--clean]` | Adds marker checks: unparseable markers, an install whose folders disagree, orphaned markers. Keeps the `portable_target` hints. `--clean` prunes the cache. The issue kinds are `invalid_marker`, `marker_mismatch` (folders of one addon whose markers name different releases, sources or folder lists) and `orphan_marker` (with `folders`). `missing_cached_zip` is not reported for `releaseId: "unknown"`, which names no zip. `stale_cache` covers release directories that no marker on a target on this machine names as current or previous. `leftover_temp_dir` is a `.wowget-tmp-*` or `.wowget-old-*` directory an interrupted run left in a target; `--clean` deletes it. `recovery_copy` is a `.wowget-old-*` directory with a recovery note (see "Installer"), with `path`, `addon` and `folders` (what it holds besides the note); the message says to move what to keep back into the AddOns folder and delete the directory by hand. `--clean` keeps it while it holds anything besides the note, and deletes it as a leftover once it does not. `interrupted_operation` reports a journal left behind (see "Journal"), with its pending directories as `folders`; `--clean` keeps those directories (matched by name) and does not report them as `leftover_temp_dir`, keeps every `.wowget-old-*` directory while the journal cannot be read, and removes the journal only once it is readable and nothing is pending. |
| `self-update [--check] [--force]` | See "Self-update". |
| `login` | Phase 4, not built: approve this device in the browser and enable optional sync. |
| `sync` | Phase 4, not built: fetch and apply queued changes for this device and report results. |
| `logout` | Phase 4, not built: revoke this device credential and clear local sync state. |

Running `wowget` without arguments prints command help. `--json` keeps the
result shapes. Fields that came from state rows come from markers now;
`installedAt` keeps its meaning.

Kept unchanged, though not repeated above: global `--manifest`, `--json`,
`--force`, `--verbose`; repeatable `--target`/`-t` on the commands that take
it today; `--force` installing a folder whose flavor check is `unknown` and
taking over a folder another addon owns; `target:absent` events for targets
not on this machine; exit codes 0, 1 and 2.

### Coming from the Bun client

The client does not migrate a Bun installation. It does not read the Bun
client's `wowget.toml` or `state.db`, and it has no `migrate` command. Someone
moving from the Bun client:

1. installs the new client, whose installers replace the Bun binary (see
   "Installers");
2. runs `wowget init`, which writes `wowget.json` with the targets it finds,
   then `wowget reconcile --adopt`, which matches the folders the Bun client
   installed against the registry and their TOC fields, adds them to the
   manifest and installs the latest release over them with markers;
3. adds what `reconcile` cannot identify, `url:` sources and pins by hand.

When a command finds no manifest and a `wowget.toml` exists in the same
directory, its `not_found` error says that the file is not read and names
`init` and `reconcile --adopt`. The Bun client's `state.db` stays until the
user removes it; `doctor --clean` prunes its cache.

## Optional device sync

Phase 4; none of this section is built yet.

The normal CLI workflow uses the manifest, markers and public API. Account
credentials are used only for the authenticated device endpoints. Public
resolution gets source, flavor and the requested channel or pin. Public search
gets its query and filters. Normal commands never enroll a device, publish an
inventory or sync implicitly.

- `wowget login` explains what sync sends, then starts the browser approval
  flow. The CLI prints the verification address and short confirmation code
  so the user can also open the page manually. The browser shows the code
  and the chosen device label before approval. Enrollment stores a revocable,
  device-scoped credential without uploading the inventory. The first
  explicit sync sends the initial report.
- Web add and remove operations edit the manifest this device uses. When that
  manifest is shared with other machines (a symlink into a dotfiles
  repository, or `WOWGET_MANIFEST` pointing outside the default location),
  those edits reach the other machines once the shared file is committed or
  synced. `wowget login` detects both cases and says so before approval, and
  `wowget sync` repeats it in its summary when it changed a shared manifest.
- `wowget sync` fetches pending operations for the enrolled device, takes the
  existing write lock while inspecting and changing local state, and applies
  operations through the same command logic as a local add, remove or
  update. It reports each result and the latest eligible inventory. A
  failed sync leaves normal local commands available.
- `wowget logout` revokes the credential and clears local enrollment state.
  If the service is unreachable, local logout still works and tells the user
  how to revoke the device in the dashboard. The local manifest, cache and
  installed addons remain usable. Removing a device in the dashboard also
  removes its hosted inventory and pending operations.

### Applying web changes

The local manifest is the authority for what this machine should install.
The service keeps the last report and versioned intents for specific targets
and addons. An add or remove is an edit to the desired list. An update is a
one-time operation with the same flavor and pin behavior as local
`wowget update`. Only public GitHub and WoWInterface sources are eligible.

Each operation has a stable ID and the relevant target and addon
preconditions from the last report. The CLI compares those against the
current manifest and markers before acting. A queued update for an addon
removed locally is skipped as a conflict. A changed source, pin or target
that affects an operation also produces a conflict. An unrelated local
change does not block the operation. An already satisfied add or remove
returns a successful no-op after checking for conflicts. File ownership
checks still apply, and sync never forces a takeover.

Store an operation record locally before applying it, and record the
outcome before acknowledging it to the service. After interruption, inspect
the manifest and markers against the recorded operation and intended result,
acknowledge work already completed, and retry only what can be applied safely.
An ambiguous outcome is reported for the user to resolve locally. A locked
folder is a retryable failure. Report stable result codes and affected
public addon IDs, rather than raw error output that can contain local paths.

### Local sync summary

Every `wowget sync` ends with a compact summary grouped by target. Show
the action and outcome on each line and old and new versions when known.
Include pending or retryable failures and conflicts, and say when there
are no changes. Local diagnostics can use the same messages as normal
commands. Only bounded result codes go to the service.

```text
Classic Era
  + Questie       installed 11.4.2
  ~ TomTom        3.8.2 -> 3.8.3
  - Bagnon        removed
  ! Details       update skipped (changed locally)
  ! WeakAuras     update pending (game has files locked)

1 added, 1 updated, 1 removed, 1 conflict, 1 pending
```

Use ASCII markers and optional PowerShell terminal color for interactive
output. Redirected output and `NO_COLOR` use plain text. `--json` emits
the same outcomes as data without formatting. Keep the summary in normal
terminal scrollback with no full-screen or interactive UI and no new
rendering dependency.

[tui-cs/clet](https://github.com/tui-cs/clet) provides interactive terminal
prompts and includes a non-interactive Markdown renderer (`clet md --cat`).
That renderer is an option for richer summaries if needed later. Revisit
packaging before adopting it: the upstream README currently describes its
direct-download Windows binaries as unsigned, and wowget's normal install
must work without an extra prerequisite.

### Data sent by sync

Send a user-chosen device label, target names and flavors, public addon
identifiers, desired membership, installed versions, opaque state revisions
for sync preconditions, and sync result codes.
Use opaque device-local target IDs so a queued operation refers to a
specific target even when display names change. Keep absolute paths, raw
logs, manifests, credentials and all direct URL sources local. The service
can read the synced fields and the dashboard labels them with the device's
last report time.

Catalogue contribution is a separate per-device setting. Its default
for enrolled devices is on. During browser approval, show the setting
before the user approves the device and respect any earlier installer
opt-out. The dashboard can change the setting at any time. A device
submits public addon IDs only after an explicit sync and only when the
current setting allows it. Use a separate public request without a sync
credential or device fields. If the setting cannot be read, skip the
contribution. Changing it never affects the ability to sync.
`wowget suggest` remains an explicit account-free alternative.

Store the device credential outside the manifest, with built-in storage only
(no `Add-Type` with C# source):

- Windows: `ConvertFrom-SecureString` without a key, which encrypts with DPAPI
  for the current user, written to `<state>/credential` with a current-user
  ACL.
- macOS: the Keychain through the built-in `security add-generic-password`
  and `find-generic-password` commands, with service name `wowget`.
- Linux: `<state>/credential` with mode 0600.

Keep tokens out of URLs, logs, and command output.

## Tests and CI

- Pester 5 and PSScriptAnalyzer, installed in CI only.
- CI runs tests on Linux and Windows with the pinned PowerShell from
  `runtime.json`. The same tests run on macOS only in the `macos` job of
  `client-ci.yml`, started by hand. Tests use explicit temp directories and a fake HTTP
  layer. There are no live tests.
- Installer smoke checks run the real launchers in temp roots and verify
  `wowget --version` and help output.
- Sync tests (phase 4) cover local edits since the last report, retries after an
  interrupted acknowledgement, device revocation, partial failure,
  redaction of private fields, contribution opt-out at install and enrollment,
  normal CLI use without credentials, and sync summary output in interactive,
  redirected and JSON modes.

## Phases

Phases 0 to 3 are done: 1.0.0 is the account-free release. Next, `suggest`
moves to the suggestion queue with service phase 3b; then phase 4.

0. **Prototype**, before any port. On Windows 11 with Smart App Control
   enabled and on macOS, check the pinned runtime and its signatures, the
   real launchers (including startup time, Ctrl+C and URL argument
   quoting), dot-sourced modules, signed release verification, archive
   download and extraction, markers and JSON manifest handling. Check Code
   Integrity events on Windows and record the results.
1. **Core CLI** against a development deployment of the service (service
   phase 1): manifest, markers, installer, `url:` sources, and every command
   that resolves. It runs beside the
   Bun client with its own install root and `WOWGET_API_URL`.
2. **Search** against service phase 2. `suggest` keeps the GitHub issue flow.
3. **Account-free release**: new signed packages and installers, the switch
   from the Bun client, README and AGENTS.md updated.

### Phase 0 results (2026-11-21)

A Windows 11 machine, driven from WSL2, with Smart App Control on and enforcing
(`VerifiedAndReputablePolicyState` 1, `SmartAppControlState` On). macOS was
not tested in this run.

- **Runtime.** `PowerShell-7.6.10-win-x64.zip` (7.6.10 is the current 7.6
  tag) matched the SHA-256 in the release asset's digest and in
  `hashes.sha256`. Of its 658 files, 517 are executables and DLLs (2 `.exe`,
  515 `.dll`), and `Get-AuthenticodeSignature` reports all 517 as `Valid`
  (signers: .NET 410, Microsoft Corporation 63, Microsoft 3rd Party
  Application Component 34, Microsoft Windows 7, .NET DAC 3). The archive was
  downloaded without a Mark of the Web, as `install.ps1` will download it.
- **Launcher.** The `wowget.cmd` above, unchanged, ran `wowget.ps1`, which
  imported a module made of dot-sourced `.ps1` files. The script ran in
  `FullLanguage` mode, so Smart App Control does not put unsigned scripts
  in Constrained Language mode.
- **Download.** `Invoke-WebRequest -MaximumRedirection 0
  -SkipHttpErrorCheck` returns the 3xx response but also writes a
  non-terminating "maximum redirection count" error, so the client calls it
  with `-ErrorAction SilentlyContinue -ErrorVariable` and fails only when no
  response came back. A GitHub release asset redirected once, from
  `github.com` to `release-assets.githubusercontent.com`; a WoWInterface
  download (`cdn.wowinterface.com/downloads/getfile.php`) answered 200
  directly. A host outside the allowlist was refused before any request.
  The allowlist keeps `objects.githubusercontent.com`, GitHub's earlier
  asset host.
- **Extraction, markers, manifest.** `System.IO.Compression.ZipFile` extracted
  a 142-entry addon zip. A marker and a JSON manifest were written through
  `[IO.File]::WriteAllText` with UTF-8 without BOM and `[IO.File]::Move`, and
  read back with `ConvertFrom-Json`. `ConvertTo-Json` writes CRLF on Windows,
  so the manifest writer normalises to LF.
- **Release signature.** A zip signed with a throwaway P-256 key
  (`ECDsa.SignHash`, DER) verified with `ECDsa.VerifyHash` and the public key
  as base64 SubjectPublicKeyInfo; a different file with the same signature
  did not.
- **Code Integrity.** The `Microsoft-Windows-CodeIntegrity/Operational` log
  had no events of any id (so none of 3033, 3034, 3076, 3077, 3089, 3118,
  3119) between the start of the test and its end, which covered the
  extraction, the signature check and every launcher run.
- **Arguments.** Results through `wowget.cmd`:

  | Argument | From `cmd.exe` | From PowerShell 5.1 and 7.6 |
  |---|---|---|
  | `url:https://x.test/a%20b.zip`, unquoted or quoted | unchanged | unchanged |
  | `100%` | unchanged | unchanged |
  | `%OS%` (a defined variable), unquoted or quoted | expanded to `Windows_NT` | expanded to `Windows_NT` |
  | `a^b`, unquoted | `^` dropped | `^` dropped |
  | `"a^b"`, quoted | unchanged | `^` dropped |
  | `a?x=1&y=2`, quoted | unchanged | cut at `&`, cmd then runs `y` |

  The launcher itself does not re-expand `%` in `%*`; the expansion and the
  `^` and `&` handling come from the `cmd /c` that runs any `.cmd` file,
  which PowerShell also uses and to which it passes arguments without spaces
  unquoted. `%XX` escapes are safe unless they spell a defined variable
  between two `%`. From PowerShell, an argument with `&` or `^` survives when
  wrapped in double quotes inside single quotes
  (`'"url:https://x.test/a?x=1&y=2"'`) or after `--%`. The README written in
  phase 3 documents this for `url:` sources with query strings.
- **Ctrl+C.** Not tested: the "Terminate batch job (Y/N)?" prompt needs an
  interactive console, which this run did not have.
- **Linux.** The `linux-x64` runtime aborts at start without libicu.
  `DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1` makes it run, so `install.sh` and the
  `sh` launcher are to set it when libicu is missing.

Phases 0 to 3 are the vertical slice: feature parity with the Bun client
except the TUI, with no accounts, sync or admin interface. It also produces
the measurements the open service decisions need.

4. **Optional device sync** with `login`, `sync`, `logout`, dashboard
   integration, and catalogue contributions with a separate opt-out.

## Not in scope

- A terminal UI or desktop GUI.
- Windows PowerShell 5.1.
- Signing the scripts. Phase 0 showed that unsigned scripts run under Smart
  App Control.
- Keeping the Bun client beside the PowerShell client after the switch.
- Background sync, shared manifest tokens, or remote execution outside a
  user's explicit `wowget sync`.
