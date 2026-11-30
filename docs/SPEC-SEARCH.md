# Search and the registry

> Written for the Bun client, which searched on the device and kept the registry
> in a TOML file in this repository. Trimmed to the rules that still apply:
> search runs on the wowget service ([SPEC-SERVICE.md](SPEC-SERVICE.md),
> "API"), the registry lives in its database and is edited in its
> admin pages (SPEC-SERVICE.md, "Registry and suggestions"), and the client's
> side is in [SPEC-POWERSHELL.md](SPEC-POWERSHELL.md), "Commands". Those specs
> win where they differ.

## Goals

1. `wowget search <query>` finds addons and prints source strings that
   `wowget add` accepts as they are.
2. The best-known addons, most of which are only on GitHub, rank first and
   carry checked flavor support.
3. `wowget add questie` works for registry addons without the user looking up
   the source.

## Data sources

| Source | Endpoint | Used by |
|---|---|---|
| Registry | the service's D1 database, served as `/v1/registry` | search, bare-name `add`, `reconcile`, `suggest` |
| WoWInterface | `https://api.mmoui.com/v3/game/WOW/filelist.json`, about 8,300 entries, imported daily | search |
| GitHub | `https://api.github.com/search/repositories`: the query with topic `wow-addon`, no forks or archived repositories, by stars, with the service's token | `search --github` |

WoWInterface catalogue fields used: `UID`, `UIName`, `UIAuthorName`,
`UIVersion`, `UIDate` (ms epoch), `UIDownloadTotal`, `UIDownloadMonthly`,
`UICompatibility` (`[{ version, name }]`, author-maintained), `UIDir` (the
folders the zip installs), `UIFileInfoURL`.

## Registry entries

Each entry, as `/v1/registry` returns it:

- `name`: display name, unique case-insensitively across names and aliases.
  It is also the default manifest name on bare-name `add`, so it must be a
  valid addon name.
- `source`: a `github:` or `wowi:` source. One source per entry.
- `flavors`: flavors `wowget add` installs on, without `--force`. For GitHub
  that can be an older release when the newest has no build for the flavor.
  Set by the registry check.
- `folders`: the addon folders those installs produce, across all listed
  flavors. Used by `reconcile` and for de-duplicating WoWInterface rows. Set
  by the registry check.
- `aliases`: other names a user might type. Compared after normalisation.
- `description`: optional, one line.
- `disabled`: a one-line reason, or `null`. The registry check disables an
  entry that installs on no flavor; `flavors` and `folders` keep their last
  checked values. Search leaves a disabled entry out (along with the
  WoWInterface and GitHub rows it de-duplicates), and so does `reconcile`;
  bare-name `add` refuses it with the reason. The entry still counts as
  listed for `suggest` ([SPEC-REGISTRY-SUGGEST.md](SPEC-REGISTRY-SUGGEST.md)),
  so it is not proposed again.

Unknown fields are ignored by the client, so older clients keep working when
the format grows. The client keeps the last registry in its cache and falls
back to it, or to the snapshot in the release, when the service cannot be
reached, with a warning.

## WoWInterface flavor mapping

`UICompatibility[].version` is a patch number. Map by major version:

| Major | Flavor |
|---|---|
| 1 | `classic` |
| 2 | `bcc` |
| 3 | `wrath` |
| 4 | `cata` |
| 5 | `mists` |
| 6 and up | `mainline` |

Forever has no known mapping (see "Open questions"), so every WoWInterface
entry is `unknown` for `forever`. The data is author-maintained and often
stale, so the mapping only filters and labels results; it is never treated as
verified.

## `wowget search`

```
wowget search <query...> [-t <target>]... [--flavor <flavor>] [--all-flavors]
                         [--github] [--limit <n>]
```

- The query is the remaining words joined by spaces. An empty query is a
  usage error.
- Flavor filter: `--flavor` if given; else the flavors of the `-t` targets;
  else the flavors of every manifest target; else none (no manifest or no
  targets). `--all-flavors` turns the filter off. A row passes when any of
  its flavors is in the filter set or its support for one of them is
  `unknown`.
- Sources: registry and WoWInterface always; GitHub only with `--github`,
  because of its rate limit.
- `--limit` defaults to 20, at most 50.
- Works without a manifest or targets. Reads the manifest only for targets
  and to mark rows that are already in it.

### Matching and ranking

Normalise text by lower-casing and removing everything except letters and
digits. Each row gets a match tier against the normalised query, using its
name, its aliases (registry) and its folder names:

1. exact match
2. prefix match
3. substring match
4. every query word (split on whitespace, then normalised) is a substring

A row that matches on folder names only ranks half a tier below the same match
on its name or an alias, so an addon named after the query comes before one
that merely ships a folder with that name. GitHub rows that match none of
these were matched by GitHub on their description or topics; they are kept
after every other match. Other rows with no tier are dropped. Sort by tier,
then source (registry, WoWInterface, GitHub), then registry rank, then
popularity (WoWInterface monthly downloads, GitHub stars), then name.

### De-duplication

- A WoWInterface row whose `wowi:<UID>` is a registry entry's source is
  dropped.
- A WoWInterface row whose `UIDir` set equals a registry entry's `folders`
  set (case-insensitive) is dropped; the registry entry wins.
- A GitHub row whose `github:<owner>/<repo>` is a registry entry's source is
  dropped.

### Output

Table columns: name, source, flavors (`?` marks unknown), popularity, last
updated, and `*` when the source is already in the manifest. GitHub rows show
`?` for flavors because nothing about their releases is fetched during search.

`--json` (the global flag) prints `{ "results": [...], "flavors": [...], "warnings": [...] }`.
`flavors` is the filter that was applied, or `null`; `warnings` lists sources
that failed or are stale. Each result:

```json
{
  "name": "Questie",
  "source": "github:Questie/Questie",
  "origin": "registry",
  "flavors": { "classic": "yes", "forever": "yes" },
  "description": "Quest helper for Classic",
  "downloadsMonthly": null,
  "stars": null,
  "updatedAt": null,
  "url": "https://github.com/Questie/Questie",
  "inManifest": true
}
```

## Bare-name `add`

`wowget add <name>` where the argument has no `:`:

1. Look it up in the registry by normalised name or alias. On a match, use
   the entry's `source`, and its `name` as the manifest name unless `--name`
   is given. Print the resolved source.
2. Otherwise fail with a `source` error that suggests
   `wowget search <name>`.

The manifest always stores the full source string, never the bare name, so a
registry change cannot alter an installed addon.

## Not in scope

- **CurseForge.** The website returns a Cloudflare interactive challenge to
  non-browser clients, including for `robots.txt`, and the download endpoint
  needs a file id that only the page or the API provides. The 3rd-party API
  terms forbid products that compete with CurseForge, caching API data and
  sharing a key (sections 2.2 and 3.1), and authors can opt out of
  third-party distribution. A CurseForge CDN URL still works through `url:`,
  but it names one version and never shows as outdated.
- **Wago.** Its API returns 401 without a developer key, and there is no
  documented search endpoint.
- **Tukui.** `api.tukui.org/v1/addons` is open but lists a handful of addons,
  and wowget has no `tukui:` source to install them. The registry covers
  ElvUI if one of the existing sources can install it; add a `tukui:` source
  only if the registry check shows none can.
- Categories, screenshots, descriptions beyond one line, and any interactive
  UI.

## Open questions

- How WoWInterface marks Forever in `UICompatibility`, if it does. Check
  against an addon known to support Forever, then add the mapping.
