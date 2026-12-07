import { eq, sql } from "drizzle-orm"

import { batch, type Database, schema } from "../db/index.ts"
import type { FetchFn } from "../http.ts"
import {
  CATALOG_URL,
  catalogFlavorMask,
  catalogSearchText,
  projectCatalog,
  type CatalogEntry,
} from "../search/wowi-catalog.ts"

/** The catalogue table's columns, in the order records hold them. */
export const CATALOGUE_COLUMNS = [
  "id",
  "name",
  "author",
  "version",
  "updated_at",
  "downloads_monthly",
  "versions",
  "flavors",
  "folders",
  "url",
  "search_text",
] as const

type Cell = string | number | null

/** NUL cannot appear in a SQLite text literal, so it is dropped before writing or comparing. */
const text = (value: string | undefined): string | null =>
  value === undefined ? null : value.replaceAll("\0", "")

/** An entry as the catalogue table stores it, one cell per CATALOGUE_COLUMNS entry. */
export function catalogueRecord(e: CatalogEntry): Cell[] {
  return [
    Number(e.id),
    text(e.name),
    text(e.author),
    text(e.version),
    text(e.updatedAt),
    e.downloadsMonthly,
    text(JSON.stringify(e.versions)),
    catalogFlavorMask(e),
    text(JSON.stringify(e.folders)),
    text(e.url),
    text(catalogSearchText(e)),
  ]
}

/** The first entry for each id, since the id is the catalogue table's key. */
export function uniqueById(entries: CatalogEntry[]): CatalogEntry[] {
  const seen = new Set<string>()
  return entries.filter((e) => !seen.has(e.id) && seen.add(e.id))
}

/** Runs one read-only query and returns its rows as objects. */
export type QueryFn = (sql: string) => Promise<Record<string, unknown>[]>

const PAGE_ROWS = 5000

/** The live catalogue as id -> serialised record, read in pages by id. */
export async function liveCatalogue(query: QueryFn): Promise<Map<string, string>> {
  const live = new Map<string, string>()
  let after = 0
  for (;;) {
    const rows = await query(
      `SELECT ${CATALOGUE_COLUMNS.join(", ")} FROM catalogue WHERE id > ${after} ORDER BY id LIMIT ${PAGE_ROWS}`,
    )
    for (const row of rows)
      live.set(String(row.id), JSON.stringify(CATALOGUE_COLUMNS.map((c) => row[c] ?? null)))
    if (rows.length < PAGE_ROWS) return live
    after = Number(rows[rows.length - 1]!.id)
  }
}

export interface CatalogueDiff {
  changed: CatalogEntry[]
  removed: string[]
}

/** What an import of `next` changes in the live catalogue. */
export function diffCatalogue(live: Map<string, string>, nextList: CatalogEntry[]): CatalogueDiff {
  const next = uniqueById(nextList)
  const nextIds = new Set(next.map((e) => e.id))
  return {
    changed: next.filter((e) => live.get(e.id) !== JSON.stringify(catalogueRecord(e))),
    removed: [...live.keys()].filter((id) => !nextIds.has(id)),
  }
}

/** An import staging for less than this is still running and is not abandoned. */
export const ACTIVE_IMPORT_MS = 60 * 60 * 1000

/** Thrown when another import is still staging; the import should try again later. */
export class ImportBusyError extends Error {}

/** Another import that started within ACTIVE_IMPORT_MS of `startedAt` and is still staging. */
export function activeImportSql(importId: string, startedAt: string): string {
  const cutoff = new Date(Date.parse(startedAt) - ACTIVE_IMPORT_MS).toISOString()
  return `SELECT id FROM catalogue_imports WHERE status = 'staging' AND id != ${sqlValue(importId)} AND started_at > ${sqlValue(cutoff)} LIMIT 1`
}

/** Throws ImportBusyError when `rows` (from activeImportSql) name a running import. */
export function checkNotBusy(rows: Record<string, unknown>[]): void {
  const other = rows[0]?.id as string | undefined
  if (other !== undefined)
    throw new ImportBusyError(`Import ${other} is still staging; try again later.`)
}

/** Thrown when a download is too small to replace the catalogue it would shrink. */
export class CatalogueTooSmallError extends Error {}

/** A truncated or empty download must not wipe the catalogue. */
export function checkSize(live: number, next: number): void {
  if (live > 0 && next < live / 2) {
    throw new CatalogueTooSmallError(
      `The download has ${next} entries, fewer than half of the ${live} in D1; not importing.`,
    )
  }
}

export function sqlValue(value: Cell | undefined): string {
  if (value === null || value === undefined) return "NULL"
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`cannot write ${value} as SQL`)
    return String(value)
  }
  return `'${value.replaceAll("\0", "").replaceAll("'", "''")}'`
}

