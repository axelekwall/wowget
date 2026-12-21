# wowget service

The server side of the PowerShell client ([SPEC-POWERSHELL.md](SPEC-POWERSHELL.md)).
Public endpoints resolve releases, search, serve the registry and accept addon
suggestions. The public web catalogue uses the same search. An optional
signed-in dashboard shows the last reported inventory for each device and
queues changes for its next explicit sync. A separate private admin interface
manages the registry and suggestion queue. The reasons are in [PLAN.md](PLAN.md),
"Decisions (2026-11-20)".

Built and deployed (phases 0 to 3a, see "Phases"): `/v1/version`,
`/v1/registry`, `/v1/resolve` and `/v1/search`, the scheduled catalogue import
and registry check, and the admin pages for the registry and the audit log with
`/admin/api/version`. Not built: the suggestion queue, the Service page and the
public web catalogue (3b), and accounts, the dashboard, device sync and
discovery (phase 4). The sections that describe them say so.

## Goals

1. Public web search and the normal CLI workflow work without an account.
   Search and resolution receive only their request inputs. The public API
   does not build a per-user inventory from those requests.
2. The optional dashboard uses passkey accounts without email or phone
   collection. Only enrolled devices upload the limited data needed for
   dashboard and sync.
3. Automatic public addon discovery defaults on for enrolled devices,
   with a separate opt-out disclosed during installation and enrollment.
   Public catalogue entries show verified public addon metadata.
4. One maintainer runs the service on Cloudflare, on Workers Paid. Aggregate
   counters show usage against the plan's included quotas.
5. Anyone can run their own copy from this repository (`WOWGET_API_URL`).

## Platform

- Cloudflare Workers, TypeScript, in `service/` in this repository, deployed
  with the `cf` CLI from `service/cloudflare.config.ts`.
- **One origin**, `https://wowget.aews.dev`, the default
  `WOWGET_API_URL` of upstream's client releases. The service's earlier
  domains, `wowget.oaew.dev` and `wowget.axelekwall.se`, serve the same Worker
  for clients and installers released before each move; they stay until those
  are no longer in use. The Worker answers it as a Workers Custom Domain on the
  maintainer's zone, and routes by path: the API under `/v1`, the public web
  catalogue and dashboard at the root, the admin interface under `/admin`.
  One origin keeps dashboard cookies, the passkey relying party and device
  approval free of CORS. The `workers.dev` URL is turned off in production.
- **D1** (SQLite) for the registry, search index and release cache, and from
  3b the suggestions. The optional dashboard (phase 4) also uses D1 for accounts, credentials,
  devices, last reports and pending operations. D1 has no interactive
  transactions: claim and acknowledge with conditional statements
  (`UPDATE … WHERE status = 'pending' … RETURNING`), and make multi-statement
  changes atomic with `batch()`.
- **Rate limits**:
  - **Short windows** (bursts per IP hash): the Workers Rate Limiting
    binding. It supports 10- and 60-second periods and counts per
    Cloudflare location, so these limits are approximate.
  - **Per day** (suggestions and discovery submissions per IP hash, from 3b):
    a D1 table `daily_counts (ip_hash, day, kind, count)`. Daily housekeeping
    deletes rows older than two days.
  - Device authorization, passkey challenges and recovery (phase 4) have separate
    request limits and short-lived challenges where applicable. Authenticated
    sync is bounded per device as well as per IP.

- **Admin key** sign-in for `/admin/*` (see "Admin interface").
- **Workflows** run every background job: the catalogue import and the
  registry check today, and the suggestion checks and housekeeping from 3b.
  Each job is a Workflow class
  exported by the Worker, with its cron schedule in `cloudflare.config.ts`.
  Workflows retry each step on its own, keep completed steps across
  retries and restarts, and cap concurrent instances, so the service needs
  no job table of its own. The admin Recheck action creates an instance whose
  ID names the entry and the minute, so a double submit starts one check (a
  new suggestion will do the same from 3b). Steps return small summaries (the limit is 1 MiB) and write
  their data to D1.
