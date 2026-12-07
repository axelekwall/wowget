import { Hono, type Context } from "hono"
import { bodyLimit } from "hono/body-limit"
import { csrf } from "hono/csrf"
import type { Child } from "hono/jsx"

import { apiError } from "../api-error.ts"
import { database } from "../db/index.ts"
import type { Env } from "../env.ts"
import { isFlavor, type Flavor } from "../flavor.ts"
import { ipHash } from "../ratelimit.ts"
import { bearer, endSession, sameSecret, startSession, validSession } from "./auth.ts"
import { entryView, publishVersion, recheckEntry, registryView } from "./operations.ts"
import { AuditList, EntryForm, EntryPage, Layout, LoginPage, RegistryList } from "./pages.tsx"
import { applyChange, listAudit, type Change, type EntryInput } from "./store.ts"

const MAX_ADMIN_BODY_BYTES = 64 * 1024

type AdminEnv = { Bindings: Env; Variables: { actor: "admin" | "release" } }

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

/** Reads the entry form; returns the input and what is wrong with it beyond registry validation. */
async function readEntryForm(
  c: Context<AdminEnv>,
): Promise<{ input: EntryInput; problems: string[] }> {
  const form = await c.req.formData()
  const text = (key: string) => {
    const value = form.get(key)
    return typeof value === "string" ? value.trim() : ""
  }
  const problems: string[] = []
  const flavors = form
    .getAll("flavors")
    .filter((f): f is Flavor => typeof f === "string" && isFlavor(f))
  const rankText = text("rank")
  let rank: number | undefined
  if (rankText !== "") {
    rank = Number(rankText)
    if (!Number.isInteger(rank)) problems.push("rank must be a whole number")
  }
  const input: EntryInput = {
    name: text("name"),
    source: text("source"),
    aliases: list(text("aliases")),
    flavors,
    folders: list(text("folders")),
    description: text("description") || undefined,
    rank,
  }
  return { input, problems }
}

