import { asc, desc, eq, sql } from "drizzle-orm"

import { batch, type Database, schema, type Statement } from "../db/index.ts"
import { parseRegistry, type RegistryEntry } from "../registry.ts"

const { audit: auditTable, registryAddons, registryMeta } = schema

/** A registry row with the columns the admin pages edit. */
export interface AdminEntry extends RegistryEntry {
  id: number
  rank: number
  checkedAt: string | null
  updatedAt: string
}

export interface AuditRow {
  id: number
  at: string
  actor: string
  action: string
  entry: string | null
  detail: string | null
}

type Row = typeof registryAddons.$inferSelect

function fromRow(r: Row): AdminEntry {
  const entry: AdminEntry = {
    id: r.id,
    name: r.name,
    source: r.source,
    aliases: JSON.parse(r.aliases) as string[],
    flavors: JSON.parse(r.flavors) as AdminEntry["flavors"],
    folders: JSON.parse(r.folders) as string[],
    rank: r.rank,
    checkedAt: r.checkedAt,
    updatedAt: r.updatedAt,
  }
  if (r.description) entry.description = r.description
  if (r.disabled !== null) entry.disabled = r.disabled
  return entry
}

export async function listEntries(db: Database): Promise<AdminEntry[]> {
  const rows = await db
    .select()
    .from(registryAddons)
    .orderBy(asc(registryAddons.rank), asc(registryAddons.id))
  return rows.map(fromRow)
}

export async function listAudit(db: Database, limit = 200): Promise<AuditRow[]> {
  return db.select().from(auditTable).orderBy(desc(auditTable.id)).limit(limit)
}

/** The registry fields an admin form sets; the rest of an entry stays as stored. */
export type EntryInput = Omit<RegistryEntry, "disabled"> & { rank?: number }

export type Change =
  | { action: "add"; input: EntryInput }
  | { action: "edit"; id: number; input: EntryInput }
  | { action: "disable"; id: number; reason: string }
  | { action: "enable"; id: number }
  | { action: "delete"; id: number }

/** Why an admin operation did nothing: bad input, a missing entry, or a concurrent change. */
export type Failure = { ok: false; code: "invalid" | "not_found" | "conflict"; problems: string[] }

export type ChangeResult = { ok: true; id: number } | Failure

function toRaw(e: RegistryEntry): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    name: e.name,
    source: e.source,
    flavors: e.flavors,
    folders: e.folders,
    aliases: e.aliases,
  }
  if (e.description !== undefined) raw.description = e.description
  if (e.disabled !== undefined) raw.disabled = e.disabled
  return raw
}

function entryFromInput(input: EntryInput, disabled: string | undefined): RegistryEntry {
  const entry: RegistryEntry = {
    name: input.name,
    source: input.source,
    flavors: input.flavors,
    folders: input.folders,
    aliases: input.aliases,
  }
  if (input.description) entry.description = input.description
  if (disabled !== undefined) entry.disabled = disabled
  return entry
}

/**
 * Applies one admin change: validates the whole registry with the change applied (names and
 * aliases share one namespace), then writes the change, the next registry version and an audit
 * row in one batch.
 */
