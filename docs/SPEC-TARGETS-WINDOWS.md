# Targets and Windows

> Written for the Bun client and trimmed to what the PowerShell client still
> does. The manifest is JSON now ([SPEC-POWERSHELL.md](SPEC-POWERSHELL.md),
> "Manifest"), state lives in marker files instead of a database, and the
> locations are in SPEC-POWERSHELL.md, "Locations". SPEC-POWERSHELL.md wins
> where the two differ.

## Goals

1. One manifest manages several WoW installs (Forever, Classic Era, retail,
   the progressive Classic line) side by side.
2. Every command works on all targets by default and can be filtered with a
   repeatable `--target` flag.
3. The tool runs on Windows, macOS and Linux with sensible default locations
   and game-directory detection on Windows and macOS.

## Targets

- `targets` is an object of named targets. Names: `[a-z0-9][a-z0-9_-]*`,
  unique, case-sensitive, compared as written. At least one target is
  required for every command except `init`, `target add` and `target list`.
- Each target has `flavor` and exactly one of:
  - `path`: the AddOns directory, absolute, kept verbatim;
  - `folder`: a version folder in the game directory, such as `_classic_era_`
    (see "Folder targets"). One folder name: letters, digits, `_`, `-` and
    `.`, not `.` or `..`.
- An addon has an optional `targets` array of target names; absent means
  every target. Unknown names are a manifest error naming the addon and the
  target. An empty array is an error. `pin` and `prerelease` apply on every
  target the addon is on.

### Folder targets

A `folder` target keeps machine-specific paths out of the manifest, so one
manifest can be shared between machines, for example through a dotfiles
repository, when the game is installed in a different place on each:

```json
"era": { "folder": "_classic_era_", "flavor": "classic" }
```

- Its AddOns directory is `<game dir>/<folder>/Interface/AddOns`, where the
  game dir is the first of the game directory candidates (see "Game directory
  detection"; `WOWGET_GAME_DIR` replaces the list) that has a `<folder>`
  directory. It is located on every run; nothing about it is stored.
- A folder target whose folder is in none of the candidates is **not on this
  machine**. Commands that act on every target skip it and emit a
  `target:absent` event, which the CLI prints to stderr. Naming it with
  `--target` on a command that works on the target's files (`add`, `list`,
  `outdated`, `update`, `install`, `rollback`, `reconcile`, `doctor`) is a
  `not_found` error, as is such a command where no selected target is on this machine.
- `add` without `--target` writes no `targets` list, so the addon stays on
  every target, also those not on this machine; `install` there picks it up.
- Two targets must not use the same AddOns directory (compared
  case-insensitively on macOS and Windows, and on every run after following
  symlinks and junctions), since each target's folders are owned through
  their markers. `target add` refuses a target that would, including where a
  folder target not on this machine would resolve. A folder target is
  located on every run, so this can still happen later (a version folder is
  deleted, `WOWGET_GAME_DIR` changes): every command that loads targets, and
  `remove`, then fails with a `manifest` error naming both targets. `target
  list`, `target remove` and `target portable` still run, to fix it.
- `init --portable` scans the default candidates (or `WOWGET_GAME_DIR`) and
  writes folder targets. Without it `init` writes `path` targets.
  `--portable` is a usage error with `--game-dir` or `--path`, since a later
  run would not look in that directory. A detected folder that an earlier
  candidate also has is written as a `path`, so it cannot resolve to the
  other directory later.
- `target portable [name...]` converts existing `path` targets (all of them by
  default). A target is converted only when its path, resolved, is
  `<game dir>/<folder>/Interface/AddOns` and a folder target `<folder>` would
  locate that same directory on this machine, with no other target having that
  folder (compared case-insensitively). The conversion therefore changes no
  directory here. Every target left as it was is reported with the reason. A
  named target that is unknown is a `usage` error.
- `doctor` reports each target `target portable` would convert as a hint
  (`hints` in the result, kind `portable_target`). Hints are not issues and do
  not change the exit code.

## Commands

Every command takes the manifest and an optional target filter. Unknown filter
names are a `usage` error listing the valid names. With no filter, the command
runs on every target.

| Command | Behaviour |
|---|---|
| `init [--path P --flavor F --name N] [--game-dir D] [--portable]` | Without `--path`: scan the game directory and add a target for every version folder found (see detection). Error if none found. With `--path`: add exactly one target named `N` (default: the flavor name). Error if the manifest exists. Creates missing `Interface/AddOns` directories. Reports the targets added. |
| `target list` | Name, flavor, folder, path (null for a folder target not on this machine), and whether the path exists. |
| `target add <name> (--path P \| --folder D) --flavor F` | Adds a target; creates the AddOns directory if missing. A folder target not on this machine is added all the same. Refuses a path or folder another target already has. |
| `target portable [name...]` | Rewrites `path` targets as `folder` targets where that locates the same directory here (see "Folder targets"). Reports converted and skipped targets. |
| `target remove <name>` | Uninstalls every addon on it, removes the target, drops the name from addon `targets` lists, removes addons left with no targets. Reports everything removed. |
| `add <source> [--name N] [--target T]...` | Installs into the chosen targets (default all). Writes `targets` only when a subset. The first target that fails stops the rest, the installs done in this call are rolled back, and nothing is written. |
| `remove <name> [--target T]...` | No filter: uninstall on every target and drop the entry. With a filter: uninstall on those targets and remove them from the addon's `targets` (writing the full remaining list, since "absent" means all). If every target is removed, the entry is removed. |
| `list [--target T]...` | One row per (addon, target) the addon belongs to, sorted by addon name then target name: name, target, version, status, source. No network. |
| `outdated`, `update [name...]`, `install` | One row per (addon, target), each with its own status and error. Targets of the same flavor share one lookup. A `url:` source serves one file whatever the flavor, so all its targets share one download rather than racing onto the same cache file. |

A command that changes several targets, or targets and the manifest, changes
all of them or none: SPEC-POWERSHELL.md, "Installer".

Result objects carry `target` on every row. `--json` keeps the same shape with
rows in an array. `-t` is short for `--target`; which commands take it is in
the README and `wowget --help`.

## Game directory detection

Candidates:

- macOS: `/Applications/World of Warcraft`
- Windows: `%PROGRAMFILES(X86)%\World of Warcraft`, `%PROGRAMFILES%\World of Warcraft`
- Linux: none (use `--game-dir`)
- `WOWGET_GAME_DIR` and `init --game-dir` replace the list.

Version folders and their default target names and flavors:

| Folder | Target name | Flavor |
|---|---|---|
| `_forever_` | `forever` | `forever` |
| `_classic_era_` | `era` | `classic` |
| `_classic_` | `classic` | the current progressive Classic flavor, one constant in `client/Wowget/Paths.ps1` |
| `_retail_` | `retail` | `mainline` |

A folder counts when it contains `World of Warcraft.app`,
`World of Warcraft Classic.app`, `Wow.exe`, `WowClassic.exe` or a `.flavor.info`
file. `_classic_beta_`, `_ptr_` and similar are ignored.

## Locked files

On Windows, renaming or deleting a folder with open files fails. In the
installer swap and in uninstall, such a failure becomes a `locked` error whose
message says the folder is in use and to close World of Warcraft, after the
normal rollback.
