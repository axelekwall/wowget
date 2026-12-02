import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Child } from "hono/jsx";
import { csrf } from "hono/csrf";
import * as z from "zod";
import { apiError } from "../api-error.ts";
import type { Env } from "../env.ts";
import { isFlavor, type Flavor } from "../flavor.ts";
import { loadRegistry } from "../registry.ts";
import { ipHash } from "../ratelimit.ts";
import { latestChecks } from "../registry-check/record.ts";
import { bearer, endSession, sameSecret, startSession, validSession } from "./auth.ts";
import { AuditList, EntryForm, EntryPage, Layout, LoginPage, RegistryList } from "./pages.tsx";
import { applyChange, audit, listAudit, listEntries, type Change, type EntryInput } from "./store.ts";

const MAX_ADMIN_BODY_BYTES = 64 * 1024;

type AdminEnv = { Bindings: Env; Variables: { actor: "admin" | "release" } };

// z.url() trims and rewrites the value; the document is stored as given, so only check it parses.
const url = () => z.string().refine((s) => URL.canParse(s), "Invalid URL");
const sha256 = () => z.string().regex(/^[0-9a-f]{64}$/);
const Asset = z.object({ url: url(), sha256: sha256() });

/** The `/v1/version` document the release workflow publishes. */
export const VersionSchema = z.object({
  app: z.object({
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    url: url(),
    sha256: sha256(),
  }),
  runtime: z.object({ version: z.string(), assets: z.record(z.string(), Asset) }),
  installers: z.object({ ps1: url(), sh: url() }),
});

