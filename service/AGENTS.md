# wowget service

The Cloudflare Worker of `docs/SPEC-SERVICE.md`: the `/v1` API, the registry and its admin, and
the Workflows that import the catalogue and check the registry, on one D1 database. It is an
app-kit app; the repository's `AGENTS.md` holds the rules and the shared workflow.

## Commands

```
vp run setup             install, and activate the repository's pre-push hook
vp run verify            vp check (format, lint, types), the tests and app-kit check-migrations
vp run verify:full       verify and the build: what CI runs
vp run check             format check, lint and type check over the service, tests and scripts
vp run check:fix         apply formatting and lint fixes
vp run test              Vitest: the Worker in workerd with local D1, and app-kit's tests on Node
vp run build             cf build: the Worker into .cloudflare/output/
vp run dev               cf dev: the Worker in workerd through the Cloudflare Vite plugin
vp run deploy            cf deploy: build and upload (needs Cloudflare credentials)
vp run deploy:check      a cf deploy dry run of the last build, checking the bindings
vp run deploy:prebuilt   cf deploy of that build (CI on main, with Cloudflare credentials)
vp run migrate:local     apply migrations/ to the local D1 database
vp run migrate:remote    apply migrations/ to Cloudflare's D1 database (CI on main)
vp run migrate:check     app-kit check-foreign-keys on Cloudflare's D1 database (CI on main)
vp run catalogue:import  load the WoWInterface catalogue into D1 (--local for the local one)
vp run kit:sync          app-kit sync: rewrite the shared blocks and managed files
```

Run them in `service/`, with `vp`, Vite+'s global command, or `pnpm exec vp` without it.
`tests/agents-commands.test.ts` holds this block and `package.json`'s scripts together. Node is
pinned in `.node-version` and `engines`, pnpm in `packageManager`; `tests/toolchain.test.ts`
holds them equal. `deploy:check` and `deploy:prebuilt` take the build `verify:full` or `build`
made, so run one of those first, as CI does.