export function adminApp(options: { now: () => number }) {
  const app = new Hono<AdminEnv>()

  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store")
    await next()
  })
  app.use("*", csrf())
  // The sign-in form is open to anyone; no admin request needs more than this.
  app.use(
    "*",
    bodyLimit({
      maxSize: MAX_ADMIN_BODY_BYTES,
      onError: (c) => c.text("The request body is too large.", 413),
    }),
  )

  app.get("/login", (c) => c.html(<LoginPage problem={undefined} />))

  app.post("/login", async (c) => {
    if (!c.env.ADMIN_KEY) return c.text("The admin area is not configured.", 403)
    const ip = c.req.header("cf-connecting-ip") ?? "unknown"
    const { success } = await c.env.LOGIN_LIMITER.limit({
      key: await ipHash(ip, c.env.IP_HASH_SALT),
    })
    if (!success)
      return c.html(<LoginPage problem="Too many attempts; try again in a minute." />, 429)
    const key = (await c.req.formData()).get("key")
    if (typeof key !== "string" || !(await sameSecret(key, c.env.ADMIN_KEY))) {
      return c.html(<LoginPage problem="That is not the admin key." />, 403)
    }
    await startSession(c, c.env.ADMIN_KEY, options.now())
    return c.redirect("/admin/registry", 303)
  })

  app.post("/logout", (c) => {
    endSession(c)
    return c.redirect("/admin/login", 303)
  })

  // Pages need a session from the admin key; the API needs the release key, so a leaked CI
  // secret cannot edit the registry.
  app.use("/api/*", async (c, next) => {
    const token = bearer(c.req.header("authorization"))
    if (!c.env.RELEASE_KEY || !token || !(await sameSecret(token, c.env.RELEASE_KEY))) {
      return apiError(c, 403, "forbidden", "This needs the release key.")
    }
    c.set("actor", "release")
    await next()
  })
  app.use("*", async (c, next) => {
    if (c.req.path.startsWith("/admin/api/")) return next()
    if (!c.env.ADMIN_KEY) return c.text("The admin area is not configured.", 403)
    if (!(await validSession(c, c.env.ADMIN_KEY, options.now())))
      return c.redirect("/admin/login", 303)
    c.set("actor", "admin")
    await next()
  })

  const actor = (c: Context<AdminEnv>) => c.get("actor")
  const now = () => new Date(options.now())
  const page = (c: Context<AdminEnv>, title: string, body: Child, status: 200 | 400 | 404 = 200) =>
    c.html(<Layout title={title}>{body}</Layout>, status)

  app.get("/", (c) => c.redirect("/admin/registry"))

  app.get("/registry", async (c) => {
    const { version, entries } = await registryView(database(c.env.DB))
    return page(
      c,
      "Registry",
      <RegistryList entries={entries} query={c.req.query("q") ?? ""} version={version} />,
    )
  })

  app.get("/registry/new", (c) =>
    page(
      c,
      "Add an entry",
      <EntryForm action="/admin/registry" input={{}} problems={[]} submit="Add" />,
    ),
  )

  app.post("/registry", async (c) => {
    const { input, problems } = await readEntryForm(c)
    const result = problems.length
      ? { ok: false as const, problems }
      : await applyChange(database(c.env.DB), { action: "add", input }, actor(c), now())
    if (result.ok) return c.redirect(`/admin/registry/${result.id}`, 303)
    return page(
      c,
      "Add an entry",
      <EntryForm action="/admin/registry" input={input} problems={result.problems} submit="Add" />,
      400,
    )
  })

  const entryById = (c: Context<AdminEnv>) =>
    entryView(database(c.env.DB), Number(c.req.param("id")))
  const notFound = (c: Context<AdminEnv>) =>
    page(c, "Not found", <p>No such registry entry.</p>, 404)

  app.post("/registry/:id{[0-9]+}/recheck", async (c) => {
    const id = Number(c.req.param("id"))
    const result = await recheckEntry(c.env, id, options.now())
    if (!result.ok) return notFound(c)
    return c.redirect(`/admin/registry/${id}?recheck=1`, 303)
  })

  app.get("/registry/:id{[0-9]+}", async (c) => {
    const entry = await entryById(c)
    if (!entry) return notFound(c)
    const notice = c.req.query("recheck")
      ? "A check has started; reload in a minute to see its result."
      : undefined
    return page(
      c,
      entry.name,
      <EntryPage
        entry={entry}
        check={entry.check ?? undefined}
        input={entry}
        problems={[]}
        notice={notice}
      />,
    )
  })

  app.post("/registry/:id{[0-9]+}", async (c) => {
    const entry = await entryById(c)
    if (!entry) return notFound(c)
    const { input, problems } = await readEntryForm(c)
    const result = problems.length
      ? { ok: false as const, problems }
      : await applyChange(
          database(c.env.DB),
          { action: "edit", id: entry.id, input },
          actor(c),
          now(),
        )
    if (result.ok) return c.redirect(`/admin/registry/${entry.id}`, 303)
    return page(
      c,
      entry.name,
      <EntryPage
        entry={entry}
        check={entry.check ?? undefined}
        input={input}
        problems={result.problems}
      />,
      400,
    )
  })

  app.post("/registry/:id{[0-9]+}/:action{disable|enable|delete}", async (c) => {
    const entry = await entryById(c)
    if (!entry) return notFound(c)
    const action = c.req.param("action") as "disable" | "enable" | "delete"
    let change: Change
    if (action === "disable") {
      const reason = (await c.req.formData()).get("reason")
      change = { action, id: entry.id, reason: typeof reason === "string" ? reason : "" }
    } else change = { action, id: entry.id }
    const result = await applyChange(database(c.env.DB), change, actor(c), now())
    if (result.ok)
      return c.redirect(
        action === "delete" ? "/admin/registry" : `/admin/registry/${entry.id}`,
        303,
      )
    return page(
      c,
      entry.name,
      <EntryPage
        entry={entry}
        check={entry.check ?? undefined}
        input={entry}
        problems={result.problems}
      />,
      400,
    )
  })

  app.get("/audit", async (c) =>
    page(c, "Audit", <AuditList rows={await listAudit(database(c.env.DB))} />),
  )

  app.post("/api/version", async (c) => {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return apiError(c, 400, "bad_request", "The request body is not valid JSON.")
    }
    const result = await publishVersion(database(c.env.DB), body, actor(c), now())
    if (result.ok) return c.json({ version: result.version })
    const [message = ""] = result.problems
    return result.code === "conflict"
      ? apiError(c, 409, "conflict", message)
      : apiError(c, 400, "bad_request", message)
  })

  return app
}
