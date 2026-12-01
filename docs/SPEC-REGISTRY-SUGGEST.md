# Registry suggestions

> Written for the Bun client, when a workflow turned suggestion issues into
> registry pull requests. That workflow retired when the registry moved into the
> wowget service's database. Trimmed to what still applies: `wowget suggest`
> and the issue form, which the maintainer now reads and adds in the service's
> admin pages by hand. The service's suggestion queue will replace both
> ([SPEC-SERVICE.md](SPEC-SERVICE.md), "Phases"; the client side is in
> [SPEC-POWERSHELL.md](SPEC-POWERSHELL.md), "Commands").

## Goals

1. `wowget suggest` lists the manifest addons that are not in the registry and
   opens a prefilled GitHub issue that proposes them.
2. Contributors need a GitHub account and nothing else. The client handles no
   credentials.

An issue form needs only a signed-in browser, and the registry check derives
`flavors` and `folders` from the source, so a suggestion only has to carry a
source string and a name.

## `wowget suggest`

```
wowget suggest [name...] [--print]
```

- Reads the manifest and the registry (the same loading as `search`, with
  the cached copy or the release's snapshot as fallback).
- Considers every manifest addon, or only the named ones; an unknown name is
  a usage error. Targets play no part.
- Per addon, one status:
  - `listed`: a registry entry has the same source, compared as
    `github:<owner>/<repo>` case-insensitively and `wowi:<id>`.
  - `url`: a `url:` source, which the registry does not accept.
  - `suggested`: anything else.
- When at least one addon is `suggested`, builds the URL of a new issue on
  this repository from the `registry-addon.yml` form, with the `addons` field
  prefilled, one line per addon: `<source> <name>`.
- Opens the URL in the default browser and always prints it. `--print` and
  `--json` only print it. A browser that fails to open is a warning, not an
  error.
- A URL longer than 8,000 characters is a usage error that asks for names,
  since GitHub rejects longer ones.
- `--json` prints `{ "addons": [{ "name", "source", "status", "registryName"? }], "url": string | null, "warnings": [...] }`.

## Issue form

`.github/ISSUE_TEMPLATE/registry-addon.yml`, labelled `registry`, with a
required `addons` textarea and an optional `notes` textarea. One addon per
line: `<source>` or `<source> <name>`.

## Not in scope

- Opening pull requests from the CLI, and any token handling in the client.
- Suggesting unmanaged addons found by `reconcile`; adopt them first.
- Anonymous submissions without a GitHub account, until the suggestion queue.
