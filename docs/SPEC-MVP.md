# Core rules: flavors, zips, installs and sources

> Written for the first milestone of the Bun client and trimmed to the rules the
> PowerShell client and the wowget service still follow. Everything about Bun,
> the TOML manifest and the SQLite state is gone. [SPEC-POWERSHELL.md](SPEC-POWERSHELL.md)
> (the client) and [SPEC-SERVICE.md](SPEC-SERVICE.md) (release resolution) win
> where they differ; targets are in [SPEC-TARGETS-WINDOWS.md](SPEC-TARGETS-WINDOWS.md).

## Flavor and TOC

The client checks addon folders with these rules (`client/Wowget/Flavor.ps1`),
and the service's registry check uses the same rules (`service/src/flavor.ts`).

- Flavors: `forever`, `mainline`, `classic`, `bcc`, `wrath`, `cata`, `mists`.
- TOC suffixes that may satisfy a flavor: the flavor's own suffixes, then its
  family suffix, then none. Both `_` and `-` separators are accepted.

  | Flavor | Own suffixes | Family suffix |
  |---|---|---|
  | forever | `Forever`, `Camelot` | `Mainline` |
  | mainline | `Mainline`, `Standard` | |
  | classic | `Vanilla` | `Classic` |
  | bcc | `TBC`, `BCC` | `Classic` |
  | wrath | `Wrath`, `WOTLKC` | `Classic` |
  | cata | `Cata` | `Classic` |
  | mists | `Mists` | `Classic` |

- Interface number ranges: forever `16000..16999`, classic `11000..11999`,
  bcc `20000..29999`, wrath `30000..39999`, cata `40000..49999`,
  mists `50000..59999`, mainline `>= 100000`.
- `## Interface:` may be a comma-separated list. `## Interface-<Type>:` lines
  count as a TOC with that suffix.
- A folder supports a flavor with one of three answers: `yes` if a TOC with
  the flavor's own suffix exists. Otherwise family-suffixed and unsuffixed
  TOCs, and `## Interface-<Type>:` lines, decide by their interface lists:
  `yes` if one lists an interface in the flavor's range, `unknown` if one has
  no interface list, else `no`. A TOC whose whole stem equals the folder name
  is unsuffixed (`BigWigs_Classic/BigWigs_Classic.toc`).

## Zip handling

- Reject entries with absolute paths or `..` segments, before anything is
  written.
- After extraction into a temp directory, normalise to a set of addon folders:
  a directory is an addon folder when it directly contains a `.toc` whose full
  stem, or base name before a flavor suffix, equals the directory name. Look
  at the top level first; if the top level is a single directory that is not
  an addon folder, descend one level. Error if nothing qualifies.
- A zip holds at most 50,000 entries and unpacks to at most 1 GiB, checked
  before anything is written and again while extracting (SPEC-POWERSHELL.md,
  "Installer"). The service's registry check applies the same limits.

## Installer

The client's install steps, with markers in place of the Bun client's state
rows, are in SPEC-POWERSHELL.md, "Installer". The rules behind them:

1. Downloads go through the cache. A cached file is reused when it is a
   readable zip and matches the hash the source published, if any; a cached
   file that is not a readable zip is deleted and fetched again.
2. Extraction goes into a temp directory inside the AddOns directory, so the
   final move is a rename on the same filesystem. The temp directory is
   always removed.
3. The flavor check runs per folder unless the source named the flavor
   (`flavorVerified`): `no` fails with a clear error; `unknown` fails unless
   `--force`.
4. Ownership check: a folder that exists and does not belong to this addon
   fails unless `--force`. A forced takeover leaves the folder with one owner;
   the other addon counts it as missing.
5. Swap: each existing folder is renamed into a `.wowget-old-<random>`
   directory and the new one renamed in. If any rename fails, the old folders
   are moved back before the error is raised; a folder that cannot be moved
   back stays in the old directory, which the error names and a recovery note
   marks (SPEC-POWERSHELL.md, "Installer"). Folders of the
   previous install that are not in the new set are removed after success.

