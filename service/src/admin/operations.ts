import { eq, sql } from "drizzle-orm"
import * as z from "zod"

import { type Database, database, schema } from "../db/index.ts"
import type { Env } from "../env.ts"
import { FLAVORS } from "../flavor.ts"
import { latestChecks, type CheckResult } from "../registry-check/record.ts"
import { loadRegistry } from "../registry.ts"
import { audit, listEntries, type AdminEntry, type Failure } from "./store.ts"

// z.url() trims and rewrites the value; the document is stored as given, so only check it parses.
const url = () => z.string().refine((s) => URL.canParse(s), "Invalid URL")
const sha256 = () => z.string().regex(/^[0-9a-f]{64}$/)
const Asset = z.object({ url: url(), sha256: sha256() })

/** The `/v1/version` document the release workflow publishes. */
export const VersionSchema = z.object({
  app: z.object({
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    url: url(),
    sha256: sha256(),
  }),
  runtime: z.object({ version: z.string(), assets: z.record(z.string(), Asset) }),
  installers: z.object({ ps1: url(), sh: url() }),
})

// The admin form trims its fields and splits lists on commas, so an item can hold neither.
const listItem = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((s) => !s.includes(","), "Must not contain a comma")

/**
 * The fields of an entry an admin sets, held to what the admin form can send; `parseRegistry`
 * then checks the values against the whole registry.
 */
export const EntryInputSchema = z.strictObject({
  name: z.string().trim().max(100),
  source: z.string().trim().max(300),
  aliases: z.array(listItem).max(50),
  flavors: z.array(z.enum(FLAVORS)),
  folders: z.array(listItem).max(50),
  description: z.string().trim().max(1000).optional(),
  rank: z.int().optional(),
})

/** Compares two x.y.z versions numerically. */
function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number)
  const pb = b.split(".").map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return Math.sign(d)
  }
  return 0
}

/** A Zod issue as one line: where it is, if anywhere, and what is wrong. */
export function describeIssue(issue: z.core.$ZodIssue): string {
  const path = issue.path.join(".")
  return path ? `${path}: ${issue.message}` : issue.message
}

export type EntryView = AdminEntry & { check: CheckResult | null }

/** Every entry in rank order with its latest check, and the registry version. */
export async function registryView(
  db: Database,
): Promise<{ version: number; entries: EntryView[] }> {
  const [entries, registry, checks] = await Promise.all([
    listEntries(db),
    loadRegistry(db),
    latestChecks(db),
  ])
  return {
    version: registry.version,
    entries: entries.map((e) => ({ ...e, check: checks.get(e.id) ?? null })),
  }
}

async function findEntry(db: Database, id: number): Promise<AdminEntry | undefined> {
  return (await listEntries(db)).find((e) => e.id === id)
}

export async function entryView(db: Database, id: number): Promise<EntryView | undefined> {
  const entry = await findEntry(db, id)
  if (!entry) return undefined
  return { ...entry, check: (await latestChecks(db)).get(id) ?? null }
}

/** Starts a registry check of one entry. Records nothing itself; the check records its result. */
export async function recheckEntry(
  env: Env,
  id: number,
  now: number,
): Promise<{ ok: true; instanceId: string } | Failure> {
  const entry = await findEntry(database(env.DB), id)
  if (!entry) return { ok: false, code: "not_found", problems: ["No such registry entry."] }
  // The instance ID names the entry and the minute, so a double submit starts one check.
  const minute = new Date(now).toISOString().slice(0, 16).replace(/[-:T]/g, "")
  const instanceId = `recheck-${entry.id}-${minute}`
  const exists = await env.REGISTRY_CHECK.get(instanceId).then(
    () => true,
    () => false,
  )
  if (!exists) await env.REGISTRY_CHECK.create({ id: instanceId, params: { entryIds: [entry.id] } })
  return { ok: true, instanceId }
}

/**
 * Stores the `/v1/version` document and audits it. A version older than the stored one is a
 * conflict; the same version again replaces it.
 */
export async function publishVersion(
  db: Database,
  document: unknown,
  actor: string,
  now: Date,
): Promise<{ ok: true; version: string } | Failure> {
  const parsed = VersionSchema.safeParse(document)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!
    const path = issue.path.join(".")
    const problem = `Invalid version document${path ? ` at ${path}` : ""}: ${issue.message}`
    return { ok: false, code: "invalid", problems: [problem] }
  }
  const version = parsed.data.app.version
  const at = now.toISOString()
  // D1 has no interactive transactions: the guard fails the batch, which then writes nothing, when
  // another publication landed after the read; the next attempt compares against that one.
  const { appVersion } = schema
  const readBody = async () =>
    (await db.select({ body: appVersion.body }).from(appVersion).where(eq(appVersion.id, 1)))[0]
  for (let attempt = 0; ; attempt++) {
    const current = await readBody()
    if (current) {
      const stored = (JSON.parse(current.body) as { app: { version: string } }).app.version
      if (compareVersions(version, stored) < 0) {
        return {
          ok: false,
          code: "conflict",
          problems: [`${stored} is already announced; ${version} is older.`],
        }
      }
    }
    try {
      await db.batch([
        db.run(
          sql`SELECT CASE WHEN (SELECT body FROM app_version WHERE id = 1) IS ${current?.body ?? null} THEN 1 ELSE json('version changed') END`,
        ),
        db
          .insert(appVersion)
          .values({ id: 1, body: JSON.stringify(parsed.data), updatedAt: at })
          .onConflictDoUpdate({
            target: appVersion.id,
            set: { body: sql`excluded.body`, updatedAt: sql`excluded.updated_at` },
          }),
        audit(db, at, actor, "publish", null, { version }),
      ])
      break
    } catch (err) {
      const after = await readBody()
      if (attempt >= 2 || after?.body === current?.body) throw err
    }
  }
  return { ok: true, version }
}