export async function applyChange(
  db: Database,
  change: Change,
  actor: string,
  now: Date,
): Promise<ChangeResult> {
  const [entries, version] = await Promise.all([listEntries(db), readVersion(db)])
  const at = now.toISOString()
  const target = change.action === "add" ? undefined : entries.find((e) => e.id === change.id)
  if (change.action !== "add" && !target)
    return { ok: false, code: "not_found", problems: ["No such registry entry."] }

  let next: RegistryEntry | undefined
  if (change.action === "add") next = entryFromInput(change.input, undefined)
  else if (change.action === "edit") next = entryFromInput(change.input, target!.disabled)
  else if (change.action === "disable") {
    const reason = change.reason.replace(/\s+/g, " ").trim()
    if (!reason)
      return { ok: false, code: "invalid", problems: ["A disabled entry needs a reason."] }
    next = { ...target!, disabled: reason }
  } else if (change.action === "enable") {
    next = { ...target! }
    delete next.disabled
  }

  if (next) {
    const others0 = entries.filter((e) => e.id !== target?.id)
    const clash = others0.find((e) => e.source.toLowerCase() === next!.source.toLowerCase())
    if (clash)
      return {
        ok: false,
        code: "invalid",
        problems: [`source "${next.source}" is already used by ${clash.name}`],
      }
    const others = entries.filter((e) => e.id !== target?.id)
    const { problems } = parseRegistry({ addon: [...others, next].map(toRaw) }, { strict: true })
    if (problems.length)
      return {
        ok: false,
        code: "invalid",
        problems: problems.map((p) => p.replace(/^addon #\d+(?: \([^)]*\))?: /, "")),
      }
  }

  // D1 has no interactive transactions: the batch fails, and writes nothing, when another change
  // landed after this one was validated. json() of a non-JSON string raises the error.
  const statements: Statement[] = [versionGuard(db, version)]
  let entryName = target?.name ?? next!.name
  let detail: unknown
  let id = target?.id ?? 0
  switch (change.action) {
    case "add": {
      const rank = change.input.rank ?? Math.max(0, ...entries.map((e) => e.rank)) + 1
      statements.push(
        db
          .insert(registryAddons)
          .values({
            name: next!.name,
            source: next!.source,
            aliases: JSON.stringify(next!.aliases),
            flavors: JSON.stringify(next!.flavors),
            folders: JSON.stringify(next!.folders),
            description: next!.description ?? null,
            rank,
            updatedAt: at,
          })
          .returning({ id: registryAddons.id }),
      )
      detail = { ...toRaw(next!), rank }
      break
    }
    case "edit": {
      const rank = change.input.rank ?? target!.rank
      if (
        JSON.stringify({ ...toRaw(next!), rank }) ===
        JSON.stringify({ ...toRaw(target!), rank: target!.rank })
      ) {
        return { ok: true, id }
      }
      statements.push(
        db
          .update(registryAddons)
          .set({
            name: next!.name,
            source: next!.source,
            aliases: JSON.stringify(next!.aliases),
            flavors: JSON.stringify(next!.flavors),
            folders: JSON.stringify(next!.folders),
            description: next!.description ?? null,
            rank,
            updatedAt: at,
          })
          .where(eq(registryAddons.id, id)),
      )
      entryName = next!.name
      detail = {
        before: { ...toRaw(target!), rank: target!.rank },
        after: { ...toRaw(next!), rank },
      }
      break
    }
    case "disable":
    case "enable":
      statements.push(
        db
          .update(registryAddons)
          .set({ disabled: next!.disabled ?? null, updatedAt: at })
          .where(eq(registryAddons.id, id)),
      )
      detail = change.action === "disable" ? { reason: next!.disabled } : undefined
      break
    case "delete":
      statements.push(db.delete(registryAddons).where(eq(registryAddons.id, id)))
      detail = { ...toRaw(target!), rank: target!.rank }
      break
  }
  statements.push(...bumpVersion(db, at))
  statements.push(audit(db, at, actor, change.action, entryName, detail))
  let results: unknown[]
  try {
    results = await batch(db, statements)
  } catch (err) {
    if ((await readVersion(db)) !== version) {
      return {
        ok: false,
        code: "conflict",
        problems: ["The registry changed while this was saved; check the entry and try again."],
      }
    }
    throw err
  }
  if (change.action === "add") id = (results[1] as { id: number }[])[0]!.id
  return { ok: true, id }
}

/** A statement that fails its batch, which then writes nothing, unless the version is still `version`. */
export function versionGuard(db: Database, version: string | null): Statement {
  return db.run(
    sql`SELECT CASE WHEN (SELECT value FROM registry_meta WHERE key = 'version') IS ${version} THEN 1 ELSE json('registry changed') END`,
  )
}

export async function readVersion(db: Database): Promise<string | null> {
  const [row] = await db
    .select({ value: registryMeta.value })
    .from(registryMeta)
    .where(eq(registryMeta.key, "version"))
  return row?.value ?? null
}

/** Raises the registry version, so clients holding the old ETag fetch the change. */
export function bumpVersion(db: Database, at: string): Statement[] {
  return [
    db
      .insert(registryMeta)
      .values({ key: "version", value: "1" })
      .onConflictDoUpdate({
        target: registryMeta.key,
        set: { value: sql`CAST(CAST(${registryMeta.value} AS INTEGER) + 1 AS TEXT)` },
      }),
    db
      .insert(registryMeta)
      .values({ key: "updated_at", value: at })
      .onConflictDoUpdate({ target: registryMeta.key, set: { value: sql`excluded.value` } }),
  ]
}

export function audit(
  db: Database,
  at: string,
  actor: string,
  action: string,
  entry: string | null,
  detail: unknown,
): Statement {
  return db.insert(auditTable).values({
    at,
    actor,
    action,
    entry,
    detail: detail === undefined ? null : JSON.stringify(detail),
  })
}
