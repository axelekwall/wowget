# wowget

A small command-line addon manager for World of Warcraft on Windows, macOS and
Linux. Keeps your addon list in a plain JSON manifest, installs from open
sources (GitHub releases, WoWInterface, direct URLs) and updates them in place.
No CurseForge client, no ads, no account.

wowget is a set of PowerShell scripts. The installer puts a private copy of
Microsoft's PowerShell 7 next to them, so there is nothing to install first and
no executable built by this project. That is what lets it run on Windows 11
with Smart App Control on.

The specs describe each part. Current:
[docs/SPEC-POWERSHELL.md](docs/SPEC-POWERSHELL.md) for the client and
[docs/SPEC-SERVICE.md](docs/SPEC-SERVICE.md) for the wowget service. History,
written for the earlier Bun client and still the base for behaviour the
current specs do not change: [docs/SPEC-MVP.md](docs/SPEC-MVP.md),
[docs/SPEC-TARGETS-WINDOWS.md](docs/SPEC-TARGETS-WINDOWS.md),
[docs/SPEC-SEARCH.md](docs/SPEC-SEARCH.md),
[docs/SPEC-REGISTRY-SUGGEST.md](docs/SPEC-REGISTRY-SUGGEST.md) and
[docs/SPEC-TUI.md](docs/SPEC-TUI.md). [docs/PLAN.md](docs/PLAN.md) is the
original plan and the decisions behind it.

## Install

Windows (PowerShell):

```powershell
irm https://github.com/axelekwall/wowget/releases/latest/download/install.ps1 | iex
```

macOS and Linux:

```sh
curl -fsSL https://github.com/axelekwall/wowget/releases/latest/download/install.sh | sh
```

Supported: 64-bit Windows, macOS on Apple silicon and Intel, Linux on x64 and
arm64. `install.sh` needs `curl`, `unzip`, `tar` and `openssl`. `install.ps1`
runs in the Windows PowerShell that ships with Windows.

The installer:

1. Picks the latest release (asks the wowget service, then GitHub).
2. Downloads `wowget-<version>.zip` and its signature from this repository's
   GitHub release and verifies the signature with the release public key
   built into the installer. A zip that does not verify installs nothing.
3. Reads the pinned PowerShell version from the zip, downloads that
   PowerShell archive from Microsoft's GitHub release and checks its SHA-256.
4. Puts both under the install root and writes a `wowget` launcher:
   `%LOCALAPPDATA%\wowget\bin\wowget.cmd`, added to your user `PATH`, on
   Windows; `~/.local/bin/wowget` on macOS and Linux, with a note when
   `~/.local/bin` is not on your `PATH`.
5. Runs `wowget --version` through the launcher.

The first install downloads about 110 MB on Windows and 70 MB on macOS, mostly
PowerShell. Updates that keep the same PowerShell version download only the
wowget zip, a few hundred KB.

Installer settings, as environment variables:

| Variable | Effect |
|---|---|
| `WOWGET_VERSION` | install this version, such as `1.0.0`, instead of the latest |
| `WOWGET_INSTALL_DIR` | install root (default `%LOCALAPPDATA%\wowget` on Windows, `$XDG_DATA_HOME/wowget` or `~/.local/share/wowget` on macOS and Linux) |
| `WOWGET_SKIP_PATH=1` | leave `PATH` alone |

The install root holds `runtime/<version>` (PowerShell), `app/<version>`
(wowget) and a `current` file that names the two the launcher runs. The
PowerShell copy is private to wowget; a PowerShell you installed yourself is
not used or changed.

On Linux without libicu, the installer and the launcher run PowerShell with
`DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1`, and the installer says so.

To upgrade later, run `wowget self-update`. It asks the wowget service (or
GitHub) for the latest version, downloads that release from GitHub, verifies
its signature, downloads a new PowerShell version when the release pins one,
checks that the new version starts, and then switches to it. A failure before
the switch leaves the installed version as it was. `wowget self-update --check`
only reports whether a newer release exists; `--force` reinstalls the latest
release even when it is not newer. Running the installer again also upgrades.

