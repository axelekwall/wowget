import type { AppDatabase } from "@axelekwall/app-kit/sqlite"
import { d1Database } from "@axelekwall/app-kit/sqlite/d1"
import type { BatchItem } from "drizzle-orm/batch"

export * as schema from "./schema.ts"

/** The service's database: Drizzle over the DB binding, with batches and no transactions. */
export type Database = AppDatabase

export function database(binding: D1Database): Database {
  return d1Database(binding)
}

/** A statement a batch can hold. */
export type Statement = BatchItem<"sqlite">

/**
 * Runs `statements` as one batch: all of them or none. For lists built at run time, which the
 * batch's tuple type cannot hold; each result is the statement's rows, or its run result.
 */
export async function batch(db: Database, statements: Statement[]): Promise<unknown[]> {
  const [first, ...rest] = statements
  if (first === undefined) return []
  return (await db.batch([first, ...rest])) as unknown[]
}
