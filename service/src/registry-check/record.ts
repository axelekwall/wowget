import { eq, sql } from "drizzle-orm"

import { audit, bumpVersion, listEntries, readVersion, versionGuard } from "../admin/store.ts"
import { type Database, schema, type Statement } from "../db/index.ts"
import { disabledReason, type EntryReport } from "./check.ts"

export type CheckOutcome = "ok" | "updated" | "enabled" | "failing" | "disabled" | "stale" | "error"

export interface CheckResult {
  entryId: number
  at: string
  outcome: CheckOutcome
  detail: string | null
}

const ACTOR = "registry-check"

const { registryAddons, registryChecks } = schema

/**
 * Records one entry's check and applies what it found: the flavors and folders that install, or
 * disabled when it installs on no flavor. A failed check changes nothing in the entry. Returns
 * undefined when the entry was deleted meanwhile.
 */
export async function recordCheck(
  db: Database,
  entryId: number,
  found: { report: EntryReport; seen: string } | { error: string },
  now: Date,
): Promise<CheckOutcome | undefined> {
  const [entries, version] = await Promise.all([listEntries(db), readVersion(db)])
  const entry = entries.find((e) => e.id === entryId)
  if (!entry) return undefined
  const at = now.toISOString()
  const result = (outcome: CheckOutcome, detail: unknown) =>
    db
      .insert(registryChecks)
      .values({
        entryId,
        at,
        outcome,
        detail: detail === undefined ? null : JSON.stringify(detail),
      })
      .onConflictDoUpdate({
        target: registryChecks.entryId,
        set: {
          at: sql`excluded.at`,
          outcome: sql`excluded.outcome`,
          detail: sql`excluded.detail`,
        },
      })

  if ("error" in found) {
    await db.batch([result("error", found.error)])
    return "error"
  }
  const { report } = found
  // The entry changed after the check read it (an admin edit): its report is stale.
  if (entry.updatedAt !== found.seen) {
    await db.batch([
      result("stale", "The entry changed during the check; the next check covers it."),
    ])
    return "stale"
  }
  const checked = db
    .update(registryAddons)
    .set({ checkedAt: at })
    .where(eq(registryAddons.id, entryId))
  const [previous] = await db
    .select({ at: registryChecks.at, outcome: registryChecks.outcome })
    .from(registryChecks)
    .where(eq(registryChecks.entryId, entryId))
  // The check owns a disable only when its last result disabled the entry and nothing touched the
  // entry since: disabling set updated_at to that result's time.
  const checkDisabled = previous?.outcome === "disabled" && entry.updatedAt === previous.at
  const adminDisabled = entry.disabled !== undefined && !checkDisabled
  // Every batch below fails, writing nothing, when an admin change lands after the reads above;
  // the step's retry then finds updated_at changed and records the check as stale.
  const guard = versionGuard(db, version)
  if (checkDisabled && report.supported.length === 0) {
    // Still broken: keep the disable the check's own by moving updated_at with the result.
    await db.batch([
      guard,
      db
        .update(registryAddons)
        .set({ checkedAt: at, updatedAt: at })
        .where(eq(registryAddons.id, entryId)),
      result("disabled", report.results.find((r) => r.reason)?.reason ?? null),
    ])
    return "disabled"
  }
  if (report.mismatches.length === 0 || adminDisabled) {
    await db.batch([guard, checked, result("ok", undefined)])
    return "ok"
  }

  let outcome: CheckOutcome
  let update: Statement
  if (report.supported.length === 0) {
    // One failing check can be an upstream hiccup; disable only on the second in a row.
    if (previous?.outcome !== "failing") {
      await db.batch([guard, checked, result("failing", report.mismatches)])
      return "failing"
    }
    outcome = "disabled"
    const reason = disabledReason(report, at.slice(0, 10))
    update = db
      .update(registryAddons)
      .set({ disabled: reason, updatedAt: at })
      .where(eq(registryAddons.id, entryId))
  } else {
    outcome = entry.disabled !== undefined ? "enabled" : "updated"
    update = db
      .update(registryAddons)
      .set({
        flavors: JSON.stringify(report.supported),
        folders: JSON.stringify(report.folders),
        disabled: null,
        updatedAt: at,
      })
      .where(eq(registryAddons.id, entryId))
  }
  const detail = {
    mismatches: report.mismatches,
    before: { flavors: entry.flavors, folders: entry.folders, disabled: entry.disabled ?? null },
  }
  await db.batch([
    guard,
    update,
    checked,
    ...bumpVersion(db, at),
    audit(
      db,
      at,
      ACTOR,
      outcome === "enabled" ? "enable" : outcome === "disabled" ? "disable" : "update",
      entry.name,
      detail,
    ),
    result(outcome, report.mismatches),
  ])
  return outcome
}

export async function latestChecks(db: Database): Promise<Map<number, CheckResult>> {
  const rows = await db.select().from(registryChecks)
  return new Map(rows.map((r) => [r.entryId, { ...r, outcome: r.outcome as CheckOutcome }]))
}