Then:

```sh
wowget init                       # finds your World of Warcraft installs
wowget search questie             # find an addon
wowget add questie                # installs on every target
wowget list
```

### Coming from an earlier version

Versions before 1.0 were a single compiled binary. Their `wowget self-update`
looks for a binary in the latest release, which no longer has one, so it
cannot move to this version. Run the installer above instead. On Windows it
removes the old `wowget.exe`, `wowget.exe.old` and leftover update files from
the install directory; on macOS and Linux the launcher replaces the old binary
at `~/.local/bin/wowget`. If you had set `WOWGET_INSTALL_DIR` for the old
binary, note that it now names the install root, and the installer removes an
old binary found directly in it. To start from a clean slate instead, run the
uninstaller (see [Uninstall](#uninstall)) first; it removes the earlier
version too.

This version does not carry over the old version's state: it reads neither
`wowget.toml` nor the state database (`state.db`). To pick up the addons the
old version installed, run:

```sh
wowget init                # find your game's targets and write wowget.json
wowget reconcile --adopt   # add the installed addons it recognises and update them
```

`reconcile --adopt` recognises addons from the registry's folder lists and the
fields in their TOC files, adds them to the manifest and installs their latest
release over them. Add `url:` sources, pins and anything it does not recognise
again with `wowget add` and `wowget pin`. Afterwards the old `wowget.toml` can
be deleted. Rollback history is not carried over.

The terminal UI (`wowget tui`) is gone. Every other command is still here,
with the same names and flags. `search --limit` is now at most 50,
`search --refresh` does nothing, and `GITHUB_TOKEN` and `WOWGET_REGISTRY_URL`
are no longer read.

## Uninstall

One uninstaller removes this version and the earlier single-binary versions.

Windows (PowerShell):

```powershell
irm https://github.com/axelekwall/wowget/releases/latest/download/uninstall.ps1 | iex
```

macOS and Linux:

```sh
curl -fsSL https://github.com/axelekwall/wowget/releases/latest/download/uninstall.sh | sh
```

It removes:

- this version's launcher (`wowget.cmd` on Windows, `~/.local/bin/wowget`
  elsewhere), the app and PowerShell runtime under the install root (see
  [Install](#install)), and on Windows the `bin` entry on your user PATH;
- an earlier version's `wowget.exe` and its update leftovers on Windows, or
  its `~/.local/bin/wowget` binary on macOS and Linux, and its `state.db`;
- the state and cache directories of both, including downloaded zips.

It keeps:

- **Your addons.** They stay installed and keep working. To remove them too,
  run `wowget remove <name>` for each before uninstalling, or delete their
  folders from `Interface/AddOns`. The `.wowget.json` marker files in their
  folders do nothing without wowget.
- **Your manifest** (`wowget.json`, and `wowget.toml` from an earlier
  version), so a reinstall can pick up where you left off. To delete it as
  well, set `WOWGET_REMOVE_MANIFEST=1` (shown below). A manifest linked from a
  dotfiles repository loses only the link.

```sh
curl -fsSL https://github.com/axelekwall/wowget/releases/latest/download/uninstall.sh | WOWGET_REMOVE_MANIFEST=1 sh
```

```powershell
$env:WOWGET_REMOVE_MANIFEST = '1'; irm https://github.com/axelekwall/wowget/releases/latest/download/uninstall.ps1 | iex
```

If you had set `WOWGET_STATE_DIR`, `WOWGET_CACHE_DIR` or `WOWGET_MANIFEST` for
wowget, set them the same way for the uninstaller. Since such a directory may
hold other things, it deletes only the files wowget writes in a
`WOWGET_STATE_DIR` and leaves a `WOWGET_CACHE_DIR` for you to delete. It finds
an install root moved with `WOWGET_INSTALL_DIR` through the launcher, so that
one need not be set again.

## Usage

```
wowget init                                   # one target per installed WoW version (forever, era, classic, retail)
wowget init --path DIR --flavor classic --name era   # or a single AddOns directory
wowget target list                            # targets and whether their AddOns directories exist
wowget target add retail --path DIR --flavor mainline
wowget target add retail --folder _retail_ --flavor mainline   # the version folder in the game directory
wowget target remove retail                   # uninstall everything on it and drop it
wowget target portable [name...]              # rewrite path targets as version folders
wowget search map [--github]                  # search the addon registry and WoWInterface (and GitHub)
wowget add questie                            # install a registry addon by name
wowget add github:Questie/Questie             # install on every target and add to the manifest
wowget add github:Questie/Questie -t era      # install on some targets only
wowget add wowi:7032 --name TomTom            # install from WoWInterface by addon ID
wowget add "url:https://example.com/Foo.zip" --name Foo
wowget list                                   # what is installed, per target (no network)
wowget outdated                               # check for newer releases
wowget update [name...]                       # install newer releases
wowget install                                # install manifest addons not yet installed
wowget pin Questie [v11.2.0]                  # freeze an addon at its installed or a given release
wowget unpin Questie                          # remove the pin
wowget rollback Questie                       # reinstall the previous release from the cache
wowget reconcile [--adopt]                    # find hand-installed addons and optionally adopt them
wowget doctor [--clean]                       # check targets, markers, TOC interfaces and cache health
wowget suggest [name...] [--print]            # propose manifest addons missing from the registry
wowget self-update [--check]                  # upgrade wowget itself to the latest release
wowget remove Questie -t era                  # remove from one target, keep the others
wowget remove Questie
```

`wowget --help` lists the commands and options. `wowget` without arguments
prints the same help.

`add wowi:<id>` without `--name` takes the name of the registry entry with
that source, else `wowi-<id>`. `add github:<owner>/<repo>` defaults to the
repository name, and `add url:...` to the file name without `.zip`.

### Search

`search` asks the wowget service, which searches three places, and prints
source strings that `add` accepts:

- the **addon registry**, a checked list of over 100 well-known addons kept in
  [registry/addons.toml](registry/addons.toml);
- the **WoWInterface catalogue**, which the service refreshes daily;
- **GitHub** repositories tagged `wow-addon`, only with `--github`.

Results are filtered on the flavors of your targets (`-t` narrows it,
`--flavor` replaces it, `--all-flavors` turns it off). Registry results list
the flavors they are known to install on. WoWInterface results list what their
authors claim, with `?` after a flavor that is not known, such as Forever,
which WoWInterface has no marker for. GitHub results show `?`, since nothing
about their releases is checked. A `*` column marks results already in your
manifest. `--limit` sets the number of results, 20 by default and at most 50.
`--refresh` is accepted and does nothing, since the catalogue lives on the
service.

Registry addons can be added by name or alias, `wowget add questie`. The
registry also lists the folders each addon installs, which `reconcile` uses to
recognise addons installed by hand. A daily check keeps each entry's flavors
and folders in line with what its source installs, and disables an entry whose
source installs on no flavor until it does again. wowget fetches the registry
from the service and keeps a copy in the cache; without the service it uses
that copy, or the snapshot that ships in each release, and says so.

### Suggesting addons for the registry

`wowget suggest` lists the addons in your manifest that the registry does not
have and opens a prefilled GitHub issue that proposes them (`--print` only
prints its URL). Submitting it needs a GitHub account and nothing else: a
workflow checks every suggested source on each flavor, the same way the
registry check does, and opens a pull request with the ones that install. The
issue can also be filled in by hand, one `<source> [name]` per line. See
[docs/SPEC-REGISTRY-SUGGEST.md](docs/SPEC-REGISTRY-SUGGEST.md).

### Targets

A target is a named AddOns directory with a flavor. The manifest lists them
under `targets`; an addon is on every target unless its entry has a `targets`
list:

```json
{
  "version": 1,
  "targets": {
    "forever": { "path": "/Applications/World of Warcraft/_forever_/Interface/AddOns", "flavor": "forever" },
    "era": { "path": "/Applications/World of Warcraft/_classic_era_/Interface/AddOns", "flavor": "classic" }
  },
  "addons": [
    { "name": "Questie", "source": "github:Questie/Questie", "targets": ["era"] },
    { "name": "Foo", "source": "url:https://example.com/Foo.zip", "pin": "3f2a…" },
    { "name": "Bar", "source": "github:owner/bar", "prerelease": true }
  ]
}
```

`targets`, `pin` and `prerelease` are optional on an addon. Addon names are
unique regardless of case. The manifest is plain JSON without comments, and an
unknown key is an error that names it. wowget rewrites the whole file when it
changes it.

A target can name a version folder instead of a path. Its AddOns directory
is then found in the game directory of whichever machine runs wowget, so the
same manifest works on a Mac and a Windows PC:

```json
"era": { "folder": "_classic_era_", "flavor": "classic" }
```

A folder target whose folder is not on this machine is skipped, with a note
on stderr; naming it with `-t` is an error. An addon added without `-t` stays
on every target, so `wowget install` on the other machine installs it there.
`wowget init --portable` writes folder targets for the installs it finds in
the default location or in `WOWGET_GAME_DIR`; plain `init` writes paths.

To convert an existing manifest, run `wowget target portable`. It rewrites
each `path` target whose path is `<game dir>/<version folder>/Interface/AddOns`
as a folder target, where that finds the same AddOns directory on this machine,
and says why it left any other target as it was. `wowget doctor` lists the
targets it would convert.

#### Sharing the manifest between machines

Keep `wowget.json` with folder targets in a dotfiles repository and link it
to the manifest location on each machine (wowget writes through the link),
or point `WOWGET_MANIFEST` at it. The cache stays per machine, and what is
installed is recorded in the addon folders themselves. After pulling a changed
manifest, run `wowget install` to install the new addons. Removing an addon
uninstalls it only on the machine that ran `wowget remove`. On the others its
folders stay; `wowget doctor` reports them as orphaned, and
`wowget remove <name> -t <target>` deletes them.

`init` without `--path` scans the game directory for `_forever_`,
`_classic_era_`, `_classic_` and `_retail_` and adds a target for each one that
holds a game. It tries `/Applications/World of Warcraft` on macOS, and
`%PROGRAMFILES(X86)%\World of Warcraft` then `%PROGRAMFILES%\World of Warcraft`
on Windows, using the first that has an install. Linux has no default; pass
`--game-dir`, which (like `WOWGET_GAME_DIR`) replaces the list.

Flavors are `forever`, `mainline` (retail), `classic` (Classic Era), `bcc`,
`wrath`, `cata` and `mists`. `init` gives `_classic_` the flavor of the
current progressive Classic expansion.

`search`, `add`, `remove`, `list`, `outdated`, `update`, `install`,
`rollback`, `reconcile` and `doctor` act on every target unless filtered with
`--target <name>` (`-t`), which can be repeated. `add -t` writes the chosen
targets to the entry; `remove -t` uninstalls from those targets and removes
them from the entry, removing the entry when none are left.

### Installed addons

wowget writes a `.wowget.json` marker into every addon folder it installs,
naming the addon, its source, the release and all the folders of that install.
`list` reads these markers and needs no network. Folders without a marker are
not managed: `update` and `remove` never touch them, and `reconcile` lists
them. `reconcile` matches them to sources through the registry's folder lists
and the IDs in their TOC files, and `reconcile --adopt` installs the latest
release over the matched folders and adds them to the manifest. Folders whose
name starts with `Blizzard_` are ignored. WoW ignores the marker files.

### Options

`add` also takes `--prerelease` (GitHub sources only) and `--pin <release>`.
`search` takes `--flavor`, `--all-flavors`, `--github` and `--limit <n>`.
Global flags:

| Flag | Effect |
|---|---|
| `--manifest <path>` | use this manifest file |
| `--json` | print the result as JSON instead of a table; errors become `{ "error": { "code", "message" } }` |
| `--force` | install over unmanaged folders and folders another addon owns, and over a flavor check that cannot decide; with `self-update`, reinstall the latest release |
| `--verbose` | show every progress step, and stack traces on errors |
| `-h`, `--help` | show the help |
| `--version` | show the version |

Progress, notes and warnings go to stderr, so `--json` output on stdout stays
parseable. Exit codes: `0` success, `1` an error, a failed addon or a `doctor`
issue, `2` a usage error.

Every command except `list` and `target list` takes a lock in the state
directory, so two wowget processes never install at once. A second one waits up to 10 seconds,
then fails with a `locked` error.

### Locations

| Platform | Manifest | State | Cache |
|---|---|---|---|
| Windows | `%APPDATA%\wowget\wowget.json` | `%LOCALAPPDATA%\wowget\state` | `%LOCALAPPDATA%\wowget\cache` |
| macOS | `~/.config/wowget/wowget.json` | `~/Library/Application Support/wowget` | `~/Library/Caches/wowget` |
| Linux | `$XDG_CONFIG_HOME/wowget/wowget.json` | `$XDG_STATE_HOME/wowget` | `$XDG_CACHE_HOME/wowget` |

On Linux the XDG variables default to `~/.config`, `~/.local/state` and
`~/.cache`. `WOWGET_MANIFEST`, `WOWGET_STATE_DIR` and `WOWGET_CACHE_DIR`
override these on every platform, and `WOWGET_GAME_DIR` the game directory.
The cache holds downloaded zips, which `rollback` reinstalls from;
`doctor --clean` removes the ones no installed addon needs.

### The wowget service

wowget looks up releases, search results and the addon registry through the
wowget service at `https://wowget.axelekwall.se`. It downloads addon zips
itself, straight from GitHub or WoWInterface, and only from those hosts over
HTTPS, and checks the SHA-256 or MD5 the service returns.

What the service receives:

- for `github:` and `wowi:` addons: the source, the flavor of the target, and
  the `prerelease` flag and pin;
- for `search`: the query, the flavors to filter on, `--github` and `--limit`;
- requests for the registry and the latest wowget version.

Every request carries a `User-Agent` of `wowget/<version> (<os>-<arch>)`, and
none carries an account or device identifier. Your manifest, paths, target
names and `url:` sources are not sent; `url:` addons are downloaded directly.
The service does not build a per-user inventory from these requests. Its
application logs leave out IP addresses, and its rate limits use a salted hash of the IP
address that changes daily.

When the service cannot be reached, `github:` and `wowi:` lookups and `search`
fail with a `network` error. `list`, `remove`, `doctor`, `url:` addons,
`pin` with an explicit release and `reconcile` without `--adopt` keep working.

The service code is in [service/](service/). To use your own deployment, set
`WOWGET_API_URL` to its address, for the installers and for wowget.
`WOWGET_API_URL=off` makes wowget use only the registry snapshot and fail every
lookup that needs the service.

### Windows

Windows locks the files of a running game, so close World of Warcraft before
`update`, `install`, `remove` or `target remove`. A folder that is in use fails
with a `locked` error; an update that hits one restores the previous version.

`wowget` on Windows is a `.cmd` launcher, so `cmd.exe` parses its arguments
first. This matters for `url:` sources with a query string or other special
characters: `&` ends the command, `^` is dropped, and `%NAME%` is replaced
when `NAME` is a defined environment variable, even inside quotes. From
`cmd.exe`, put the source in double quotes. From PowerShell, wrap the
double-quoted source in single quotes, or put `--%` before the arguments:

```powershell
wowget add '"url:https://example.com/get?id=1&file=Foo.zip"' --name Foo
```

## Development

[AGENTS.md](AGENTS.md) describes the repository layout, the commands to run
the client and service tests, and how changes and releases work. Releases are
cut automatically from Conventional Commit titles on `main`.

## License

MIT, see [LICENSE](LICENSE).

The installers download PowerShell from Microsoft's GitHub release. It is MIT
licensed and carries its own notices in its archive. Each release lists this
in `THIRD-PARTY-NOTICES.txt`.