- **Workers Paid** (USD $5/month base): 30 seconds of CPU per invocation and
  per Workflow step by default, up to 5 minutes; 10 million requests, 30
  million CPU milliseconds and 500,000 Workflow steps a month included. The
  WoWInterface file list is about 6 MB and 8,300 entries; a full import
  takes a few seconds of wall time in local runs.
  [Workers limits](https://developers.cloudflare.com/workers/platform/limits/),
  [Workflows limits](https://developers.cloudflare.com/workflows/reference/limits/)
  and [pricing](https://developers.cloudflare.com/workers/platform/pricing/).
- **Workers Caching** (`cache.enabled`, driven by each response's
  `Cache-Control`) for public GET responses that are the same for every
  caller, such as `/v1/search` without `github=1`. A cached hit does not run
  the Worker, so it skips the rate limits, and costs no D1 read or upstream
  request. Not enabled yet: measure hit rates once the service has traffic.
- **Workers Analytics Engine** for the request, rate-limit and job counters on
  the admin Service page. Data points carry the endpoint, outcome and
  counts, never an IP or IP hash. Not set up yet; it comes with the Service
  page (3b).
- **Email Service** sends the maintainer's notifications (a failed import or
  check, new suggestions) to a verified destination address. Users never
  receive email. Not set up yet.
- **Turnstile** guards the public web catalogue's suggestion form and the
  dashboard signup. The CLI endpoints keep their rate limits instead. Not set
  up yet; it comes with those pages (3b and phase 4).
- **Durable Objects** when exact limits or ordering matter: global per-device
  ordering of sync operations in phase 4, and exact rate limits if the
  per-location binding proves too loose. None so far.

## Stack

- Node 26 and pnpm in `service/`, a pnpm project of its own. The registry check in
  `src/registry-check/` reuses the service's sources and inspects zips and TOC files in
  memory, so the scheduled checks of phase 3a run it in a Workflow.
- Vite+ (`vp`) is the service toolchain, configured in `service/vite.config.ts` with app-kit's
  shared `fmt` and `lint` blocks: `vp check` checks formatting (Oxfmt), lints (Oxlint,
  type-aware) and type checks, `vp test` runs Vitest. The commands are `package.json` scripts,
  listed in `service/AGENTS.md`; CI runs `vp run verify:full` (the checks, the tests and the
  build) and `vp run deploy:check`, a `cf deploy` dry run of that build.
- The service is an app-kit app (`@axelekwall/app-kit`, pinned to a release tarball):
  `app-kit sync` writes the shared agent workflow and its managed files, and
  `service/tests/` holds app-kit's tests of them, run on Node beside the workerd tests.
- The `cf` CLI (Cloudflare's CLI, a 1.0 release candidate) replaces Wrangler. The Worker,
  its bindings and the Workflow schedule are declared in `service/cloudflare.config.ts`,
  which the Cloudflare Vite plugin 2.0 and the Vitest integration also read. `cf dev`,
  `cf build` and `cf deploy` run Vite through Vite+, with the Worker in workerd; the build
  goes to `.cloudflare/output/`. D1 schema changes are migrations in `service/migrations/`,
  one folder each (`<14-digit timestamp>_<name>/migration.sql`), held to app-kit's migration
  standard by `app-kit check-migrations` in `vp run verify`. `vp run migrate:local` and
  `migrate:remote` pass the database id from the config, and the folder pattern, to
  `cf d1 migrations apply`. The first migration, `20261207120000_baseline`, squashes the four
  flat migrations production applied before; production's `d1_migrations` records it as
  `20261207120000_baseline/migration.sql` beside their names, so it never runs there. Any other
  database that applied the flat migrations, local state included, needs the same row, or a
  reset, before `migrate:local` or `migrate:remote` runs again.
- Hono for routing, Zod for request validation.
- D1 is queried through Drizzle (1.0 rc), typed as app-kit's database contract
  (`@axelekwall/app-kit/sqlite/d1`): `src/db/schema.ts` describes the tables the migrations
  create, and atomic writes are batches guarded by conditional statements, since D1 has no
  interactive transactions. The FTS5 search and the catalogue import's SQL, which
  `scripts/import-catalogue.ts` also runs through `cf d1 raw`, stay raw SQL run through
  Drizzle. A workerd test runs app-kit's contract suite (`describeDatabaseContract`) on the
  binding.
- Tests are Vitest inside the Workers runtime through `@cloudflare/vitest-plugin` (the
  renamed `@cloudflare/vitest-pool-workers`), against local D1 with the migrations applied.
  The source code takes an injected `fetch`, so tests never reach the network.
- `/v1/registry` and search read the registry from D1 (`registry_addons`,
  `registry_meta`). It was imported once from the former `registry/addons.toml`,
  and the baseline migration seeds new databases with that import.
- Catalogue search uses an FTS5 table with the trigram tokenizer over a normalised
  name-and-folders column, so `LIKE '%word%'` uses the index for words of three or more
  characters. Ranking runs in the Worker on the matching rows.
- The catalogue import is the `CatalogueImport` Workflow (`src/catalogue/`), scheduled daily
  at 05:30 UTC with a concurrency limit of one. `scripts/import-catalogue.ts` runs the same
  import through `cf d1 raw` to load a local database for development.
- `.github/workflows/wowget.yml`, written by `app-kit sync` from `service/app-kit.json`, calls
  app-kit's reusable `worker.yml` at the installed package's tag. It runs `vp run verify:full`
  and `vp run deploy:check` on every change. On a push to `main` it then applies the D1
  migrations (`vp run migrate:remote`), fails on any broken reference they left
  (`vp run migrate:check`, app-kit's `check-foreign-keys`), and deploys the build it checked
  (`vp run deploy:prebuilt`, `cf deploy --prebuilt --mode production`). Runs on `main` are
  never cancelled, so every merge gets its deploy.
- `cloudflare.config.ts` serves the Worker on its custom domains only (`wowget.aews.dev`
  upstream, plus the legacy `wowget.oaew.dev` and `wowget.axelekwall.se`): `workersDev` and `previewUrls` are off. It reads the account id, the D1 database id
  and the domain from `CLOUDFLARE_ACCOUNT_ID`, `WOWGET_D1_DATABASE_ID` and `WOWGET_DOMAIN`, and
  falls back to upstream's for each one that is unset or empty. The legacy domains are upstream's
  only: a fork that sets `WOWGET_DOMAIN` gets that one domain.

### Deviations in phases 0 to 2

- **`/v1/version`** reads its body from a one-row D1 table (`app_version`), which
  `/admin/api/version` writes. Until a release has been published it answers `404 not_found`.
- **Resolve results** also carry `defaultName` (the WoWInterface name `add` uses when none is
  given) and `note` (why an older release was chosen), both `null` when absent. Item error
  codes are `bad_request`, `source`, `flavor`, `upstream` and `internal`.
- **Search rows** also carry `stars` and `url`, as the client's JSON output does. `downloads`
  is WoWInterface's monthly count.
- **Release cache**: one D1 row per (source, prerelease, pin) holds every upstream response
  that key needed (release pages, `release.json` files, file details), each with its ETag or
  Last-Modified and fetch time. Release lists are trimmed to the fields resolution reads
  before they are stored. GitHub topic search uses the same table, keyed by the lower-cased
  query.
- **Search candidates** are bounded: exact, prefix and substring catalogue matches are read
  separately, each capped at the 500 most downloaded. Ranking (tier, then popularity) gives
  the same results unless more than 500 rows of one kind outrank a row. Every query word and
  the flavor filter apply before the cap: each catalogue row stores the flavors its patch
  numbers name as a bitmask column (`flavors`, computed at import), and a filter without
  Forever adds `flavors & mask != 0`. Catalogue rows are unknown for Forever, so a filter that
  includes it keeps every row. Queries are limited to 16 distinct words, and LIKE patterns over
  D1's 50-byte limit use `substr` and `instr` instead. Words shorter than three characters
  cannot use the trigram index, so such queries scan the index table.
  `github=1` searches also pass a second limiter, 10 per IP hash per 60 seconds, so one address
  cannot use up the token's 30 searches a minute.
- **Pins** with `.` or `..` path segments are `bad_request`, since the pin becomes part of a
  GitHub API path requested with the service token.
- **Catalogue import** stages its rows over several `batch()` calls and applies them with a
  single `UPDATE` of the import's status, whose trigger moves them into the catalogue. One
  statement is atomic in SQLite, so the apply stays atomic however many batches staged it.
  The import's ID is the Workflow instance ID; a retried stage step replaces its own earlier
  attempt. While another import has been staging for less than an hour, a new one fails with
  a retryable error; an older unfinished import is abandoned. A download with fewer than half
  the live entries is refused without retrying.

## API

All endpoints are under `/v1`, take and return JSON (`application/json`,
UTF-8), and send `Cache-Control` where noted. Errors are
`{ "error": { "code": "<code>", "message": "<text>" } }` with a 4xx or 5xx
status. Codes: `bad_request`, `forbidden` (admin only), `not_found`, `conflict`, `too_large`,
`rate_limited` (with `Retry-After`), `upstream` (a source failed), `internal`.

Every CLI request carries `User-Agent: wowget/<version> (<os>-<arch>)`.
Application logs omit raw IPs, user agents, cookies, credentials and
request bodies. Rate limits use a salted hash of the IP that rotates
daily. Check platform logging settings before launch and document retention
for any infrastructure logs. Public CLI requests carry no account or
device identifier.

### `GET /v1/version`

```json
{
  "app": { "version": "1.2.0", "url": "https://github.com/axelekwall/wowget/releases/download/v1.2.0/wowget-1.2.0.zip", "sha256": "…" },
  "runtime": { "version": "7.6.10", "assets": { "win-x64": { "url": "…", "sha256": "…" }, "osx-arm64": { "url": "…", "sha256": "…" } } },
  "installers": { "ps1": "…/install.ps1", "sh": "…/install.sh" }
}
```

Written by the release workflow through the admin API. `Cache-Control:
max-age=300`.

The response is informational: clients use only `app.version`. They build the
download URL from it (this repository's GitHub release), verify the release
signature with the public key they carry, and read the runtime from the
verified zip's `runtime.json` (SPEC-POWERSHELL.md, "Release signature"). A
compromised service can therefore announce a version but cannot make a client
run code the project did not sign. `runtime` and `installers` are for people
and the admin page only.

### `GET /v1/registry`

```json
{
  "version": 412,
  "updatedAt": "2026-11-20T09:00:00Z",
  "addons": [
    { "name": "Questie", "aliases": [], "source": "github:Questie/Questie",
      "flavors": ["forever", "classic"], "folders": ["Questie", "QuestieDB"],
      "description": "…", "disabled": null }
  ]
}
```

- Same fields and meaning as the registry entries in SPEC-SEARCH.md.
  `version` increases on every change.
- `ETag` from `version`; `If-None-Match` answers 304.
- The release workflow fetches this response and saves it as `registry.json`
  in the release zip, the client's offline fallback.

### `POST /v1/resolve`

Request, with a provisional cap of 20 items and 64 KiB, counted in bytes as the
body is read, with or without `Content-Length`; more answers 413 `too_large`. Set the item cap in phase 0 from
cold-cache measurements. The current resolver can page through releases
and fetch multiple candidate metadata files for a flavor. Budget for that
behavior and older pins before promising a batch size:

```json
{ "items": [
  { "source": "github:Questie/Questie", "flavor": "forever", "prerelease": false, "pin": null },
  { "source": "wowi:7032", "flavor": "classic" }
] }
```

Response, one result per item in order:

```json
{ "results": [
  { "ok": true, "releaseId": "v11.4.2", "version": "11.4.2", "filename": "Questie-v11.4.2.zip",
    "url": "https://github.com/…/Questie-v11.4.2.zip", "sha256": "…", "md5": null, "size": 4823121,
    "publishedAt": "…", "flavorVerified": true, "folders": ["Questie", "QuestieDB"] },
  { "ok": false, "error": { "code": "flavor", "message": "…lists classic, mists but not forever" } }
] }
```

- Only `github:` and `wowi:` sources. Anything else is `bad_request` for that
  item.
- The resolution rules are those of SPEC-MVP.md ("GitHub") and the
  WoWInterface source (SPEC-MVP.md, "GitHub" and "WoWInterface"): `release.json` and its flavor metadata, asset
  name hints, pre-release handling, pins, WoWInterface file details and MD5.
  The code is in `service/src/sources/`.
- `sha256` from the GitHub asset `digest` field when present (it reads
  `sha256:<hex>`; the service returns the hex only); `md5` from
  WoWInterface. `folders` from the registry entry when the source is in the
  registry, else `null`; the client finds folders in the zip as today.
- Upstream responses are cached in D1 per (source, prerelease, pin) for 10
  minutes, and GitHub requests send the cached ETag, so most items cost one D1
  read and no subrequest. Flavor selection runs on the cached data.
- GitHub requests use the service's token (a Worker secret), 5,000 requests
  an hour instead of 60.
- An upstream failure is an `upstream` error for that item only.
- Rate limit (binding): 20 requests per IP hash per 60 seconds provisionally. Check it against
  the final batch size and a large manifest on several machines behind one
  address.

### `GET /v1/search?q=<text>&flavors=<f,f>&github=<0|1>&limit=<n>`

```json
{ "rows": [ { "name": "Questie", "source": "github:Questie/Questie", "origin": "registry",
  "flavors": { "forever": "yes", "mists": "unknown" }, "folders": ["Questie"],
  "description": "…", "downloads": null, "updatedAt": "…" } ],
  "warnings": [] }
```

- Matching, ranking, de-duplication and the flavor filter of SPEC-SEARCH.md,
  run over the registry and the WoWInterface catalogue in D1 (FTS5 when
  available, otherwise a normalised-name column and `LIKE`).
- `github=1` adds GitHub topic search through the service token, cached for
  an hour per query.
- The client marks rows that are already in its manifest; public search never receives
  the manifest.
- `limit` defaults to 20, at most 50. Rate limit (binding): 30 searches per
  IP hash per 60 seconds.

### `POST /v1/suggestions`

Phase 3b; not built yet.

```json
{ "items": [ { "source": "github:owner/repo", "name": "Foo" } ], "note": "optional, ≤ 500 chars" }
```

Response `202 { "accepted": [ { "source", "status": "queued" | "listed" | "duplicate" } ] }`.

- At most 20 items. `url:` sources are refused.
- `listed`: the registry has it. `duplicate`: already in the queue; the
  queue entry's count goes up instead of adding a row.
- New items are resolved once for each flavor in the background and stored
  with the result, so the admin sees whether it installs.
- Rate limit (D1 daily counter): 3 requests per IP hash per day, plus 1 per
  60 seconds through the binding.

### `POST /v1/discovery`

Phase 4; not built yet.

An account-free intake for automatic catalogue contributions. The CLI calls
it only after an enrolled device's explicit sync, when its separate
contribution setting is enabled. The payload contains only canonical public `github:owner/repo`
and `wowi:id` identifiers. Reject direct URLs, private or inaccessible
sources, and extra fields such as versions, targets, device IDs, account IDs
or timestamps. Requests carry no account credential. Apply burst and daily
limits to bounded batches. Public search and resolution do not feed discovery.

Deduplicate by canonical source against the registry and the pending queue.
Store the unique candidate without a contributor association or a per-install
event. Reuse the registry verification workflow. Batch publication of clean,
verified candidates to reduce the chance that publication timing reveals
someone's activity. Queue ambiguous results for review. Public search
shows only the addon's public metadata and verified flavor support, without
contributor identities, install counts or discovery-activity labels.
`wowget suggest` remains available for deliberate contributions without an
account and continues to use the existing suggestion queue.

## Public web catalogue and optional dashboard

The public web catalogue is phase 3b, the dashboard phase 4; neither is built
yet.

Render a lightweight public browse and search page using the same ranking,
flavor filters and registry as `/v1/search`. An account is needed only for
the device dashboard. The dashboard shows one device and target at a time,
its last report time, desired membership, reported installed versions, and
queued changes and results. Users can queue add, remove and update operations,
cancel work that has not started, and revoke or remove a device. The UI
shows when a change is pending, applied, conflicted or failed. A queued
change never changes the displayed installed version until the device
reports the outcome.

### Accounts and device approval

- Use Better Auth in the Worker with its built-in D1 support for dashboard
  sessions, the Passkey plugin for browser registration and sign-in,
  and the Device Authorization plugin for CLI approval. Prototype the
  combination on the deployed Worker before building the dashboard.
  Verify passkey-first signup with no email or phone collection,
  first-session creation, and independent device revocation. Check
  whether the account schema requires an email field. If it prevents
  the intended signup flow, evaluate SimpleWebAuthn for verification
  with wowget-managed sessions and device approval.
  [Better Auth on D1](https://better-auth.com/blog/1-5),
  [Passkey plugin](https://better-auth.com/docs/plugins/passkey),
  [Device Authorization plugin](https://better-auth.com/docs/plugins/device-authorization),
  and [SimpleWebAuthn](https://simplewebauthn.dev/docs/packages/server).
- Use discoverable WebAuthn passkeys with user verification. Choose a stable
  relying-party domain before enrollment. Validate origin, RP ID and a
  short-lived, single-use challenge. Assign a random internal account ID
  and allow an optional display name. Signup requires no username,
  password, email address or phone number.
- Browser sessions use secure, HttpOnly session cookies, expiry and
  server-side revocation. Protect state-changing browser requests against
  CSRF, scope each read and write to the signed-in account, and verify the
  passkey again for sensitive account changes.
- Use the [OAuth Device Authorization Grant](https://www.rfc-editor.org/rfc/rfc8628)
  for `wowget login`. The CLI receives a short user code and a separate
  high-entropy device code. After passkey sign-in the user matches the
  code, reviews the requested device label and explicitly approves it.
  Expire and rate-limit codes and polling. Redeem a successful approval
  once for an opaque credential bound to the enrolled device. Store the
  credential verifier rather than the raw token on the service. The
  credential can use only that device's sync endpoints and revoke itself.
  Enforce the device scope in wowget's API. Test that it cannot read or
  modify another device or act as a dashboard session. The PowerShell
  client only makes HTTP requests and opens the browser for approval.
- Allow additional passkeys and issue a high-entropy, single-use recovery
  code for offline storage. Store only its hash. Successful recovery
  enrolls a replacement passkey and lets the user revoke existing devices
  and credentials. Without a passkey or recovery code the hosted account
  is unrecoverable. The local CLI and its data remain usable.

### Device sync

Keep separate records for the device's last reported desired membership
and installed versions, and a queue of versioned intents for that device.
The dashboard overlays pending adds and removes on the last reported
desired list. An update leaves membership as it was and asks the client
to run its normal update for that addon. Devices and targets are individually
addressable. A shared cross-device profile is outside the first version.

- Fetch pending operations and submit a report and acknowledgements
  through authenticated device endpoints. Claim operations with one
  conditional `UPDATE … RETURNING`, so a cancellation applies only before
  execution starts. An interrupted client
  can resume its claimed operations. Include stable operation IDs and
  target and addon preconditions from the report on which the web edit
  was based. Use conditional report revisions so a stale retry cannot
  replace a newer report.
- When a device is behind, display its last report time and leave web
  changes pending. Accept acknowledgements idempotently, keep retryable
  failures visible, and mark stale edits as conflicts. The service never
  sends scripts, arbitrary download URLs or filesystem paths to execute.
  The client validates every operation and applies it only during an
  explicit `wowget sync`.
- Store only the device label, opaque target IDs, target names and flavors,
  public addon identifiers, desired membership, installed versions, opaque
  state revisions for preconditions, and bounded result codes. Keep raw logs, absolute paths, private URL sources,
  and complete manifests out of reports. The service can read the synced
  fields. Explain this before enrollment. These accounts are pseudonymous.
- Discovery contributions default on for enrolled devices only. Explain
  the setting during installation and show it during browser approval.
  Honor the preference saved at installation and let users opt out before
  approval or later from the dashboard. An enrolled device submits
  identifiers in a separate public request only after explicit sync and
  when the current setting allows it. The service does not join discovery
  candidates to account or device records. Turning contributions off
  stops future submissions.
- Allow users to revoke device credentials, remove a device and its
  hosted reports and operations, or delete the account and its associated
  device data and sessions. Set retention for authorization challenges,
  reports, completed operations and service logs before release.

## Registry and suggestions

The registry lives in D1. It was imported once from the former
`registry/addons.toml`, which is gone from the repository; it
is edited only in the admin pages. Registry changes are recorded only in the
private audit table; a public change history is left for phase 3b, with the
public web catalogue. The `suggestions` table and everything about accepting
suggestions below are phase 3b.

Tables (sketch):

```sql
CREATE TABLE registry_addons (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  source TEXT NOT NULL UNIQUE, aliases TEXT NOT NULL DEFAULT '[]',
  flavors TEXT NOT NULL, folders TEXT NOT NULL, description TEXT,
  disabled TEXT, rank INTEGER NOT NULL, checked_at TEXT, updated_at TEXT NOT NULL
);
CREATE TABLE suggestions (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL UNIQUE, name TEXT,
  note TEXT, count INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL,  -- queued, checked, accepted, rejected
  check_result TEXT, created_at TEXT NOT NULL, decided_at TEXT
);
CREATE TABLE registry_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); -- version, updated_at
CREATE TABLE audit (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, entry TEXT, detail TEXT
);
```

- **Checks** (`flavors`, `folders`, `disabled`): the `RegistryCheck` Workflow
  runs daily and checks every entry, one step per entry, the way the
  client's `add` would install it on each flavor (resolve, download, read
  the TOCs; flavors that share an archive share the inspection). The admin
  Re-check action starts an instance for one entry. A step that fails
  (an upstream or rate-limit error, not a source that does not install)
  retries, and after its retries the entry keeps its last verified values.
  An entry that installs gets the flavors and folders found, and one the
  check disabled is enabled again; an entry that installs on no flavor in two
  checks in a row is disabled with the date and first reason (the first such
  check is recorded as `failing` and changes nothing). An entry disabled by
  hand stays disabled, and a check whose entry was edited while it ran is
  recorded as `stale` without applying anything. A change bumps the registry version and writes
  an audit row with the actor `registry-check`. Each entry's latest result
  (time, outcome, what changed or why it failed) is kept in
  `registry_checks` and shown on the admin pages.
- **Check limits**: the download is read once, as a stream, so the Worker's
  memory does not grow with the archive: there is no cap on its size. The
  same pass computes the SHA-256 and MD5 the source lists and inflates every
  entry to see that it can be read, keeping only the `## Interface` lines of
  the `.toc` files (at most 1 MiB of them; some addons keep megabytes of
  data in other TOC metadata lines) and the last 16 MiB of the archive, from
  which the central directory is read once the stream ends. A download has
  120 seconds, body included; running out is an upstream failure that
  retries and keeps the entry's last values, not a reason to disable it. The
  zip has the client's limits, at most 50,000 entries and 1 GiB unpacked,
  checked from the sizes each local header declares and again on the bytes
  inflated. Entries are inflated in small pieces and stop as soon as one
  unpacks to more than it declares. The client reads the central directory,
  so the entries the stream found must match it: same names in the same
  order, compression and sizes, and each directory entry pointing at the
  local header the stream read (after a data-descriptor entry, where the
  stream cannot follow the headers, at least not into another entry). Entry names count against the 16 MiB directory limit as
  they stream past. Going over a zip limit or a mismatch means
  the client would refuse the zip or see different files, so it counts as
  not installing. The exception is an entry that puts its sizes in a data
  descriptor after its data: a stream finds its end by the next signature,
  which a file can contain. When the stream fails after such an entry, it
  stops, and that entry and the ones after it are read from the kept last
  16 MiB, at the offsets and sizes the central directory gives, as the client
  reads them, with the same limits. An entry that starts before those bytes
  cannot be read that way, so the problem is an upstream failure instead,
  unless the central directory alone shows the client would refuse the zip
  (an unsupported compression, or more than 1 GiB declared).
- **WoWInterface catalogue**: a scheduled Workflow downloads and projects the
  catalogue fields listed in SPEC-SEARCH.md. Compare against the live D1
  catalogue and stage only changed rows and removed IDs. Apply the staged
  changes atomically after the entire import succeeds (one `UPDATE` of the
  import's status, see "Deviations in phases 0 to 2"). Unchanged
  entries remain in place. Failed or incomplete imports leave the last good
  catalogue available. Track in-progress imports in D1 and clean up
  abandoned staging data.
- Accepting a suggestion copies its checked `flavors` and `folders` into a new
  registry entry at the bottom of the ranking and bumps the registry version.
  Only checked suggestions can be accepted.

## Admin interface

- `/admin`, server-rendered HTML from the Worker with plain forms and no
  client-side framework, so it needs no build step and no new front-end
  dependency.
- Signed in with an admin key: the Worker secret `ADMIN_KEY`, a long random
  string. `/admin/login` compares it in constant time and sets a session
  cookie (`HttpOnly`, `Secure`, `SameSite=Strict`, path `/admin`, seven
  days) signed with an HMAC of the key, so changing the key ends every
  session. Sign-in attempts are limited to 5 a minute per IP hash. While
  `ADMIN_KEY` is unset, the admin pages are refused.
- `/admin/api/version` takes a separate release key, the Worker secret
  `RELEASE_KEY`, as `Authorization: Bearer <key>`, so the CI secret cannot
  edit the registry. While it is unset the API is refused. Form posts also
  need a same-origin `Origin` header, admin request bodies are capped at
  64 KiB, and admin responses are `Cache-Control: no-store`.
- Pages:
  - **Suggestions** (3b): the queue with count, source, proposed name, note,
    check result per flavor; accept (with an editable name and description),
    reject, re-check.
  - **Registry**: list, search, add, edit name, aliases, flavors, folders,
    description, rank; disable and enable; delete; re-check, with each
    entry's latest check result. Flavors and folders entered by hand are
    replaced by what the next check finds. Every change is validated against the whole registry
    (names and aliases share one namespace) and bumps the registry version
    in the same `batch()` as the change and its audit row.
  - **Audit**: the latest audit rows.
  - **Service** (3b): registry version, last check and catalogue import times,
    request and rate-limit counters for the last 7 days from Analytics
    Engine, and failed Workflow instances. Show aggregate operational
    counters only.
- Every change writes an audit row: time, actor, action, entry. The actor is
  `admin` for the admin pages, `registry-check` for the scheduled registry
  check, `release` for version publication through `/admin/api/version`, or
  the actor an RPC caller names (see "Admin RPC").
- `POST /admin/api/version` takes the `/v1/version` document as its body,
  checks its shape and stores it as the one `app_version` row. A version older
  than the stored one is refused with `409 conflict`; the same version again
  replaces it. The release
  workflow's publish job calls it after creating a stable release, with the
  release key; prereleases are not announced. A failed announcement fails the
  job, and a rerun skips the existing release and announces again. Scheduled jobs use Cloudflare bindings and
  record their results directly in D1.

### Admin RPC

The admin operations are also a `WorkerEntrypoint`, the named export
`AdminRpc`, for a separate admin Worker that will reach it through a service
binding and replace the pages above. It has no route: only a Worker bound to
it can call it. Nothing binds to it yet. The pages and the entrypoint call the
same operations, so both validate and audit a change the same way.

| Method | Does |
|---|---|
| `listEntries()` | `{ version, entries }`: the registry version and every entry in rank order, each with its latest check (`check`, or null) |
| `getEntry(id)` | one entry with its latest check, or null |
| `createEntry(actor, input)` | adds an entry; `{ ok: true, id }` |
| `updateEntry(actor, id, input)` | replaces an entry's name, source, aliases, flavors, folders, description and, when given, rank |
| `disableEntry(actor, id, reason)`, `enableEntry(actor, id)`, `deleteEntry(actor, id)` | as the pages' actions |
| `recheckEntry(id)` | starts a `REGISTRY_CHECK` instance for the entry; `{ ok: true, instanceId }`. One per entry and minute, as on the pages. Not audited, as on the pages: the check records its own result. |
| `auditLog(limit = 200)` | the latest audit rows, newest first; `limit` from 1 to 1000 |
| `publishVersion(actor, document)` | stores the `/v1/version` document as `POST /admin/api/version` does; `{ ok: true, version }` |

- `input` is `{ name, source, aliases, flavors, folders, description?, rank? }`
  with no other keys, held to what the admin form can send: strings trimmed,
  aliases and folders non-empty and without commas, at most 50 of each. The
  values are then checked against the whole registry as on the pages.
- `actor` is trimmed, 1 to 100 characters without control characters, and
  written to the audit row. A disable reason is at most 500 characters, and a
  version document at most 64 KiB, the pages' body limit.
- A change that does not happen returns `{ ok: false, code, problems }`
  instead of throwing, since thrown errors lose their shape over RPC. `code`
  is `invalid` (arguments, registry validation, a malformed version document),
  `not_found` or `conflict` (another change landed first, or an older
  version than the one announced). Reads never throw on their arguments: an
  invalid id finds nothing, and an invalid limit is the default.
- The service deploys before any Worker bound to it whenever these methods
  change.

## Repository and deployment

- One repository. `client/` for the PowerShell client, `service/` for the
  Worker and its server-rendered admin pages (later also the public catalogue
  and the account dashboard).
- `wowget.yml` deploys `service/` on pushes to `main` that change it,
  with a Cloudflare API token from a GitHub secret. Commit types stay as
  AGENTS.md describes. `release-on-merge.yml` checks neither paths nor
  scopes: any `feat`, `fix` or `perf` on `main` releases the client,
  `feat(service)` and `fix(service)` included.
- GitHub Actions handles CI, deployment, and release publication.
  Catalogue ingestion and registry checks with their retries run on
  Cloudflare after deployment, and from 3b the suggestion checks and
  housekeeping. GitHub and WoWInterface
  remain upstream addon sources.
- Secrets live in Cloudflare and GitHub only. Setting them up is the
  maintainer's job; the repository holds none.
- One-time setup before the first deployment, by the maintainer:
  1. `cf d1 create wowget` in `service/`, and the printed id as upstream's
     database in `deploy-target.ts` (an id, not a secret).
  2. A Cloudflare API token for the account with Workers Scripts edit, D1
     edit, and Workers Routes edit on the zone of the custom domain (Workers
     Custom Domains create its DNS record and certificate). It goes into the
     GitHub secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The account id is also
     upstream's account in `deploy-target.ts`, so local commands pick the account themselves.
  3. The first deployment, from `service/` with `cf auth login` or that token:
     `vp run migrate:remote`, then `vp run deploy`. Later pushes to `main`
     deploy by themselves.
  4. The Worker secrets, set once and kept across deployments:
     `cf workers secrets update <NAME> --worker wowget --type secret_text
     --text <value>` for `GITHUB_TOKEN` and `IP_HASH_SALT` (a long random
     string). Without them the Worker runs with unauthenticated
     GitHub requests and the public development salt.
  5. The admin keys: two long random strings (`openssl rand -base64 32`),
     set as the Worker secrets `ADMIN_KEY` and `RELEASE_KEY` the same way,
     and the release key also as the GitHub secret `WOWGET_RELEASE_KEY`
     (release-on-merge passes it to the release workflow). Without that
     GitHub secret the release workflow skips the version announcement with
     a warning.

  | Secret | Where | Used for |
  |---|---|---|
  | GitHub token, read-only public access | Worker | `/v1/resolve`, GitHub search |
  | IP-hash salt | Worker | rate-limit keys |
  | Admin key, `ADMIN_KEY` | Worker | signing in to the admin pages and signing their sessions |
  | Release key, `RELEASE_KEY` (Worker) and `WOWGET_RELEASE_KEY` (GitHub Actions) | Worker and GitHub Actions | release publication calling `/admin/api/version` |
  | Cloudflare API token (Workers Scripts, D1 and Workers Routes edit) and the account id, `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` | GitHub Actions | deploying the service and applying D1 migrations |
  | Release signing key (ECDSA P-256 private key), `WOWGET_SIGNING_KEY` | GitHub Actions, release build job only | signing release zips |
  | Better Auth secret | Worker | signing and encrypting dashboard sessions and auth tokens |

  The passkey relying-party ID and allowed origins are Worker configuration,
  not secrets, and are fixed before the first enrollment.
- A fork deploys to its own Cloudflare account without editing code. It
  follows the steps above with its own D1 database, token and secrets, but
  instead of editing `deploy-target.ts` sets the GitHub repository variables `WOWGET_D1_DATABASE_ID` (its
  database) and `WOWGET_DOMAIN` (a domain on a zone it owns). `wowget.yml`
  passes them (through `ci.variables` in `service/app-kit.json`) and the `CLOUDFLARE_ACCOUNT_ID` secret to the build as well as
  the deployment, since `cf build` saves the account id and `cf deploy
  --prebuilt` refuses a different one. Local commands against the fork's
  account need the same three environment variables. The release workflow
  takes the service from `WOWGET_DOMAIN` too (see SPEC-POWERSHELL.md,
  "Release signature").
- Keeping the service code public adds no attack surface: the public client
  already shows every endpoint, and the defences (rate limits, size caps,
  host allowlists, admin keys, secrets) do not depend on the code being hidden.
- `WOWGET_API_URL` lets anyone point the client at their own deployment.

## Abuse and failure

| Risk | Mitigation |
|---|---|
| Rate limits evaded across Cloudflare locations | Short-window binding limits are approximate and per location. Use D1 counters for daily caps and add WAF limits if needed. |
| `/v1/resolve` used as a GitHub proxy | Limit supported sources, bound each batch and retain caching and rate limits. |
| Suggestion or discovery spam | Bound requests, deduplicate sources, verify candidates, and review ambiguous submissions before publishing. |
| Someone approves the wrong device | Display and match the short code, require explicit WebAuthn-authenticated approval, expire codes and allow device revocation. |
| A stale or retried operation changes the wrong local state | Bind operations to a device and target, include preconditions and stable IDs, and enforce local ownership and replay handling. |
| A compromised service sends a malicious addon download | Client host allowlist on each redirect hop and hash verification. The service still chooses the URL and expected hash, so addon provenance remains a trust boundary. |
| A compromised service pushes a client update | Clients use the advertised version only, fetch from the project's GitHub releases, and verify the project signature. |
| Service down | Local inspection and removal, direct URL sources, and the registry snapshot keep working. Public resolution, search and dashboard sync report a network failure. |
| Usage beyond the plan's included quotas | Analytics Engine counters on the Service page and a Cloudflare billing notification. The maintainer decides whether to tighten limits. |

## Phases

Phases 0 to 3a are done and deployed; 3b is next.

0. Confirm the platform limits. Deploy a skeleton with `/v1/version` and
   GitHub `/v1/resolve` behind `WOWGET_API_URL`, and measure CPU and upstream
   requests on cold batches, including older flavor-compatible builds
   and pinned releases.
1. Public `/v1/resolve`, `/v1/version` and the release cache. `/v1/registry`
   served a JSON registry built from `registry/addons.toml` at deploy time,
   so the GitHub registry check, daily update and suggestion workflows kept
   working until phase 3a.
2. Public `/v1/search` over the registry and the WoWInterface catalogue. The
   catalogue import runs as a scheduled Workflow.

Phases 0 to 2 are the service side of the vertical slice (see
SPEC-POWERSHELL.md, "Phases"): no accounts, admin interface, suggestion
queue or web pages.

3. Phase 3 is split around the 1.0 release (decided 2026-11-30):
   - **3a, before 1.0.** Move the registry into D1 with one import and
     remove `registry/addons.toml`. Add the private admin interface with
     the Registry pages, the audit table and `/admin/api/version`, which the
     release workflow calls so `/v1/version` answers. Run the registry checks
     as a scheduled Workflow, with their results on the admin pages. The
     GitHub registry check, daily update and suggestion workflows retire
     with the TOML file; until the suggestion queue exists, suggestion
     issues are added by hand in the admin pages. The registry is edited
     only in the admin pages; there is no separate admin JSON API beyond
     `/admin/api/version`.
   - **3b, after 1.0.** The suggestion queue (`POST /v1/suggestions`, its
     check Workflow and admin page); the
     Service page; the public web catalogue, and with it the option of a
     public registry change history.
4. Prototype Better Auth signup, sessions and device approval on
   Workers with D1. Then add the optional dashboard and sync for
   independent devices. Add discovery with a separate opt-out and batch
   publication. Test credentials and recovery, device isolation, stale
   reports and operation replay, and verify that account-free use never
   contributes automatically and that an opted-out device stays opted out.

## Open questions

- **Discovery intake.** The separate `POST /v1/discovery` request arrives
  from the same IP shortly after the authenticated sync, whose report already
  holds the same public addon IDs, so the operator could correlate the two.
  Either derive candidates on the service from the reports of devices with
  contributions on (dropping the device link when queueing), or keep the
  separate request with a delayed, randomized submission and word the
  disclosure as "not stored with your account". Decide before phase 4.
- **Better Auth and email.** Check whether its user schema requires an email
  before building signup; if it does, choose between a placeholder value and
  the SimpleWebAuthn alternative above.

## Not in scope

- Email or phone collection.
- Shared-manifest links or end-to-end encrypted manifest storage.
- Hosting or mirroring addon zips, or CurseForge.
- Background sync, push notifications, or unattended action execution.
