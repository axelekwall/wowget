import { inArray, lt, sql } from "drizzle-orm"

import { batch, type Database, schema, type Statement } from "./db/index.ts"
import type { CacheBundle } from "./http.ts"

const { upstreamCache } = schema

/** Bundle entries unused for longer are dropped when the bundle is written. */
const ENTRY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
/** Rows untouched for longer are deleted, a few at a time, whenever bundles are written. */
const ROW_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
/** D1 rows hold at most 2 MB; a bundle that grows past this is not cached. */
const MAX_BUNDLE_BYTES = 1_000_000

export async function loadBundles(db: Database, keys: string[]): Promise<Map<string, CacheBundle>> {
  const bundles = new Map<string, CacheBundle>()
  if (keys.length === 0) return bundles
  const rows = await db
    .select({ key: upstreamCache.key, body: upstreamCache.body })
    .from(upstreamCache)
    .where(inArray(upstreamCache.key, keys))
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(row.body)
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
        bundles.set(row.key, parsed as CacheBundle)
    } catch {
      // An unreadable row is replaced on the next write.
    }
  }
  return bundles
}

export async function saveBundles(
  db: Database,
  bundles: [string, CacheBundle][],
  now: number,
): Promise<void> {
  if (bundles.length === 0) return
  const statements: Statement[] = []
  for (const [key, bundle] of bundles) {
    const kept = Object.fromEntries(
      Object.entries(bundle).filter(([, e]) => now - e.fetchedAt < ENTRY_RETENTION_MS),
    )
    const body = JSON.stringify(kept)
    if (new TextEncoder().encode(body).length > MAX_BUNDLE_BYTES) continue
    statements.push(
      db
        .insert(upstreamCache)
        .values({ key, body, updatedAt: now })
        .onConflictDoUpdate({
          target: upstreamCache.key,
          set: { body: sql`excluded.body`, updatedAt: sql`excluded.updated_at` },
        }),
    )
  }
  const stale = db
    .select({ key: upstreamCache.key })
    .from(upstreamCache)
    .where(lt(upstreamCache.updatedAt, now - ROW_RETENTION_MS))
    .orderBy(upstreamCache.updatedAt)
    .limit(20)
  await batch(db, [
    ...statements,
    db.delete(upstreamCache).where(inArray(upstreamCache.key, stale)),
  ])
}
