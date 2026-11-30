import { Hono, type Context } from "hono";
import type { Child } from "hono/jsx";
import { csrf } from "hono/csrf";
import * as v from "valibot";
import { apiError } from "../api-error.ts";
import type { Env } from "../env.ts";
import { isFlavor, type Flavor } from "../flavor.ts";
import type { FetchFn } from "../http.ts";
import { loadRegistry } from "../registry.ts";
import { accessConfig, verifyAccessToken, type AccessIdentity } from "./access.ts";
import { AuditList, EntryForm, EntryPage, Layout, RegistryList } from "./pages.tsx";
import { applyChange, audit, listAudit, listEntries, type Change, type EntryInput } from "./store.ts";

type AdminEnv = { Bindings: Env; Variables: { identity: AccessIdentity } };

const Asset = v.object({ url: v.pipe(v.string(), v.url()), sha256: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)) });

/** The `/v1/version` document the release workflow publishes. */
export const VersionSchema = v.object({
  app: v.object({
    version: v.pipe(v.string(), v.regex(/^\d+\.\d+\.\d+$/)),
    url: v.pipe(v.string(), v.url()),
    sha256: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)),
  }),
  runtime: v.object({ version: v.string(), assets: v.record(v.string(), Asset) }),
  installers: v.object({ ps1: v.pipe(v.string(), v.url()), sh: v.pipe(v.string(), v.url()) }),
});

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Reads the entry form; returns the input and what is wrong with it beyond registry validation. */
async function readEntryForm(c: Context<AdminEnv>): Promise<{ input: EntryInput; problems: string[] }> {
  const form = await c.req.formData();
  const text = (key: string) => {
    const value = form.get(key);
    return typeof value === "string" ? value.trim() : "";
  };
  const problems: string[] = [];
  const flavors = form.getAll("flavors").filter((f): f is Flavor => typeof f === "string" && isFlavor(f));
  const rankText = text("rank");
  let rank: number | undefined;
  if (rankText !== "") {
    rank = Number(rankText);
    if (!Number.isInteger(rank)) problems.push("rank must be a whole number");
  }
  const input: EntryInput = {
    name: text("name"),
    source: text("source"),
    aliases: list(text("aliases")),
    flavors,
    folders: list(text("folders")),
    description: text("description") || undefined,
    rank,
  };
  return { input, problems };
}

export function adminApp(options: { fetch: FetchFn; now: () => number }) {
  const app = new Hono<AdminEnv>();

  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const api = c.req.path.startsWith("/admin/api/");
    const deny = (message: string) => (api ? apiError(c, 403, "forbidden", message) : c.text(message, 403));
    const config = accessConfig(c.env);
    if (!config) return deny("The admin area is not configured.");
    const token = c.req.header("cf-access-jwt-assertion");
    const identity = token ? await verifyAccessToken(token, config, options.fetch, options.now()) : undefined;
    if (!identity) return deny("This needs a valid Cloudflare Access login.");
    // Pages are for people; the API is for the release workflow's service token.
    if (api !== (identity.kind === "service")) return deny("This identity cannot use this part of the admin area.");
    c.set("identity", identity);
    await next();
  });
  app.use("*", csrf());

  const actor = (c: Context<AdminEnv>) => {
    const id = c.get("identity");
    return id.kind === "user" ? id.email : id.clientId;
  };
  const now = () => new Date(options.now());
  const page = (c: Context<AdminEnv>, title: string, body: Child, status: 200 | 400 | 404 = 200) =>
    c.html(
      <Layout title={title} actor={actor(c)}>
        {body}
      </Layout>,
      status,
    );

  app.get("/", (c) => c.redirect("/admin/registry"));

  app.get("/registry", async (c) => {
    const [entries, registry] = await Promise.all([listEntries(c.env.DB), loadRegistry(c.env.DB)]);
    return page(
      c,
      "Registry",
      <RegistryList entries={entries} query={c.req.query("q") ?? ""} version={registry.version} />,
    );
  });

  app.get("/registry/new", (c) =>
    page(c, "Add an entry", <EntryForm action="/admin/registry" input={{}} problems={[]} submit="Add" />),
  );

  app.post("/registry", async (c) => {
    const { input, problems } = await readEntryForm(c);
    const result = problems.length
      ? { ok: false as const, problems }
      : await applyChange(c.env.DB, { action: "add", input }, actor(c), now());
    if (result.ok) return c.redirect(`/admin/registry/${result.id}`, 303);
    return page(
      c,
      "Add an entry",
      <EntryForm action="/admin/registry" input={input} problems={result.problems} submit="Add" />,
      400,
    );
  });

  const entryById = async (c: Context<AdminEnv>) => {
    const id = Number(c.req.param("id"));
    return (await listEntries(c.env.DB)).find((e) => e.id === id);
  };

  app.get("/registry/:id{[0-9]+}", async (c) => {
    const entry = await entryById(c);
    if (!entry) return page(c, "Not found", <p>No such registry entry.</p>, 404);
    return page(c, entry.name, <EntryPage entry={entry} input={entry} problems={[]} />);
  });

  app.post("/registry/:id{[0-9]+}", async (c) => {
    const entry = await entryById(c);
    if (!entry) return page(c, "Not found", <p>No such registry entry.</p>, 404);
    const { input, problems } = await readEntryForm(c);
    const result = problems.length
      ? { ok: false as const, problems }
      : await applyChange(c.env.DB, { action: "edit", id: entry.id, input }, actor(c), now());
    if (result.ok) return c.redirect(`/admin/registry/${entry.id}`, 303);
    return page(c, entry.name, <EntryPage entry={entry} input={input} problems={result.problems} />, 400);
  });

  app.post("/registry/:id{[0-9]+}/:action{disable|enable|delete}", async (c) => {
    const entry = await entryById(c);
    if (!entry) return page(c, "Not found", <p>No such registry entry.</p>, 404);
    const action = c.req.param("action") as "disable" | "enable" | "delete";
    let change: Change;
    if (action === "disable") {
      const reason = (await c.req.formData()).get("reason");
      change = { action, id: entry.id, reason: typeof reason === "string" ? reason : "" };
    } else change = { action, id: entry.id };
    const result = await applyChange(c.env.DB, change, actor(c), now());
    if (result.ok) return c.redirect(action === "delete" ? "/admin/registry" : `/admin/registry/${entry.id}`, 303);
    return page(c, entry.name, <EntryPage entry={entry} input={entry} problems={result.problems} />, 400);
  });

  app.get("/audit", async (c) => page(c, "Audit", <AuditList rows={await listAudit(c.env.DB)} />));

  app.post("/api/version", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return apiError(c, 400, "bad_request", "The request body is not valid JSON.");
    }
    const parsed = v.safeParse(VersionSchema, body);
    if (!parsed.success) {
      const issue = parsed.issues[0];
      const path = issue.path?.map((p) => p.key).join(".") ?? "";
      return apiError(c, 400, "bad_request", `Invalid version document${path ? ` at ${path}` : ""}: ${issue.message}`);
    }
    const at = now().toISOString();
    const document = JSON.stringify(parsed.output);
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO app_version (id, body, updated_at) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
      ).bind(document, at),
      audit(c.env.DB, at, actor(c), "publish", null, { version: parsed.output.app.version }),
    ]);
    return c.json({ version: parsed.output.app.version });
  });

  return app;
}