const ROWS_PER_INSERT = 50
const IDS_PER_INSERT = 200

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/**
 * Statements that abandon unfinished imports, record this one and stage its rows. They change
 * nothing search reads; applySql does that in one statement. An earlier, unapplied attempt
 * with the same id is replaced, so a retried import can stage again. Run activeImportSql first:
 * these statements abandon every other staging import, including one still running.
 */
export function stagingStatements(
  importId: string,
  diff: CatalogueDiff,
  entries: number,
  startedAt: string,
): string[] {
  const id = sqlValue(importId)
  const statements = [
    `DELETE FROM catalogue_imports WHERE id = ${id} AND status != 'applied'`,
    "UPDATE catalogue_imports SET status = 'abandoned' WHERE status = 'staging'",
    "DELETE FROM catalogue_staging WHERE import_id NOT IN (SELECT id FROM catalogue_imports WHERE status = 'staging')",
    "DELETE FROM catalogue_staging_removed WHERE import_id NOT IN (SELECT id FROM catalogue_imports WHERE status = 'staging')",
    `INSERT INTO catalogue_imports (id, status, entries, changed, removed, started_at) VALUES (${[
      id,
      "'staging'",
      entries,
      diff.changed.length,
      diff.removed.length,
      sqlValue(startedAt),
    ].join(", ")})`,
  ]
  for (const chunk of chunks(diff.changed, ROWS_PER_INSERT)) {
    const rows = chunk.map((e) => `(${[id, ...catalogueRecord(e).map(sqlValue)].join(", ")})`)
    statements.push(
      `INSERT INTO catalogue_staging (import_id, ${CATALOGUE_COLUMNS.join(", ")}) VALUES\n${rows.join(",\n")}`,
    )
  }
  for (const chunk of chunks(diff.removed, IDS_PER_INSERT)) {
    statements.push(
      `INSERT INTO catalogue_staging_removed (import_id, id) VALUES ${chunk.map((r) => `(${id}, ${Number(r)})`).join(", ")}`,
    )
  }
  return statements
}

/** The one statement that applies a staged import (through the catalogue_import_apply trigger). */
export function applySql(importId: string, appliedAt: string): string {
  return `UPDATE catalogue_imports SET status = 'applied', applied_at = ${sqlValue(appliedAt)} WHERE id = ${sqlValue(importId)} AND status = 'staging'`
}

/** Downloads the WoWInterface file list and keeps the fields search uses, once per id. */
export async function downloadCatalogue(fetch: FetchFn): Promise<CatalogEntry[]> {
  const response = await fetch(CATALOG_URL, {
    headers: { "User-Agent": "wowget-catalogue-import" },
  })
  if (!response.ok) throw new Error(`GET ${CATALOG_URL} failed: HTTP ${response.status}`)
  return uniqueById(projectCatalog(await response.json()))
}

export interface StagedImport {
  importId: string
  entries: number
  changed: number
  removed: number
}

export const STATEMENTS_PER_BATCH = 50

/**
 * Downloads the catalogue, compares it with the live rows and stages the differences under
 * `importId`. Returns null when nothing changed.
 */
export async function stageImport(
  db: Database,
  fetch: FetchFn,
  importId: string,
  startedAt: string,
): Promise<StagedImport | null> {
  const query: QueryFn = (text) => db.all<Record<string, unknown>>(sql.raw(text))
  checkNotBusy(await query(activeImportSql(importId, startedAt)))
  const entries = await downloadCatalogue(fetch)
  const live = await liveCatalogue(query)
  checkSize(live.size, entries.length)
  const diff = diffCatalogue(live, entries)
  if (diff.changed.length === 0 && diff.removed.length === 0) return null
  const statements = stagingStatements(importId, diff, entries.length, startedAt)
  for (const chunk of chunks(statements, STATEMENTS_PER_BATCH))
    await batch(
      db,
      chunk.map((text) => db.run(sql.raw(text))),
    )
  return {
    importId,
    entries: entries.length,
    changed: diff.changed.length,
    removed: diff.removed.length,
  }
}

/** Thrown when an import is no longer staged, because a newer one abandoned it. */
export class ImportNotStagedError extends Error {}

/** Applies a staged import. Applying one that is already applied does nothing. */
export async function applyImport(
  db: Database,
  importId: string,
  appliedAt: string,
): Promise<void> {
  await db.run(sql.raw(applySql(importId, appliedAt)))
  const { catalogueImports } = schema
  const [row] = await db
    .select({ status: catalogueImports.status })
    .from(catalogueImports)
    .where(eq(catalogueImports.id, importId))
  if (row?.status !== "applied")
    throw new ImportNotStagedError(
      `Import ${importId} was not applied (status: ${row?.status ?? "missing"}).`,
    )
}
