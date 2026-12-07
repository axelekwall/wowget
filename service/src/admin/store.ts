import { parseRegistry, type RegistryEntry } from "../registry.ts"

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

interface Row {
  id: number
  name: string
  source: string
  aliases: string
  flavors: string
  folders: string
  description: string | null
  disabled: string | null
  rank: number
  checked_at: string | null
  updated_at: string
}

function fromRow(r: Row): AdminEntry {
  const entry: AdminEntry = {
    id: r.id,
    name: r.name,
    source: r.source,
    aliases: JSON.parse(r.aliases) as string[],
    flavors: JSON.parse(r.flavors) as AdminEntry["flavors"],
    folders: JSON.parse(r.folders) as string[],
    rank: r.rank,
    checkedAt: r.checked_at,
    updatedAt: r.updated_at,
  }
  if (r.description) entry.description = r.description
  if (r.disabled !== null) entry.disabled = r.disabled
  return entry
}

export async function listEntries(db: D1Database): Promise<AdminEntry[]> {
  const { results } = await db.prepare("SELECT * FROM registry_addons ORDER BY rank, id").all<Row>()
  return results.map(fromRow)
}

export async function listAudit(db: D1Database, limit = 200): Promise<AuditRow[]> {
  const { results } = await db
    .prepare("SELECT * FROM audit ORDER BY id DESC LIMIT ?")
    .bind(limit)
    .all<AuditRow>()
  return results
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
  db: D1Database,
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
  const statements: D1PreparedStatement[] = [versionGuard(db, version)]
  let entryName = target?.name ?? next!.name
  let detail: unknown
  let id = target?.id ?? 0
  switch (change.action) {
    case "add": {
      const rank = change.input.rank ?? Math.max(0, ...entries.map((e) => e.rank)) + 1
      statements.push(
        db
          .prepare(
            `INSERT INTO registry_addons (name, source, aliases, flavors, folders, description, rank, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          )
          .bind(
            next!.name,
            next!.source,
            JSON.stringify(next!.aliases),
            JSON.stringify(next!.flavors),
            JSON.stringify(next!.folders),
            next!.description ?? null,
            rank,
            at,
          ),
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
          .prepare(
            `UPDATE registry_addons SET name = ?, source = ?, aliases = ?, flavors = ?, folders = ?, description = ?,
             rank = ?, updated_at = ? WHERE id = ?`,
          )
          .bind(
            next!.name,
            next!.source,
            JSON.stringify(next!.aliases),
            JSON.stringify(next!.flavors),
            JSON.stringify(next!.folders),
            next!.description ?? null,
            rank,
            at,
            id,
          ),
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
          .prepare("UPDATE registry_addons SET disabled = ?, updated_at = ? WHERE id = ?")
          .bind(next!.disabled ?? null, at, id),
      )
      detail = change.action === "disable" ? { reason: next!.disabled } : undefined
      break
    case "delete":
      statements.push(db.prepare("DELETE FROM registry_addons WHERE id = ?").bind(id))
      detail = { ...toRaw(target!), rank: target!.rank }
      break
  }
  statements.push(...bumpVersion(db, at))
  statements.push(audit(db, at, actor, change.action, entryName, detail))
  let results: D1Result<{ id: number }>[]
  try {
    results = await db.batch<{ id: number }>(statements)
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
  if (change.action === "add") id = results[1]!.results[0]!.id
  return { ok: true, id }
}

/** A statement that fails its batch, which then writes nothing, unless the version is still `version`. */
export function versionGuard(db: D1Database, version: string | null): D1PreparedStatement {
  return db
    .prepare(
      "SELECT CASE WHEN (SELECT value FROM registry_meta WHERE key = 'version') IS ? THEN 1 ELSE json('registry changed') END",
    )
    .bind(version)
}

export async function readVersion(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare("SELECT value FROM registry_meta WHERE key = 'version'")
    .first<{ value: string }>()
  return row?.value ?? null
}

/** Raises the registry version, so clients holding the old ETag fetch the change. */
export function bumpVersion(db: D1Database, at: string): D1PreparedStatement[] {
  return [
    db.prepare(
      `INSERT INTO registry_meta (key, value) VALUES ('version', '1')
       ON CONFLICT (key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
    ),
    db
      .prepare(
        "INSERT INTO registry_meta (key, value) VALUES ('updated_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .bind(at),
  ]
}

export function audit(
  db: D1Database,
  at: string,
  actor: string,
  action: string,
  entry: string | null,
  detail: unknown,
): D1PreparedStatement {
  return db
    .prepare("INSERT INTO audit (at, actor, action, entry, detail) VALUES (?, ?, ?, ?, ?)")
    .bind(at, actor, action, entry, detail === undefined ? null : JSON.stringify(detail))
}