/** Compares two x.y.z versions numerically. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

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

export function adminApp(options: { now: () => number }) {
  const app = new Hono<AdminEnv>();

  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.use("*", csrf());
  // The sign-in form is open to anyone; no admin request needs more than this.
  app.use(
    "*",
    bodyLimit({ maxSize: MAX_ADMIN_BODY_BYTES, onError: (c) => c.text("The request body is too large.", 413) }),
  );

  app.get("/login", (c) => c.html(<LoginPage problem={undefined} />));

  app.post("/login", async (c) => {
    if (!c.env.ADMIN_KEY) return c.text("The admin area is not configured.", 403);
    const ip = c.req.header("cf-connecting-ip") ?? "unknown";
    const { success } = await c.env.LOGIN_LIMITER.limit({ key: await ipHash(ip, c.env.IP_HASH_SALT) });
    if (!success) return c.html(<LoginPage problem="Too many attempts; try again in a minute." />, 429);
    const key = (await c.req.formData()).get("key");
    if (typeof key !== "string" || !(await sameSecret(key, c.env.ADMIN_KEY))) {
      return c.html(<LoginPage problem="That is not the admin key." />, 403);
    }
    await startSession(c, c.env.ADMIN_KEY, options.now());
    return c.redirect("/admin/registry", 303);
  });

  app.post("/logout", (c) => {
    endSession(c);
    return c.redirect("/admin/login", 303);
  });

  // Pages need a session from the admin key; the API needs the release key, so a leaked CI
  // secret cannot edit the registry.
  app.use("/api/*", async (c, next) => {
    const token = bearer(c.req.header("authorization"));
    if (!c.env.RELEASE_KEY || !token || !(await sameSecret(token, c.env.RELEASE_KEY))) {
      return apiError(c, 403, "forbidden", "This needs the release key.");
    }
    c.set("actor", "release");
    await next();
  });
  app.use("*", async (c, next) => {
    if (c.req.path.startsWith("/admin/api/")) return next();
    if (!c.env.ADMIN_KEY) return c.text("The admin area is not configured.", 403);
    if (!(await validSession(c, c.env.ADMIN_KEY, options.now()))) return c.redirect("/admin/login", 303);
    c.set("actor", "admin");
    await next();
  });

  const actor = (c: Context<AdminEnv>) => c.get("actor");
  const now = () => new Date(options.now());
  const page = (c: Context<AdminEnv>, title: string, body: Child, status: 200 | 400 | 404 = 200) =>
    c.html(<Layout title={title}>{body}</Layout>, status);

  app.get("/", (c) => c.redirect("/admin/registry"));

  app.get("/registry", async (c) => {
    const [entries, registry, checks] = await Promise.all([
      listEntries(c.env.DB),
      loadRegistry(c.env.DB),
      latestChecks(c.env.DB),
    ]);
    return page(
      c,
      "Registry",
      <RegistryList entries={entries} checks={checks} query={c.req.query("q") ?? ""} version={registry.version} />,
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
  const checkOf = async (c: Context<AdminEnv>, id: number) => (await latestChecks(c.env.DB)).get(id);

  app.post("/registry/:id{[0-9]+}/recheck", async (c) => {
    const entry = await entryById(c);
    if (!entry) return page(c, "Not found", <p>No such registry entry.</p>, 404);
    // The instance ID names the entry and the minute, so a double submit starts one check.
    const minute = new Date(options.now()).toISOString().slice(0, 16).replace(/[-:T]/g, "");
    const id = `recheck-${entry.id}-${minute}`;
    const exists = await c.env.REGISTRY_CHECK.get(id).then(
      () => true,
      () => false,
    );
    if (!exists) await c.env.REGISTRY_CHECK.create({ id, params: { entryIds: [entry.id] } });
    return c.redirect(`/admin/registry/${entry.id}?recheck=1`, 303);
  });

  app.get("/registry/:id{[0-9]+}", async (c) => {
    const entry = await entryById(c);
    if (!entry) return page(c, "Not found", <p>No such registry entry.</p>, 404);
    const notice = c.req.query("recheck") ? "A check has started; reload in a minute to see its result." : undefined;
    return page(
      c,
      entry.name,
      <EntryPage entry={entry} check={await checkOf(c, entry.id)} input={entry} problems={[]} notice={notice} />,
    );
  });

  app.post("/registry/:id{[0-9]+}", async (c) => {
    const entry = await entryById(c);
    if (!entry) return page(c, "Not found", <p>No such registry entry.</p>, 404);
    const { input, problems } = await readEntryForm(c);
    const result = problems.length
      ? { ok: false as const, problems }
      : await applyChange(c.env.DB, { action: "edit", id: entry.id, input }, actor(c), now());
    if (result.ok) return c.redirect(`/admin/registry/${entry.id}`, 303);
    return page(
      c,
      entry.name,
      <EntryPage entry={entry} check={await checkOf(c, entry.id)} input={input} problems={result.problems} />,
      400,
    );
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
    return page(
      c,
      entry.name,
      <EntryPage entry={entry} check={await checkOf(c, entry.id)} input={entry} problems={result.problems} />,
      400,
    );
  });

  app.get("/audit", async (c) => page(c, "Audit", <AuditList rows={await listAudit(c.env.DB)} />));

  app.post("/api/version", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return apiError(c, 400, "bad_request", "The request body is not valid JSON.");
    }
    const parsed = VersionSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      const path = issue.path.join(".");
      return apiError(c, 400, "bad_request", `Invalid version document${path ? ` at ${path}` : ""}: ${issue.message}`);
    }
    const current = await c.env.DB.prepare("SELECT body FROM app_version WHERE id = 1").first<{ body: string }>();
    if (current) {
      const stored = (JSON.parse(current.body) as { app: { version: string } }).app.version;
      if (compareVersions(parsed.data.app.version, stored) < 0) {
        return apiError(c, 409, "conflict", `${stored} is already announced; ${parsed.data.app.version} is older.`);
      }
    }
    const at = now().toISOString();
    const document = JSON.stringify(parsed.data);
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO app_version (id, body, updated_at) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
      ).bind(document, at),
      audit(c.env.DB, at, actor(c), "publish", null, { version: parsed.data.app.version }),
    ]);
    return c.json({ version: parsed.data.app.version });
  });

  return app;
}
