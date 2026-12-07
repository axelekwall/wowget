/**
 * The tables in migrations/, as Drizzle queries them. The migrations are the schema; this file
 * only describes it, so a column added there is added here by hand. Columns stay plain text and
 * integers, read and written as the API formats hold them. The FTS5 table `catalogue_fts` and the
 * triggers are queried with raw SQL.
 */
import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"

/** The release metadata /v1/version serves, as its JSON body. One row, id 1. */
export const appVersion = sqliteTable("app_version", {
  id: integer("id").primaryKey(),
  body: text("body").notNull(),
  updatedAt: text("updated_at").notNull(),
})

/** Upstream responses, as a JSON object of URL -> cached response. */
export const upstreamCache = sqliteTable("upstream_cache", {
  key: text("key").primaryKey(),
  body: text("body").notNull(),
  updatedAt: integer("updated_at").notNull(),
})

const catalogueColumns = {
  name: text("name").notNull(),
  author: text("author"),
  version: text("version"),
  updatedAt: text("updated_at"),
  downloadsMonthly: integer("downloads_monthly").notNull().default(0),
  versions: text("versions").notNull().default("[]"),
  flavors: integer("flavors").notNull().default(0),
  folders: text("folders").notNull().default("[]"),
  url: text("url"),
  searchText: text("search_text").notNull(),
}

export const catalogue = sqliteTable("catalogue", {
  id: integer("id").primaryKey(),
  ...catalogueColumns,
})

export const catalogueImports = sqliteTable("catalogue_imports", {
  id: text("id").primaryKey(),
  status: text("status").notNull(),
  entries: integer("entries").notNull(),
  changed: integer("changed").notNull(),
  removed: integer("removed").notNull(),
  startedAt: text("started_at").notNull(),
  appliedAt: text("applied_at"),
})

export const catalogueStaging = sqliteTable(
  "catalogue_staging",
  {
    importId: text("import_id").notNull(),
    id: integer("id").notNull(),
    ...catalogueColumns,
  },
  (table) => [primaryKey({ columns: [table.importId, table.id] })],
)

export const catalogueStagingRemoved = sqliteTable(
  "catalogue_staging_removed",
  {
    importId: text("import_id").notNull(),
    id: integer("id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.importId, table.id] })],
)

/** The curated registry. aliases, flavors and folders are JSON arrays of strings. */
export const registryAddons = sqliteTable("registry_addons", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  source: text("source").notNull(),
  aliases: text("aliases").notNull().default("[]"),
  flavors: text("flavors").notNull(),
  folders: text("folders").notNull(),
  description: text("description"),
  disabled: text("disabled"),
  rank: integer("rank").notNull(),
  checkedAt: text("checked_at"),
  updatedAt: text("updated_at").notNull(),
})

/** `version` and `updated_at` of the registry. */
export const registryMeta = sqliteTable("registry_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
})

export const audit = sqliteTable("audit", {
  id: integer("id").primaryKey(),
  at: text("at").notNull(),
  actor: text("actor").notNull(),
  action: text("action").notNull(),
  entry: text("entry"),
  detail: text("detail"),
})

/** The latest check of each registry entry. detail is JSON. */
export const registryChecks = sqliteTable("registry_checks", {
  entryId: integer("entry_id")
    .primaryKey()
    .references(() => registryAddons.id, { onDelete: "cascade" }),
  at: text("at").notNull(),
  outcome: text("outcome").notNull(),
  detail: text("detail"),
})