Uninstall removes the addon's folders that it still owns. Missing folders are
not an error.

## Sources

`github:owner/repo` and `wowi:<id>` are resolved by the service; `url:https://...`
by the client. Anything else is an error naming the supported forms.

### GitHub

Resolved by the service (`service/src/sources/github.ts`) with its own token.

- Releases are listed 30 a page, newest first, up to 5 pages. Drafts are
  skipped, and pre-releases unless the addon has `prerelease`. The latest
  release endpoint is not used, since it hides pre-releases.
- The newest matching release is used when it has a build for the flavor.
  Otherwise older releases are tried, up to 10, and the result carries a
  note naming the newer release that could not be used and why. When none
  works, the newest release's error is reported.
- A pin is the release's tag: found in the first page, else through
  `/releases/tags/<pin>`. A missing tag or a draft is an error.
- If the release has a `release.json` asset (the BigWigs packager's
  `{ releases: [{ filename, nolib, metadata: [{ flavor, interface }] }] }`),
  the entry whose `metadata` lists the flavor is chosen, preferring
  `nolib: false`. Its `filename` is matched to an asset by name, or after
  lower-casing and replacing runs of non-alphanumeric characters with `.`
  (GitHub rewrites some characters on upload). Such a match is
  `flavorVerified`. When the entries list flavors but not the wanted one,
  the release has no build for it (a `flavor` error).
- Without a usable `release.json`, the `.zip` assets decide, and the client
  checks the TOC files. One zip is used. Several: the first flavor hint that
  names exactly one of them wins, preferring builds that are not `nolib`
  (`flavorHints` in `github.ts`; Forever: `forever`, `camelot`; mainline:
  `mainline`, `retail`, `standard`); else a single build with libraries among `nolib` variants; else
  an error listing the asset names.
- A release without a usable zip is an error with the release URL.
- The service hitting GitHub's rate limit is a `rate_limited` error.

### WoWInterface

Resolved by the service (`service/src/sources/wowi.ts`) from
`api.mmoui.com/v3/game/WOW/filedetails/<id>.json`. WoWInterface serves only the
latest file: its version is the release id, a pin to another version is an
error, and the MD5 it publishes is checked. Never `flavorVerified`, so the
client checks the TOC files.

### URL

Resolved and downloaded by the client (`client/Wowget/UrlSource.ps1`).

- `GET` the URL with the stored `ETag` and `Last-Modified` as validators. On
  304 reuse the cached file. Otherwise the body must be a readable zip (else
  a `zip` error, nothing cached); it is saved to the cache and its validators
  stored.
- The release id is the file's SHA-256. Never `flavorVerified`.

## Commands

The behaviour the commands kept from the first milestone. Targets add a row
per (addon, target): see SPEC-TARGETS-WINDOWS.md.

| Command | Behaviour |
|---|---|
| `add <source> [--name N] [--prerelease] [--pin ID]` | Error if the name exists, or if `--prerelease` is given for a non-GitHub source, before any download. Resolve, install, then add to the manifest. If the install fails nothing is written. |
| `remove <name>` | Uninstall, then drop from the manifest. An unknown name is an error. |
| `list` | No network. For each manifest addon: name, source, installed version, and status `ok`, `missing` (folders absent on disk) or `not installed`. |
| `outdated` | Resolve each addon and compare the release id with the installed one. Report `current`, `outdated` (with both versions), `not installed`, `missing`, or `error` (with the message, and keep going). |
| `update [name...]` | Install when the release differs or folders are missing; no names means all. Pinned addons update only to the pin. Report per addon `current`, `updated`, `installed`, `repaired` (same release reinstalled over missing folders) or `error`. |
| `install` | Install every manifest addon that is not installed, and reinstall those with missing folders (`repaired`, or `updated` if the release changed). Skip the rest. |

Exit code 0 on success, 1 on any error, 2 on usage errors (including an empty
`--path` or `--manifest`). `--json` prints the result object, or on failure
`{"error": {"code", "message"}}`, as the only output on stdout; otherwise a
compact aligned table or one line per addon. Unexpected errors print the stack
only with `--verbose`.
